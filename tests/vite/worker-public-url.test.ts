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

test.each(["/app", "/app/", "https://example.test/app/"])(
  "matches public worker URLs under static base %s",
  async (base) => {
    const result = await runRuleFixture({
      rule: requireWorkerUrlPattern,
      framework: "vite",
      files: {
        "vite.config.ts": `const base = ${JSON.stringify(base)}; export default { base }`,
        "src/main.ts": [
          "new Worker('/app/worker.js?version=1#worker')",
          "new Worker('/worker.js')",
          "new Worker('/application/worker.js')",
        ].join("\n"),
        "public/worker.js": "self.onmessage = () => {}",
        "public/application/worker.js": "self.onmessage = () => {}",
      },
    });
    expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([2, 3]);
  },
);

test("keeps public worker candidates when the base is not statically known", async () => {
  const result = await runRuleFixture({
    rule: requireWorkerUrlPattern,
    framework: "vite",
    files: {
      "vite.config.ts": "export default { base: process.env.VITE_BASE || '/' }",
      "src/main.ts": [
        "new Worker('/workers/worker.js')",
        "new Worker('/nested/app/workers/worker.js')",
        "new Worker('/nested/app/workers/missing.js')",
        "new Worker('./worker.ts')",
      ].join("\n"),
      "public/workers/worker.js": "self.onmessage = () => {}",
      "src/worker.ts": "self.onmessage = () => {}",
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3, 4]);
});

test("decodes public worker pathnames once before looking up files", async () => {
  const result = await runRuleFixture({
    rule: requireWorkerUrlPattern,
    framework: "vite",
    files: {
      "src/main.ts": [
        "new Worker('/audio%20worker.js')",
        "new Worker('/literal%2520worker.js')",
        "new Worker('/literal%20worker.js')",
      ].join("\n"),
      "public/audio worker.js": "self.onmessage = () => {}",
      "public/literal%20worker.js": "self.onmessage = () => {}",
    },
  });
  expect(result.diagnostics.map(({ range }) => range?.line)).toEqual([3]);
});

test.each([true, false])(
  "uses Vite's resolved base and publicDir with a narrower Doctor root (enabled: %s)",
  async (enabled) => {
    const result = await runProjectFixture({
      framework: "vite",
      rules: [requireWorkerUrlPattern],
      files: {
        "main.ts": [
          "new Worker('/app/worker.js')",
          "new Worker('/worker.js')",
          "new Worker('/app/local-only.js')",
        ].join("\n"),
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
                base: "/app/",
                publicDir: enabled ? resolve(root, "standalone") : "",
              }),
            });
          },
        },
      ],
    });
    expect(result.diagnostics.map(({ range }) => range?.line)).toEqual(
      enabled ? [2, 3] : [1, 2, 3],
    );
  },
);
