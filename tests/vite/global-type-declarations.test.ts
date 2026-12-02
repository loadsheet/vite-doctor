import { relative } from "pathe";
import { expect, test } from "vite-plus/test";
import ts from "typescript";
import { runProjectFixture } from "../../src/core/testkit.ts";
import { noUntypedDefine, noUntypedEnv } from "../../src/rules.ts";

async function diagnose(declaration: string) {
  return runProjectFixture({
    framework: "vite",
    rules: [noUntypedDefine, noUntypedEnv],
    files: {
      "vite.config.ts": "export default { define: { __BUILD__: '1' } }",
      "src/main.ts": "console.log(__BUILD__, import.meta.env.VITE_API_URL)",
      "src/vite-env.d.ts": declaration,
    },
  });
}

test("hslr-s/sun-panel src/utils/request/axios.ts:5 uses a key declared in src/typings/env.d.ts", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "vite",
    rules: [noUntypedEnv],
    files: {
      "tsconfig.json": '{ "exclude": ["node_modules", "dist", "service"] }',
      "src/typings/env.d.ts": `/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_GLOB_API_URL: string;
}`,
      "src/utils/request/axios.ts": `import axios from 'axios'
const service = axios.create({
  baseURL: import.meta.env.VITE_GLOB_API_URL,
})
export default service`,
      "src/main.ts": "console.log(import.meta.env.VITE_UNDECLARED)",
    },
  });

  expect(diagnostics.map(({ why }) => why)).toEqual([
    "import.meta.env.VITE_UNDECLARED is used but not declared on ImportMetaEnv.",
  ]);
});

test("an unrelated declaration with a parser error does not hide missing declarations", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "vite",
    rules: [noUntypedDefine, noUntypedEnv],
    files: {
      "vite.config.ts": "export default { define: { __BUILD__: '1' } }",
      "src/main.ts": "console.log(__BUILD__, import.meta.env.VITE_API_URL)",
      "src/typings/legacy.d.ts": "declare namespace Legacy { interface Options {}; }",
    },
  });

  expect(diagnostics.map(({ code }) => code).sort()).toEqual(["VITE0006", "VITE0011"]);
});

test.each([
  ["excluded", "", ["VITE0011"]],
  ["referenced", '/// <reference path="../fixtures/env.d.ts" />\n', []],
  ["imported", 'import "../fixtures/env";\n', []],
])("uses an %s declaration only if TypeScript loads it", async (_, dependency, codes) => {
  const { diagnostics } = await runProjectFixture({
    framework: "vite",
    rules: [noUntypedEnv],
    files: {
      "tsconfig.json": '{ "include": ["src"], "exclude": ["fixtures", "env.d.ts"] }',
      "src/main.ts": `${dependency}console.log(import.meta.env.VITE_API_URL)`,
      "fixtures/env.d.ts": "interface ImportMetaEnv { VITE_API_URL: string }",
      "env.d.ts": "interface ImportMetaEnv { VITE_API_URL: string }",
    },
  });

  expect(diagnostics.map(({ code }) => code)).toEqual(codes);
});

test("keeps declaration evidence separate for referenced TypeScript projects", async () => {
  const { diagnostics, root } = await runProjectFixture({
    framework: "vite",
    rules: [noUntypedEnv],
    files: {
      "tsconfig.json":
        '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.tools.json" }] }',
      "tsconfig.app.json": '{ "extends": "./app/tsconfig.base.json" }',
      "app/tsconfig.base.json": '{ "include": ["./**/*"] }',
      "tsconfig.tools.json": '{ "include": ["tools"] }',
      "app/main.ts": "console.log(import.meta.env.VITE_API_URL)",
      "app/App.vue": '<script setup lang="ts">console.log(import.meta.env.VITE_API_URL)</script>',
      "tools/main.ts": "console.log(import.meta.env.VITE_API_URL)",
      "tools/env.d.ts": "interface ImportMetaEnv { VITE_API_URL: string }",
    },
  });

  expect(diagnostics.map(({ file }) => relative(root, file)).sort()).toEqual([
    "app/App.vue",
    "app/main.ts",
  ]);
});

test.each([
  ["Vue import", '<script setup lang="ts">import "@shared/EnvLoader.vue";'],
  ["script src", '<script setup lang="ts">'],
  [
    "script setup generic",
    '<script setup lang="ts" generic="T extends import(\'../shared/env\').Model">',
  ],
])(
  "follows a %s to a declaration outside the TypeScript config's include",
  async (edge, script) => {
    const { diagnostics } = await runProjectFixture({
      framework: "vite",
      rules: [noUntypedEnv],
      files: {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { moduleResolution: "bundler", paths: { "@shared/*": ["./shared/*"] } },
          include: ["src/**/*.vue"],
        }),
        "src/App.vue": `${script}\nconsole.log(import.meta.env.VITE_TYPED, import.meta.env.VITE_MISSING)\n</script>`,
        ...(edge === "script src" && {
          "src/Loader.vue": '<script lang="ts" src="../shared/loader.ts"></script>',
        }),
        "shared/EnvLoader.vue": '<script setup lang="ts">import "./env"</script>',
        "shared/loader.ts": 'import "./env"; export default {}',
        "shared/env.d.ts":
          "export interface Model {} declare global { interface ImportMetaEnv { VITE_TYPED: string } }",
        "shared/unrelated.d.ts": "interface ImportMetaEnv { VITE_MISSING: string }",
      },
    });

    expect(diagnostics.map(({ why }) => why)).toEqual([
      "import.meta.env.VITE_MISSING is used but not declared on ImportMetaEnv.",
    ]);
  },
);

test.each([
  [
    "src",
    "import { fileURLToPath, URL } from 'node:url';",
    "fileURLToPath(new URL('./src', import.meta.url))",
  ],
  ["shared", "import { resolve } from 'node:path';", "resolve(__dirname, 'shared')"],
])("follows a Vite alias to a Vue component in %s", async (target, imports, replacement) => {
  const { diagnostics, root } = await runProjectFixture({
    framework: "vite",
    rules: [noUntypedEnv],
    files: {
      "vite.config.ts": `${imports}
export default { resolve: { alias: { '@': ${replacement} } } };`,
      "tsconfig.json": '{ "include": ["src", "shared"] }',
      "src/vue.d.ts":
        "declare module '*.vue' { const component: unknown; export default component }",
      "src/main.ts": `import App from '@/App.vue';
console.log(App, import.meta.env.VITE_TYPED, import.meta.env.VITE_APP);`,
      "src/other.ts": "console.log(import.meta.env.VITE_OTHER)",
      [`${target}/App.vue`]: '<script setup lang="ts">import "../types/env"</script>',
      "types/env.d.ts": "interface ImportMetaEnv { VITE_TYPED: string }",
    },
  });

  expect(
    diagnostics
      .map(({ file, why }) => [relative(root, file), why])
      .sort(([left], [right]) => left!.localeCompare(right!)),
  ).toEqual([
    ["src/main.ts", "import.meta.env.VITE_APP is used but not declared on ImportMetaEnv."],
    ["src/other.ts", "import.meta.env.VITE_OTHER is used but not declared on ImportMetaEnv."],
  ]);
});

test.each(["./Unresolved.vue", "@/Unresolved.vue", "@/Excluded.vue"])(
  "treats an unknown or out-of-project dependency (%s) as incomplete only in its TypeScript project",
  async (specifier) => {
    const { diagnostics, root } = await runProjectFixture({
      framework: "vite",
      rules: [noUntypedEnv],
      files: {
        "vite.config.ts": `import { resolve } from 'node:path';
export default { resolve: { alias: { '@': resolve(__dirname, 'app') } } };`,
        "app/tsconfig.json": '{ "include": ["*.vue"], "exclude": ["Excluded.vue"] }',
        "app/Excluded.vue": "<template><p>Excluded</p></template>",
        "app/App.vue": `<script setup lang="ts">
import "${specifier}";
console.log(import.meta.env.VITE_API_URL);
</script>`,
        "tools/tsconfig.json": '{ "include": ["*.ts"] }',
        "tools/main.ts": "console.log(import.meta.env.VITE_API_URL)",
      },
    });

    expect(diagnostics.map(({ file }) => relative(root, file))).toEqual(["tools/main.ts"]);
  },
);

test.each([
  "declare global { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }\nexport = function legacy(): T;",
  "declare global { const __BUILD__: string }\nexport = function legacy(): T;\ndeclare global { interface ImportMetaEnv { VITE_API_URL: string } }",
  "declare global { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }\nexport = function legacy(): T;\nexport = function other(): T;",
  "declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }\nconst broken = ;",
])("does not report missing declarations when parsing is incomplete: %s", async (source) => {
  expect((await diagnose(source)).diagnostics).toEqual([]);
});

test.each([
  "declare const __BUILD__: string; interface ImportMetaEnv { readonly VITE_API_URL: string }",
  "declare let __BUILD__: string; interface ImportMetaEnv { 'VITE_API_URL': string }",
  "declare var other: string, __BUILD__: string; interface ImportMetaEnv { VITE_API_URL?: string }",
  "const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }",
  "export {}; declare global { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }",
  "import type { Config } from './config'; declare global { const __BUILD__: Config; interface ImportMetaEnv { VITE_API_URL: string } }",
  "declare const __BUILD__: string; interface ImportMetaEnv { ['VITE_API_URL']: string }",
  "declare const __BUILD__: string; interface ImportMetaEnv { get VITE_API_URL(): string }",
  "declare const __BUILD__: string; interface ImportMetaEnv { set VITE_API_URL(value: string) }",
  "declare const __BUILD__: string; interface ImportMetaEnv { OTHER: string }; interface ImportMetaEnv { VITE_API_URL: string }",
  "declare const __BUILD__: string; interface BaseEnv { VITE_API_URL: string }; interface ImportMetaEnv extends BaseEnv {}",
  "declare const __BUILD__: string; interface BaseEnv { OTHER: string }; interface MiddleEnv extends BaseEnv { VITE_API_URL: string }; interface ImportMetaEnv extends MiddleEnv {}",
])("accepts global declaration evidence: %s", async (source) => {
  expect((await diagnose(source)).diagnostics).toEqual([]);
});

test.each([
  "export declare const __BUILD__: string; export interface ImportMetaEnv { VITE_API_URL: string }",
  "export {}; declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }",
  "import type { Config } from './config'; declare const __BUILD__: Config; interface ImportMetaEnv { VITE_API_URL: string }",
  "declare namespace Other { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }",
  "declare module 'other' { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }",
  "export as namespace Example; export declare const __BUILD__: string; export interface ImportMetaEnv { VITE_API_URL: string }",
  "// declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }",
  "/* declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } */",
  "type Example = 'declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }'",
  "declare const __BUILD__EXTRA: string; interface ImportMetaEnvExtra { VITE_API_URL: string }",
])("does not mistake local declarations or text for global types: %s", async (source) => {
  const result = await diagnose(source);
  expect(result.diagnostics.map(({ code }) => code).sort()).toEqual(["VITE0006", "VITE0011"]);
});

test.each([
  "interface ImportMetaEnv {}; interface Other { VITE_API_URL: string }",
  "interface ImportMetaEnv { OTHER: { VITE_API_URL: string } }",
  "interface ImportMetaEnv { OTHER: 'VITE_API_URL' }",
  "interface ImportMetaEnv { /* VITE_API_URL: string */ }",
  "interface ImportMetaEnv { [VITE_API_URL]: string }",
  "interface BaseEnv { VITE_API_URL: string }; interface ImportMetaEnv extends Other.BaseEnv {}",
  "interface BaseEnv extends ImportMetaEnv {}; interface ImportMetaEnv extends BaseEnv {}",
])("requires an actual ImportMetaEnv property: %s", async (source) => {
  const result = await diagnose(`declare const __BUILD__: string; ${source}`);
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VITE0011"]);
});

test.each([
  ["declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }", true],
  [
    "declare const __BUILD__: string; interface Environment { VITE_API_URL: string }; interface ImportMetaEnv extends Environment {}",
    true,
  ],
  [
    "export {}; declare global { const __BUILD__: string; interface Environment { VITE_API_URL: string }; interface ImportMetaEnv extends Environment {} }",
    true,
  ],
  [
    "export {}; declare global { const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string } }",
    true,
  ],
  [
    "export declare const __BUILD__: string; export interface ImportMetaEnv { VITE_API_URL: string }",
    false,
  ],
  [
    "export {}; declare const __BUILD__: string; interface ImportMetaEnv { VITE_API_URL: string }",
    false,
  ],
])("agrees with TypeScript's global declaration scope: %s", async (declaration, global) => {
  const sources = new Map([
    [
      "/app/vite-env.d.ts",
      ts.createSourceFile("/app/vite-env.d.ts", declaration, ts.ScriptTarget.Latest),
    ],
    [
      "/app/main.ts",
      ts.createSourceFile(
        "/app/main.ts",
        "export const build = __BUILD__; export const url = ({} as ImportMetaEnv).VITE_API_URL",
        ts.ScriptTarget.Latest,
      ),
    ],
  ]);
  const host = ts.createCompilerHost({ noLib: true });
  host.getSourceFile = (file) => sources.get(file);
  const program = ts.createProgram([...sources.keys()], { noLib: true, noEmit: true }, host);
  const semantic = program.getSemanticDiagnostics(sources.get("/app/main.ts"));
  expect(semantic.map((diagnostic) => diagnostic.code)).toEqual(global ? [] : [2304, 2304]);
  expect((await diagnose(declaration)).diagnostics.map(({ code }) => code).sort()).toEqual(
    global ? [] : ["VITE0006", "VITE0011"],
  );
});
