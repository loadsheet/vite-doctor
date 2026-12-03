import { configDefaults, defineConfig } from "vite-plus";
import { fileURLToPath } from "node:url";

const ruleFileImports = ["node:fs", "fs", "node:fs/promises", "fs/promises"].map((name) => ({
  name,
  message: "Rules read files through ctx.fs so Doctor can track their inputs.",
}));
const untrackedReadHelpers = {
  group: ["**/core/internal/runtime-graph.js", "**/core/internal/source-inventory.js"],
  importNames: ["isNuxtManifestConfigurationCurrent", "selectScanFiles"],
  message: "This helper reads files Doctor cannot track as Rule inputs.",
};

export default defineConfig({
  pack: {
    deps: { neverBundle: ["eslint-plugin-vue", "oxc-parser", "typescript"] },
  },
  staged: {
    "*": "vp check --fix",
  },
  fmt: { ignorePatterns: ["**/dist/**", "**/.vue-doctor/**"] },
  lint: {
    ignorePatterns: [
      "**/dist/**",
      "**/.vue-doctor/**",
      "docs/app/**",
      "docs/server/**",
      "docs/examples/**",
      "tests/fixtures/**",
    ],
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ["src/rule-packs/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ruleFileImports,
              patterns: [untrackedReadHelpers],
            },
          ],
          "no-restricted-properties": [
            "error",
            { object: "ts", property: "sys", message: "Rules read files through ctx.fs." },
            {
              object: "process",
              property: "env",
              message: "Rule results must not depend on the environment.",
            },
            {
              object: "process",
              property: "cwd",
              message: "Rules resolve paths from ctx.project.root.",
            },
          ],
        },
      },
      {
        // The Nuxt module runs inside the Nuxt host and writes the Doctor manifest; it is not a Rule.
        files: ["src/rule-packs/nuxt/module.ts"],
        rules: { "no-restricted-imports": "off", "no-restricted-properties": "off" },
      },
      {
        // Typed AST code. A directory joins this list once it no longer uses `AnyNode`.
        // A later override replaces an earlier rule's options, so this entry repeats the ctx.fs
        // import restrictions for the rule-pack directories it lists.
        files: [
          "src/core/ast.ts",
          "src/rule-packs/mcp/**/*.ts",
          "src/rule-packs/pinia/**/*.ts",
          "src/rule-packs/typescript/**/*.ts",
          "src/rule-packs/vite/rules/plugin-hmr.ts",
          "src/rule-packs/vite/rules/plugin-hmr/**/*.ts",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: ruleFileImports,
              patterns: [
                untrackedReadHelpers,
                {
                  group: ["**"],
                  importNames: ["AnyNode"],
                  message: "Use the oxc node types from core/ast.ts.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["src/rule-packs/h3/**/*.ts"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: ["node:fs", "fs", "node:fs/promises", "fs/promises"].map((name) => ({
                name,
                message: "Rules read files through ctx.fs so Doctor can track their inputs.",
              })),
              patterns: [
                {
                  group: [
                    "**/core/internal/runtime-graph.js",
                    "**/core/internal/source-inventory.js",
                  ],
                  importNames: ["isNuxtManifestConfigurationCurrent", "selectScanFiles"],
                  message: "This helper reads files Doctor cannot track as Rule inputs.",
                },
                {
                  group: ["**"],
                  importNames: ["AnyNode"],
                  message: "Use the oxc node types from core/ast.ts.",
                },
              ],
            },
          ],
        },
      },
    ],
  },
  run: {
    cache: true,
  },
  test: {
    // Nuxt test utils must register hooks with the same Vitest instance as Vite+.
    alias: [
      { find: /^vitest$/, replacement: fileURLToPath(import.meta.resolve("vite-plus/test")) },
    ],
    server: { deps: { inline: ["@nuxt/test-utils"] } },
    // Agent worktrees under .claude/ are full repo checkouts; collecting them duplicates and breaks the suite.
    exclude: [...configDefaults.exclude, "**/.claude/**"],
    setupFiles: [fileURLToPath(new URL("./tests/setup.ts", import.meta.url))],
  },
});
