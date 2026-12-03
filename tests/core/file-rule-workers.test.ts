import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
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

function doctor(root: string, workers: string, ...flags: string[]) {
  const run = spawnSync(process.execPath, [cli, root, "--format", "json", "--profile", ...flags], {
    encoding: "utf8",
    env: { ...process.env, VITE_DOCTOR_WORKERS: workers, VITE_DOCTOR_SERVER: "0" },
  });
  const report = JSON.parse(run.stdout) as {
    diagnostics: unknown[];
    timings: Record<string, number>;
  };
  return { status: run.status, diagnostics: report.diagnostics, timings: report.timings };
}

for (const name of ["vue-all-issues", "nuxt-all-issues"]) {
  test.skipIf(!built)(
    `${name}: workers report the same Diagnostics as the main thread`,
    () => {
      const root = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
      const main = doctor(root, "0", "--no-cache");
      const workers = doctor(root, "2", "--no-cache");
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
