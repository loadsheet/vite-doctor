import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildNuxt, loadNuxt } from "nuxt/kit";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { defineDoctorExtension, defineRulePack, runDoctor } from "../../../src/core/index.ts";
import { runProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";
import nuxtDoctorModule from "../../../src/rule-packs/nuxt/module.ts";
import {
  noNestedAutoimportAssumption,
  noNestedSharedAutoimportAssumption,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

const rules = [noNestedAutoimportAssumption, noNestedSharedAutoimportAssumption];

test("configured app scan roots and built-ins provide names without a manifest", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ imports: { dirs: ['~/utils/configured'] } })",
      "app/utils/configured/exports.ts":
        "export const useNested = () => 1; export const sharedTotal = () => 2",
      "app/composables/deep/exports.ts": "export const useNested = () => 2, useCookie = () => 3",
      "shared/utils/deep/total.ts": "export const sharedTotal = () => 3",
      "app/pages/index.vue": "<script setup>useNested(); sharedTotal(); useCookie('id')</script>",
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each(["disabled scan", "ignored barrel", "disabled transform"])(
  "%s does not count the barrel as an implicit app import",
  async (mode) => {
    const result = await runProjectFixture({
      rules,
      framework: "nuxt",
      files: {
        "app/composables/index.ts": "export * from './deep/useNested'",
        "app/composables/deep/useNested.ts": "export const useNested = () => 1",
        "app/pages/index.vue": "<script setup>useNested()</script>",
        ...(mode === "disabled scan"
          ? { "nuxt.config.ts": "export default defineNuxtConfig({ imports: { scan: false } })" }
          : mode === "ignored barrel"
            ? { ".nuxtignore": "app/composables/index.ts" }
            : {
                ".nuxt/doctor.manifest.json": manifest(
                  mode === "disabled transform" ? ["useNested"] : [],
                  [],
                  mode === "disabled transform",
                ),
              }),
      },
    });
    expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0019"]);
  },
);

test("an older app registry does not hide a new scanned export", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...JSON.parse(manifest([], [])),
        generatedAt: new Date(Date.now() - 10_000).toISOString(),
      }),
      "app/composables/index.ts": "export const useFresh = () => 1",
      "app/composables/deep/useFresh.ts": "export const useFresh = () => 2",
      "app/pages/index.vue": "<script setup>useFresh()</script>",
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("a current app registry takes precedence over an apparently scanned provider", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...JSON.parse(manifest([], [])),
        autoRegisteredLayers: ["base"],
      }),
      "layers/base/nuxt.config.ts": "export default { ignore: ['**/composables/useChosen.ts'] }",
      "app/composables/useChosen.ts": "export const useChosen = () => 1",
      "app/composables/deep/chosen.ts": "export const useChosen = () => 2",
      "app/pages/index.vue": "<script setup>useChosen()</script>",
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0019"]);
});

test("a Nitro-only shared scan root does not supply app auto-imports", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...JSON.parse(manifest([], ["sharedTotal"])),
        sharedScanRoots: ["shared/utils/deep"],
      }),
      "shared/utils/deep/total.ts": "export const sharedTotal = () => 1",
      "app/pages/index.vue": "<script setup>sharedTotal()</script>",
      "server/api/total.get.ts": "export default () => sharedTotal()",
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0058"]);
  expect(result.diagnostics[0]?.related?.[0]?.file).toMatch(/index\.vue$/);
});

test.each(["handler", "plugin"])(
  "a registered Nitro %s uses the Nitro registry outside server/",
  async (kind) => {
    const file = `backend/${kind}.ts`;
    const result = await runProjectFixture({
      rules,
      framework: "nuxt",
      files: {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          ...JSON.parse(manifest(["appOnly"], ["nitroOnly"])),
          ...(kind === "handler"
            ? { resolvedServerHandlers: [{ file, route: "/api/total" }] }
            : { nitroPlugins: [file] }),
        }),
        "shared/utils/deep/app-only.ts": "export const appOnly = () => 1",
        "shared/utils/deep/nitro-only.ts": "export const nitroOnly = () => 2",
        [file]: "export default () => [appOnly(), nitroOnly()]",
      },
    });
    expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
      ["NUXT0058", "app-only.ts"],
    ]);
  },
);

test("unknown Nitro registration ownership only suppresses plausible Nitro imports", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...JSON.parse(manifest([], ["nitroOnly"])),
        nitroRegistrationResolutionIncomplete: true,
      }),
      "shared/utils/deep/nitro-only.ts": "export const nitroOnly = () => 1",
      "shared/utils/deep/missing.ts": "export const missing = () => 2",
      "backend/entry.ts": "export default () => [nitroOnly(), missing()]",
    },
  });
  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0058", "missing.ts"],
  ]);
});

test("uses the Nitro registry for resolved handler and plugin registrations", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-nitro-consumers-"));
  const cwd = process.cwd();
  let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined;
  try {
    symlinkSync(
      fileURLToPath(new URL("../../../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "junction",
    );
    const files = {
      "package.json": JSON.stringify({ type: "module", dependencies: { nuxt: "^4.0.0" } }),
      "nuxt.config.ts": `export default defineNuxtConfig({
        serverHandlers: [
          { route: '/api/total', handler: '~~/backend/handler.ts' },
          { route: '/api/package', handler: '~~/backend/handler-package' },
        ],
        nitro: {
          plugins: ['~~/backend/plugin', '~~/backend/plugin-package'],
          imports: { imports: [{ name: 'nitroOnly', from: '~~/shared/utils/deep/nitro-only.ts' }] },
        },
      })`,
      "app/app.vue":
        "<script setup>const value = nitroOnly()</script><template>{{ value }}</template>",
      "backend/handler.ts": "export default defineEventHandler(() => nitroOnly())",
      "backend/plugin.ts": "export default defineNitroPlugin(() => { nitroOnly() })",
      "backend/handler-package/package.json": JSON.stringify({ main: "./entry.ts" }),
      "backend/handler-package/entry.ts": "export default defineEventHandler(() => nitroOnly())",
      "backend/handler-package/index.ts": "export default () => nitroOnly()",
      "backend/plugin-package/package.json": JSON.stringify({ main: "./entry.ts" }),
      "backend/plugin-package/entry.ts": "export default defineNitroPlugin(() => { nitroOnly() })",
      "backend/plugin-package/index.ts": "export default () => nitroOnly()",
      "shared/utils/deep/nitro-only.ts": "export const nitroOnly = () => 2",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    process.chdir(root);
    nuxt = await loadNuxt({
      cwd: root,
      overrides: { _prepare: true, modules: [nuxtDoctorModule], telemetry: false },
    });
    await buildNuxt(nuxt);
    await nuxt.close();
    nuxt = undefined;
    const result = await runDoctor({
      root,
      framework: "nuxt",
      cache: false,
      extensions: [
        defineDoctorExtension({
          name: "fixture",
          rulePacks: [
            defineRulePack({
              name: "fixture",
              version: "0.0.0",
              rules,
              presets: { recommended: rules.map((rule) => rule.meta.id) },
            }),
          ],
        }),
      ],
    });
    const findings = result.diagnostics.filter(({ code }) => code === "NUXT0058");
    expect(findings.flatMap(({ related }) => related?.map(({ file }) => file))).toEqual([
      join(root, "app/app.vue"),
      join(root, "backend/handler-package/index.ts"),
      join(root, "backend/plugin-package/index.ts"),
    ]);
    const manifest = JSON.parse(readFileSync(join(root, ".nuxt/doctor.manifest.json"), "utf8"));
    expect(manifest.resolvedServerHandlers).toContainEqual({
      route: "/api/total",
      file: "backend/handler.ts",
    });
    expect(manifest.nitroPlugins).toContain(join(root, "backend/plugin.ts"));
    expect(manifest.resolvedServerHandlers).toContainEqual({
      route: "/api/package",
      file: "backend/handler-package/entry.ts",
    });
    expect(manifest.nitroPlugins).toContain(join(root, "backend/plugin-package/entry.ts"));
  } finally {
    await nuxt?.close();
    process.chdir(cwd);
    rmSync(root, { force: true, recursive: true });
  }
});

test("source-only environment overrides leave app registration unknown", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts":
        "export default defineNuxtConfig({ $development: { imports: { dirs: ['~/composables/deep'] } } })",
      "app/composables/deep/nested.ts": "export const useNested = () => 1",
      "app/pages/index.vue": "<script setup>useNested()</script>",
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  ["$meta: { name: 'example' }", ["NUXT0019", "NUXT0058"]],
  ["'$meta': { 'name': 'example' }", ["NUXT0019", "NUXT0058"]],
  ["$meta: metadata", []],
  ["$meta: { name: 'example', imports: metadata }", []],
])("source-only scan accepts only a known layer name: %s", async (config, codes) => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts": `const metadata = { imports: { scan: false } }
        export default defineNuxtConfig({ ${config} })`,
      "app/composables/deep/selected.ts": "export const useSelected = () => 1",
      "app/app.vue": "<script setup>useSelected()</script>",
      "shared/utils/deep/total.ts": "export const sharedTotal = () => 1",
      "server/api/total.get.ts": "export default () => sharedTotal()",
    },
  });
  expect(result.diagnostics.map(({ code }) => code).sort()).toEqual(codes);
});

test.each([
  ["imports: { autoImport: false, dirs }", ["NUXT0019", "NUXT0058"]],
  [
    "nitro: { imports: { autoImport: false, dirs: ['./shared/utils/deep'] } }",
    ["NUXT0019", "NUXT0058"],
  ],
  ["imports: { autoImport: false, ...overrides, dirs }", []],
  ["imports: { autoImport: false, dirs }, $development: { imports: overrides }", []],
  [
    `imports: { autoImport: false, dirs },
     nitro: { imports: { autoImport: false, dirs: ['./shared/utils/deep'] } },
     '$staging': { imports: overrides, nitro: { imports: overrides } }`,
    [],
  ],
  ["imports: { autoImport: false, dirs }, nitro: { imports: overrides }", ["NUXT0019"]],
  [
    "imports: { autoImport: false, dirs }, nitro: { imports: { autoImport: true, dirs } }",
    ["NUXT0019"],
  ],
])("source-only disablement is independent of scan dirs: %s", async (config, codes) => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts": `const dirs = ['./composables/deep']
        const overrides = { autoImport: true }
        export default defineNuxtConfig({ ${config} })`,
      "app/composables/deep/selected.ts": "export const useSelected = () => 1",
      "app/app.vue": "<script setup>useSelected()</script>",
      "shared/utils/deep/total.ts": "export const sharedTotal = () => 1",
      "server/api/total.get.ts": "export default () => sharedTotal()",
    },
  });
  expect(result.diagnostics.map(({ code }) => code).sort()).toEqual(codes);
});

test.each([
  ["imports: { autoImport: false }", true],
  ["nitro: { imports: { include: [] } }", false],
])("source-only Nitro respects effective transform defaults: %s", async (config, reports) => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts": `export default defineNuxtConfig({ ${config} })`,
      "server/utils/total.ts": "export const sharedTotal = () => 1",
      "shared/utils/deep/total.ts": "export const sharedTotal = () => 2",
      "server/api/total.get.ts": "export default () => sharedTotal()",
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(reports ? ["NUXT0058"] : []);
});

test("an erased Vue marker does not establish that a registered import is unavailable", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": manifest(["useNested"], []),
      "app/composables/deep/nested.ts": "export const useNested = () => 1",
      "app/pages/index.vue":
        '<script setup lang="ts">type Banner = "@imports-disable"; useNested()</script>',
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test("source-only app transform filters match the Vue script module ID", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      "nuxt.config.ts": String.raw`export default defineNuxtConfig({
        imports: { transform: { exclude: [/\?vue&type=script\b/] } },
      })`,
      "app/composables/index.ts": "export const useNested = () => 1",
      "app/composables/deep/useNested.ts": "export const useNested = () => 2",
      "app/pages/index.vue": '<script setup lang="tsx">useNested()</script>',
    },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0019"]);
});

test.each([
  [String.raw`\.vue$`, "ts", 0],
  [String.raw`\?vue&type=script\b`, "ts", 0],
  [String.raw`\?vue&type=script\b`, "tsx", 1],
])("app transform exclude %s for %s checks possible module IDs", async (source, lang, count) => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ".nuxt/doctor.manifest.json": JSON.stringify({
        ...JSON.parse(manifest(["useNested"], [])),
        autoImportTransform: { include: [], exclude: [{ source, flags: "" }] },
      }),
      "app/composables/deep/useNested.ts": "export const useNested = () => 2",
      "app/pages/index.vue": `<script setup lang="${lang}">useNested()</script>`,
    },
  });
  expect(result.diagnostics).toHaveLength(count);
});

test.each([false, true])("app opt-out markers can be disabled (manifest: %s)", async (resolved) => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    files: {
      ...(resolved
        ? {
            ".nuxt/doctor.manifest.json": JSON.stringify({
              ...JSON.parse(manifest(["useCookie"], [])),
              autoImportCommentsDisable: [],
            }),
          }
        : {
            "nuxt.config.ts":
              "export default defineNuxtConfig({ imports: { commentsDisable: [] } })",
          }),
      "app/composables/deep/useCookie.ts": "export const useCookie = () => 2",
      "app/pages/index.vue": "<script setup>\n// @imports-disable\nuseCookie()\n</script>",
    },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each(["manifest disabled", "config disabled", "opt-out"])(
  "Nitro source providers cannot cover a handler with %s",
  async (mode) => {
    const result = await runProjectFixture({
      rules,
      framework: "nuxt",
      files: {
        ...(mode === "manifest disabled"
          ? {
              ".nuxt/doctor.manifest.json": JSON.stringify({
                ...JSON.parse(manifest([], [])),
                nitroAutoImportEnabled: false,
                nitroAutoImports: undefined,
              }),
            }
          : mode === "config disabled"
            ? {
                "nuxt.config.ts":
                  "export default defineNuxtConfig({ nitro: { imports: { autoImport: false } } })",
              }
            : {}),
        "server/utils/total.ts": "export const sharedTotal = () => 1",
        "shared/utils/deep/total.ts": "export const sharedTotal = () => 1",
        "server/api/total.get.ts": `${mode === "opt-out" ? "// @imports-disable\n" : ""}export default () => sharedTotal()`,
      },
    });
    expect(result.diagnostics.map(({ code }) => code)).toEqual(["NUXT0058"]);
  },
);

test.each(["app", "nitro", "nitro excluded"])(
  "%s registrations only cover eligible consumers",
  async (owner) => {
    const result = await runProjectFixture({
      rules,
      framework: "nuxt",
      files: {
        ".nuxt/doctor.manifest.json": manifest(
          owner === "nitro" ? [] : ["sharedTotal"],
          owner === "app" ? [] : ["sharedTotal"],
        ),
        ...(owner === "nitro"
          ? {}
          : { "app/utils/total.ts": "export const sharedTotal = () => 1" }),
        "shared/utils/deep/total.ts": "export const sharedTotal = () => 1",
        "app/pages/index.vue": "<script setup>sharedTotal()</script>",
        "server/api/total.get.ts": `${owner === "nitro excluded" ? "// @imports-disable\n" : ""}export default () => sharedTotal()`,
      },
    });
    expect(
      result.diagnostics.map(({ code, related }) => [
        code,
        related?.map(({ file }) => file?.split(/[/\\]/).at(-1)),
      ]),
    ).toEqual([["NUXT0058", [owner === "nitro" ? "index.vue" : "total.get.ts"]]]);
  },
);

test("scoping to a later consumer keeps the diagnostic and all its reference ranges", async () => {
  const result = await runProjectFixture({
    rules,
    framework: "nuxt",
    run: { affectedFiles: ["app/pages/z.vue"] },
    files: {
      "app/composables/deep/useNested.ts": "export const useFirst = () => 1, useNested = () => 2",
      "app/pages/a.vue": "<script setup>useFirst()</script>",
      "app/pages/z.vue": "<script setup>\nuseNested()\nuseNested()\n</script>",
    },
  });
  expect(result.diagnostics.map(({ code, related }) => [code, related?.length])).toEqual([
    ["NUXT0019", 3],
  ]);
  expect(result.diagnostics[0]?.message).not.toContain("useFirst");
});

function manifest(app: string[], nitro: string[], excludeApp = false) {
  const entries = (names: string[]) =>
    names.map((name) => ({ name, from: "test-module", kind: "module" }));
  return JSON.stringify({
    generatedAt: new Date(Date.now() + 1000).toISOString(),
    autoImportEnabled: true,
    autoImports: entries(app),
    autoImportTransform: {
      include: [],
      exclude: excludeApp ? [{ source: "/pages/", flags: "" }] : [],
    },
    nitroAutoImportEnabled: true,
    nitroAutoImports: entries(nitro),
    nitroAutoImportTransform: {
      include: [{ glob: "**/*.ts" }],
      exclude: [],
      commentsDisable: ["@imports-disable"],
    },
    components: [],
  });
}

test("chaotic-art/app app/components/create/NftMintForm.vue:4 imports useNftForm explicitly", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/create/useNftForm.ts": "export function useNftForm(options: object) {}",
      "app/composables/onchain/useNftPallets.ts": "export function useNftPallets() {}",
      "app/components/create/NftMintForm.vue": `<script setup lang="ts">
import { useNftForm } from '~/composables/create/useNftForm'
useNftForm(options)
</script>`,
      "app/components/BurnModal.vue": `<script setup lang="ts">
import { useNftPallets } from '~/composables/onchain/useNftPallets'
const { burnNfts } = useNftPallets()
</script>`,
    },
  });

  expect(result.diagnostics).toEqual([]);
});

test("MindCollaps/swindler app/pages/lobby/[id].vue:118 imports useLobbySocket explicitly", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/sockets/lobby.ts": "export function useLobbySocket(lobbyId: string) {}",
      "app/pages/lobby/[id].vue": `<script setup lang="ts">
import { useLobbySocket } from '~/composables/sockets/lobby';
const { lobbySocket } = useLobbySocket(lobbyId);
</script>`,
    },
  });

  expect(result.diagnostics).toEqual([]);
});

test("Rule-34/App app/composables/index.js:1 re-exports nested composables", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/index.js": `export * from './navigation/useMenu'
export * from './navigation/useSearchMenu'`,
      "app/composables/navigation/useMenu.ts": "export const useMenu = () => ({})",
      "app/composables/navigation/useSearchMenu.ts": "export const useSearchMenu = () => ({})",
      "app/composables/navigation/useHidden.ts": "export const useHidden = () => ({})",
      "app/layouts/default.vue": `<script setup lang="ts">
const { value: isMenuActive, toggle: toggleMenu } = useMenu()
const { toggle: toggleSearchMenu } = useSearchMenu()
useHidden()
</script>`,
    },
  });

  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0019", "useHidden.ts"],
  ]);
});

test("wolfstar-project/wolfstar.rocks shared/utils/storage/cloudflare-kv-fallback.ts:31 is loaded by path", async () => {
  const result = await runRuleFixture({
    rule: noNestedSharedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "shared/utils/storage/cloudflare-kv-fallback.ts": `export default defineDriver((options: CloudflareKVFallbackOptions) => ({}))`,
      "modules/cache.ts": `import { createResolver } from "@nuxt/kit"
const { resolve } = createResolver(import.meta.url)
const cloudflareKVFallbackDriver = resolve("../shared/utils/storage/cloudflare-kv-fallback.ts");
export default defineNuxtModule({ setup() { const storage = { driver: cloudflareKVFallbackDriver } } })`,
      "shared/utils/storage/ttl.ts": "export const ttl = 60",
      "shared/types/storage/options.ts": "export interface StorageOptions { ttl: number }",
      "app/composables/useCache.ts":
        "export function useCache(options: StorageOptions) { return options.ttl || ttl }",
    },
  });

  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0058", "options.ts"],
    ["NUXT0058", "ttl.ts"],
  ]);
});
