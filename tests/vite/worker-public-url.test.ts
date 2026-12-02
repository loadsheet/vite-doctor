import { dirname, resolve } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture, runRuleFixture } from "../../src/core/testkit.ts";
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

test.each([
  { publicDir: "'standalone'", findings: 1 },
  { publicDir: "false", findings: 2 },
])(
  "respects static publicDir: $publicDir under the configured Vite root",
  async ({ publicDir, findings }) => {
    const result = await runRuleFixture({
      rule: requireWorkerUrlPattern,
      framework: "vite",
      files: {
        "vite.config.ts": `export default { root: 'app', publicDir: ${publicDir} }`,
        "app/main.ts": "new Worker('/worker.js'); new Worker('/missing.js')",
        "app/standalone/worker.js": "self.onmessage = () => {}",
        "app/public/worker.js": "self.onmessage = () => {}",
      },
    });
    expect(result.diagnostics).toHaveLength(findings);
  },
);

test("resolves static Vite path constants used in other options", async () => {
  const result = await runRuleFixture({
    rule: requireWorkerUrlPattern,
    framework: "vite",
    files: {
      "vite.config.ts": `const appDir = 'app'
const assetsDir = 'standalone'
export default { root: appDir, envDir: appDir, publicDir: assetsDir, build: { assetsDir } }`,
      "app/main.ts": "new Worker('/worker.js');\nnew Worker('/missing.js')",
      "app/standalone/worker.js": "self.onmessage = () => {}",
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([2]);
});

test.each([true, false])(
  "uses Vite's resolved publicDir with a narrower Doctor root (enabled: %s)",
  async (enabled) => {
    const result = await runProjectFixture({
      framework: "vite",
      rules: [requireWorkerUrlPattern],
      files: {
        "main.ts": "new Worker('/worker.js');\nnew Worker('/local-only.js')",
        "standalone/worker.js": "self.onmessage = () => {}",
        "public/local-only.js": "self.onmessage = () => {}",
      },
      extensions: [
        {
          name: "host-vite-inventory",
          setup(api) {
            api.registerProjectInventoryContributor({
              name: "vite",
              contribute: ({ root }) => ({
                root: dirname(root),
                publicDir: enabled ? resolve(root, "standalone") : "",
              }),
            });
          },
        },
      ],
    });
    expect(result.diagnostics.map(({ range }) => range?.line)).toEqual(enabled ? [2] : [1, 2]);
  },
);
