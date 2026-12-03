import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "pathe";
import { afterAll, expect, test } from "vite-plus/test";

// File Rule workers load the built worker entry, so these runs use the built CLI. Under the test
// runner, Doctor runs from source and never finds the worker.
const cli = fileURLToPath(new URL("../../dist/cli.mjs", import.meta.url));
const built = existsSync(
  fileURLToPath(new URL("../../dist/file-rules-worker.mjs", import.meta.url)),
);
const temp = mkdtempSync(join(tmpdir(), "vite-doctor-workers-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
// Each test runs the CLI more than once on a whole fixture.
const timeout = 60_000;

function doctor(root: string, workers: string, flags: string[] = [], preload?: string) {
  const run = spawnSync(
    process.execPath,
    [
      ...(preload ? ["--require", preload] : []),
      cli,
      root,
      "--format",
      "json",
      "--profile",
      ...flags,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, VITE_DOCTOR_WORKERS: workers, VITE_DOCTOR_SERVER: "0" },
    },
  );
  if (run.error) throw run.error;
  const report = JSON.parse(run.stdout) as {
    diagnostics: Array<{ code: string }>;
    timings: Record<string, number>;
  };
  return { status: run.status, diagnostics: report.diagnostics, timings: report.timings };
}

for (const name of ["vue-all-issues", "nuxt-all-issues"]) {
  test.skipIf(!built)(
    `${name}: workers report the same Diagnostics as the main thread`,
    () => {
      const root = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
      const main = doctor(root, "0", ["--no-cache"]);
      const workers = doctor(root, "2", ["--no-cache"]);
      expect(main.timings.fileRuleWorkerWait).toBeUndefined();
      expect(workers.timings.fileRuleWorkerWait).toBeTypeOf("number");
      expect(main.diagnostics.length).toBeGreaterThan(0);
      expect(workers).toEqual({ ...main, timings: workers.timings });
    },
    timeout,
  );
}

test.skipIf(!built)(
  "a later run replays the Rule results workers computed",
  () => {
    const root = join(temp, "vue");
    cpSync(fileURLToPath(new URL("../fixtures/vue-all-issues", import.meta.url)), root, {
      recursive: true,
    });
    const cold = doctor(root, "2");
    expect(cold.timings.fileRuleWorkerWait).toBeTypeOf("number");
    // The cache now holds these Rules' results, so the next run starts no workers.
    const warm = doctor(root, "2");
    expect(warm.timings.fileRuleWorkerWait).toBeUndefined();
    expect(warm.diagnostics).toEqual(cold.diagnostics);
    expect(warm.status).toBe(cold.status);
  },
  timeout,
);

test.skipIf(!built)(
  "enabled extension file Rules retain their original inventory ordering",
  () => {
    const root = join(temp, "extension");
    cpSync(fileURLToPath(new URL("../fixtures/vue-all-issues", import.meta.url)), root, {
      recursive: true,
    });
    const ssrRule = "vue/ssr/no-browser-api-in-setup";
    const extensionRule = "fixture/disable-ssr";
    writeFileSync(
      join(root, "doctor.config.mjs"),
      `export default { extensions: [{ name: "fixture/extension", rulePacks: [{
        name: "fixture", version: "1", presets: { recommended: [${JSON.stringify(extensionRule)}] },
        rules: [{ meta: { id: ${JSON.stringify(extensionRule)}, title: "Disable SSR", category: "ssr",
          severity: "warn", confidence: "heuristic-high", cacheScope: "none" },
          create(ctx) { ctx.project.ssr = false; } }],
      }] }] };`,
    );
    const flags = ["--config", "doctor.config.mjs", "--no-cache", "--rules"];
    const builtinOnly = doctor(root, "2", [...flags, ssrRule]);
    expect(builtinOnly.diagnostics.map(({ code }) => code)).toContain("VUE0011");
    expect(builtinOnly.timings.fileRuleWorkerWait).toBeTypeOf("number");

    const selected = [...flags, `${extensionRule},${ssrRule}`];
    const main = doctor(root, "0", selected);
    const workers = doctor(root, "2", selected);
    expect(main.diagnostics.map(({ code }) => code)).not.toContain("VUE0011");
    expect(workers.diagnostics).toEqual(main.diagnostics);
    expect(workers.timings.fileRuleWorkerWait).toBeUndefined();
  },
  timeout,
);

test.skipIf(!built)(
  "rejects a worker result when a public worker script appears before replay",
  () => {
    const root = join(temp, "input-change");
    mkdirSync(join(root, "public"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"worker-input-fixture"}');
    writeFileSync(join(root, "app.js"), "new Worker('/background.js');");
    writeFileSync(join(root, "other.js"), "export {};");
    const publicWorker = join(root, "public/background.js");
    const preload = join(temp, "worker-input-change.cjs");
    writeFileSync(
      preload,
      `const threads = require("node:worker_threads");
      const emit = threads.Worker.prototype.emit;
      threads.Worker.prototype.emit = function (event, ...args) {
        if (event === "message" && args[0]?.files?.some(({ path }) => path.endsWith("/app.js"))) {
          require("node:fs").writeFileSync(${JSON.stringify(publicWorker)}, "");
        }
        return emit.call(this, event, ...args);
      };`,
    );
    const flags = ["--framework", "vite", "--rules", "vite/worker/require-worker-url-pattern"];
    const missing = doctor(root, "0", [...flags, "--no-cache"]);
    expect(missing.diagnostics.map(({ code }) => code)).toContain("VITE0021");
    const cold = doctor(root, "2", flags, preload);
    expect(cold.timings.fileRuleWorkerWait).toBeTypeOf("number");
    expect(existsSync(publicWorker)).toBe(true);
    const fresh = doctor(root, "0", [...flags, "--no-cache"]);
    expect(fresh.diagnostics.map(({ code }) => code)).not.toContain("VITE0021");
    expect(doctor(root, "2", flags).diagnostics).toEqual(fresh.diagnostics);
    expect(cold.diagnostics).toEqual(fresh.diagnostics);
  },
  timeout,
);
