import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { createServer, type Logger, type ViteDevServer } from "vite";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { DoctorRunOptions } from "../../src/core/index.ts";
import type { DoctorExtension } from "../../src/extension.ts";
import { doctor, type ViteDoctorSurfaceOptions } from "../../src/plugin.ts";

const doctorRuns = vi.hoisted(
  () => [] as Array<{ options: DoctorRunOptions; settled: Promise<unknown> }>,
);
/** Wakes `untilLength` callers when a Doctor Run starts or a run enters a gate. */
const growth = vi.hoisted(() => new Set<() => void>());

vi.mock("../../src/doctor.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/doctor.ts")>();
  return {
    ...original,
    runViteDoctor(options: DoctorRunOptions) {
      const run = original.runViteDoctor(options);
      doctorRuns.push({ options, settled: run.catch(() => undefined) });
      for (const wake of growth) wake();
      return run;
    },
  };
});

// The plugin debounces saves with setTimeout. Faking it makes the debounce window last until a
// test fires it, however slowly the machine writes files or runs Doctor.
beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

const secretRule = "vite/env/no-client-secret-pattern";
const clean = 'export const greeting = "hello";\n';
const secret = "export const secret = import.meta.env.VITE_API_SECRET;\n";

async function withProject(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "doctor-plugin-hot-update-"));
  doctorRuns.length = 0;
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(root, "entry.ts"), clean);
    await writeFile(join(root, "other.ts"), clean);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function captureLogger() {
  const logs = { info: [] as string[], warn: [] as string[], error: [] as string[] };
  const logger: Logger = {
    info: (message) => void logs.info.push(message),
    warn: (message) => void logs.warn.push(message),
    warnOnce: (message) => void logs.warn.push(message),
    error: (message) => void logs.error.push(message),
    clearScreen() {},
    hasErrorLogged: () => false,
    hasWarned: false,
  };
  const all = () => [...logs.info, ...logs.warn, ...logs.error];
  return {
    logger,
    logs,
    reports: () => all().filter((message) => message.includes("Summary")),
    deltas: () => all().filter((message) => message.startsWith("Vite Doctor:")),
  };
}

/** Holds each Doctor Run inside Project Inventory until its gate is released. */
function gatedInventory() {
  const gates: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const extension: DoctorExtension = {
    name: "fixture/hot-update-gate",
    setup(api) {
      api.registerProjectInventoryContributor({
        name: "fixture-hot-update-gate",
        async contribute() {
          const gate = Promise.withResolvers<void>();
          gates.push(gate);
          for (const wake of growth) wake();
          await gate.promise;
          return {};
        },
      });
    },
  };
  return {
    extension,
    entered: () => gates.length,
    untilEntered: (count: number) => untilLength(gates, count),
    release: (index: number) => gates[index]!.resolve(),
  };
}

async function startServer(root: string, logger: Logger, options: ViteDoctorSurfaceOptions = {}) {
  const server = await createServer({
    root,
    configFile: false,
    customLogger: logger,
    plugins: [doctor({ run: "serve", rules: secretRule, cache: false, ...options })],
    server: { port: 0, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();
  return server;
}

async function save(server: ViteDevServer, file: string, text?: string) {
  if (text !== undefined) await writeFile(file, text);
  server.watcher.emit("change", file);
}

const macrotask = () => new Promise((resolve) => setImmediate(resolve));

/** Fires a pending debounce and waits until `list` holds `count` entries. */
async function untilLength(list: readonly unknown[], count: number) {
  while (list.length < count) {
    const grew = Promise.withResolvers<void>();
    growth.add(grew.resolve);
    await vi.runOnlyPendingTimersAsync();
    await grew.promise;
    growth.delete(grew.resolve);
  }
}

/**
 * Fires the pending debounce and waits until every Doctor Run it started has logged its result.
 * Once plugin-run.js is loaded, a fired debounce starts its run, and a settled run logs, within
 * microtasks, so one macrotask after each step is enough.
 */
async function settled() {
  let started: number;
  do {
    started = doctorRuns.length;
    await Promise.all(doctorRuns.map((run) => run.settled));
    await vi.runOnlyPendingTimersAsync();
    await macrotask();
  } while (doctorRuns.length !== started);
}

/** Waits for the report of the Doctor Run that starts once the dev server listens. */
async function initialReport() {
  await untilLength(doctorRuns, 1);
  await settled();
}

test("a save logs only the Diagnostics it introduced or resolved", async () => {
  await withProject(async (root) => {
    const { logger, logs, reports, deltas } = captureLogger();
    const server = await startServer(root, logger);
    try {
      await initialReport();
      expect(reports()).toHaveLength(1);

      await save(server, join(root, "entry.ts"), secret);
      await settled();
      expect(deltas()).toHaveLength(1);
      expect(logs.error).toHaveLength(1);
      expect(logs.error[0]).toContain("1 new Diagnostic after changes to entry.ts");
      expect(logs.error[0]).toContain(secretRule);
      expect(logs.error[0]).toContain("Now: 0 blockers, 1 error, 0 warnings, 0 info");
      expect(doctorRuns[1]!.options.affectedFiles).toEqual([join(root, "entry.ts")]);

      await save(server, join(root, "entry.ts"), clean);
      await settled();
      expect(deltas()).toHaveLength(2);
      expect(logs.info.at(-1)).toContain("1 resolved after changes to entry.ts");
      expect(logs.info.at(-1)).toContain("Now: 0 blockers, 0 errors, 0 warnings, 0 info");

      await save(server, join(root, "other.ts"), 'export const greeting = "hi";\n');
      await settled();
      expect(doctorRuns).toHaveLength(4);
      expect(deltas()).toHaveLength(2);
      expect(reports()).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

test("warn mode logs a new failing Diagnostic as a warning", async () => {
  await withProject(async (root) => {
    const { logger, logs, reports, deltas } = captureLogger();
    const server = await startServer(root, logger, { mode: "warn" });
    try {
      await initialReport();
      expect(reports()).toHaveLength(1);
      await save(server, join(root, "entry.ts"), secret);
      await settled();
      expect(deltas()).toHaveLength(1);
      expect(logs.warn.at(-1)).toContain(secretRule);
      expect(logs.error).toEqual([]);
    } finally {
      await server.close();
    }
  });
});

test("rapid saves within the debounce window rerun Doctor once", async () => {
  await withProject(async (root) => {
    const { logger, reports, deltas } = captureLogger();
    const server = await startServer(root, logger);
    try {
      await initialReport();
      expect(reports()).toHaveLength(1);
      await writeFile(join(root, "entry.ts"), secret);
      for (let index = 0; index < 5; index++) await save(server, join(root, "entry.ts"));
      await save(server, join(root, "other.ts"), secret);

      await settled();
      expect(deltas()).toHaveLength(1);
      await settled();
      expect(doctorRuns).toHaveLength(2);
      expect(doctorRuns[1]!.options.affectedFiles?.toSorted()).toEqual([
        join(root, "entry.ts"),
        join(root, "other.ts"),
      ]);
      expect(deltas()[0]).toContain("2 new Diagnostics after changes to entry.ts, other.ts");
    } finally {
      await server.close();
    }
  });
});

test("a save during a rerun supersedes it and keeps its files", async () => {
  await withProject(async (root) => {
    const { logger, reports, deltas } = captureLogger();
    const gate = gatedInventory();
    const server = await startServer(root, logger, { extensions: [gate.extension] });
    try {
      await gate.untilEntered(1);
      expect(gate.entered()).toBe(1);
      gate.release(0);
      await initialReport();
      expect(reports()).toHaveLength(1);

      await save(server, join(root, "entry.ts"), secret);
      await gate.untilEntered(2);
      expect(gate.entered()).toBe(2);
      await save(server, join(root, "other.ts"), secret);
      await vi.runOnlyPendingTimersAsync();
      await macrotask();
      // The superseded run still holds the main thread, so the next run waits for it.
      expect(gate.entered()).toBe(2);

      gate.release(1);
      await gate.untilEntered(3);
      expect(gate.entered()).toBe(3);
      gate.release(2);
      await settled();
      expect(deltas()).toHaveLength(1);
      await settled();
      expect(deltas()[0]).toContain("2 new Diagnostics after changes to other.ts, entry.ts");
      expect(doctorRuns[2]!.options.affectedFiles?.toSorted()).toEqual([
        join(root, "entry.ts"),
        join(root, "other.ts"),
      ]);
      expect(doctorRuns).toHaveLength(3);
    } finally {
      await server.close();
    }
  });
});

test("a save supersedes a later full rerun and preserves its full scope", async () => {
  await withProject(async (root) => {
    const { logger, reports, deltas } = captureLogger();
    const gate = gatedInventory();
    const server = await startServer(root, logger, { extensions: [gate.extension] });
    try {
      await gate.untilEntered(1);
      expect(gate.entered()).toBe(1);
      gate.release(0);
      await initialReport();
      expect(reports()).toHaveLength(1);

      await writeFile(join(root, "other.ts"), secret);
      await save(server, join(root, "package.json"));
      await gate.untilEntered(2);
      expect(gate.entered()).toBe(2);
      await save(server, join(root, "entry.ts"), secret);
      await vi.runOnlyPendingTimersAsync();
      await macrotask();
      expect(gate.entered()).toBe(2);

      gate.release(1);
      await gate.untilEntered(3);
      expect(gate.entered()).toBe(3);
      const prematureDeltas = [...deltas()];
      gate.release(2);
      await settled();
      expect(prematureDeltas).toEqual([]);
      expect(doctorRuns).toHaveLength(3);
      expect(doctorRuns[2]!.options.affectedFiles).toBeUndefined();
      expect(deltas()).toHaveLength(1);
      expect(deltas()[0]).toContain("2 new Diagnostics after changes to entry.ts, package.json");
      expect(reports()).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

test("a package manifest reruns the whole project and other files rerun nothing", async () => {
  await withProject(async (root) => {
    const { logger, reports } = captureLogger();
    const server = await startServer(root, logger);
    try {
      await initialReport();
      expect(reports()).toHaveLength(1);
      await mkdir(join(root, ".vite-doctor/cache"), { recursive: true });
      await mkdir(join(root, "node_modules/dep"), { recursive: true });
      await save(server, join(root, "style.css"), "body {}\n");
      await save(server, join(root, ".vite-doctor/cache/entry.ts"), clean);
      await save(server, join(root, "node_modules/dep/index.js"), clean);
      await save(server, join(tmpdir(), "outside.ts"));
      await settled();
      expect(doctorRuns).toHaveLength(1);

      await save(server, join(root, "package.json"));
      await save(server, join(root, "entry.ts"), secret);
      await untilLength(doctorRuns, 2);
      expect(doctorRuns).toHaveLength(2);
      await settled();
      expect(doctorRuns).toHaveLength(2);
      expect(doctorRuns[1]!.options.affectedFiles).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

test("a cache dir that names a source file still reruns that file", async () => {
  await withProject(async (root) => {
    const { logger } = captureLogger();
    const server = await startServer(root, logger, { config: { cache: { dir: "entry.ts" } } });
    try {
      await initialReport();
      await save(server, join(root, "entry.ts"), secret);
      await settled();
      expect(doctorRuns[1]!.options.affectedFiles).toEqual([join(root, "entry.ts")]);
    } finally {
      await server.close();
    }
  });
});

test("closing the dev server stops listening for saves", async () => {
  await withProject(async (root) => {
    const { logger, reports } = captureLogger();
    const server = await startServer(root, logger);
    await initialReport();
    expect(reports()).toHaveLength(1);
    const watcher = server.watcher;
    await server.close();
    watcher.emit("change", join(root, "entry.ts"));
    await settled();
    expect(doctorRuns).toHaveLength(1);
  });
});

test("ancestor workspace catalog changes rerun package rules and resolve manifest diagnostics", async () => {
  await withProject(async (root) => {
    const packageRoot = join(root, "packages/lib");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "lib", peerDependencies: { vue: "catalog:" } }),
    );
    const workspaceFile = join(root, "pnpm-workspace.yaml");
    const catalog = (range: string) => `packages:\n  - packages/*\ncatalog:\n  vue: '${range}'\n`;
    await writeFile(workspaceFile, catalog("^3.5.0"));
    const { logger, logs, reports, deltas } = captureLogger();
    const server = await startServer(packageRoot, logger, {
      rules: "package/no-pinned-singleton",
      extends: ["package/recommended"],
    });
    try {
      await initialReport();
      expect(reports()).toHaveLength(1);
      await save(server, workspaceFile, catalog("3.5.44"));
      await settled();
      expect(deltas()).toHaveLength(1);
      expect(deltas()[0]).toContain("1 new Diagnostic");
      expect(doctorRuns[1]!.options.affectedFiles).toBeUndefined();
      await save(server, workspaceFile, catalog("^3.5.0"));
      await settled();
      expect(deltas()).toHaveLength(2);
      expect(logs.info.at(-1)).toContain("1 resolved");
    } finally {
      await server.close();
    }
  });
});
