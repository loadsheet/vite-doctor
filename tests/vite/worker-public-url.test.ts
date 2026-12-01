import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../src/core/testkit.ts";
import { requireWorkerUrlPattern } from "../../src/rules.ts";

test("swingmx/webclient player.ts:352 and tracker.ts:106 start workers served from public", async () => {
  const result = await runRuleFixture({
    rule: requireWorkerUrlPattern,
    framework: "vite",
    files: {
      "src/stores/player.ts": "export const worker = new Worker('/workers/silence.js')",
      "src/stores/tracker.ts": "export const worker = new Worker('/workers/logtrack.js')",
      "public/workers/silence.js": "self.onmessage = () => {}",
      "public/workers/logtrack.js": "self.onmessage = () => {}",
      "src/main.ts": "new Worker('./worker.ts')",
      "src/worker.ts": "self.onmessage = () => {}",
    },
  });
  expect(result.diagnostics).toMatchObject([
    { code: "VITE0021", file: expect.stringMatching(/src\/main\.ts$/) },
  ]);
});
