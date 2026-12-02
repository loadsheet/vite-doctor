import { expect, test } from "vite-plus/test";
import { noRawColors } from "../../../src/rule-packs/design-system/index.ts";
import { fixedColorConsequence } from "../../../src/rule-packs/design-system/rules/copy.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";

const tailwind = { tailwindcss: "^4.0.0" };
const theme =
  '@import "tailwindcss";\n@theme { --color-primary: #3b82f6; --color-muted: #f4f4f5; }\n';

// harlan-zw/requestindexing.com layers/pro-gsc/app/components/pro/ProGscControlBar.vue:468
const controlBar = [
  "<template>",
  '  <button type="button" class="w-full rounded-md text-mini text-muted">Clear</button>',
  "</template>",
  "",
].join("\n");

const nuxtConfig = (layers: string[]) =>
  `export default defineNuxtConfig({\n  extends: [${layers.map((layer) => `'${layer}'`).join(", ")}],\n})\n`;

const layeredApp = (layers: string[], config = nuxtConfig(layers)) =>
  runProjectFixture({
    framework: "nuxt",
    dependencies: tailwind,
    rules: [noRawColors],
    files: {
      "nuxt.config.ts": config,
      "layers/core/app/assets/css/og-theme.css": theme,
      "layers/pro-gsc/nuxt.config.ts": "export default defineNuxtConfig({})\n",
      "layers/pro-gsc/app/components/pro/ProGscControlBar.vue": controlBar,
    },
  });

test("does not call a class undeclared when the Nuxt app extends a layer by package name", async () => {
  const result = await layeredApp(["./layers/pro-gsc", "./layers/core", "@nuxtseo/pro-search"]);
  expect(result.diagnostics).toEqual([]);
  expect(
    (result.project.evidenceGaps ?? []).map((gap) => [gap.files, gap.message.slice(0, 50)]),
  ).toEqual([
    [
      ["layers/pro-gsc/app/components/pro/ProGscControlBar.vue"],
      "DS0002 did not report 1 undeclared color class in ",
    ],
  ]);
});

test.each([
  ["every layer is local", nuxtConfig(["./layers/pro-gsc", "./layers/core"])],
  [
    "a spread sets other options",
    "export default defineNuxtConfig({\n  ...(process.env.DEV ? { devtools: { enabled: true } } : {}),\n})\n",
  ],
])("still reports an undeclared color class when %s", async (_, config) => {
  const result = await layeredApp([], config);
  expect(result.diagnostics.map((d) => [d.code, d.why])).toEqual([
    [
      "DS0002",
      expect.stringMatching(
        /^"text-mini" is not a declared theme color\. Tailwind generates no CSS/,
      ),
    ],
  ]);
});

// Flo0806/nuxt.care app/components/maintainer/ModuleCard.vue:294-301
const shimmer = [
  '<template><div class="shimmer" /></template>',
  "<style scoped>",
  ".shimmer {",
  "  background:",
  "    linear-gradient(",
  "      100deg,",
  "      transparent 0%,",
  "      rgba(251, 191, 36, 0) 15%,",
  "      rgba(251, 191, 36, 0.45) 50%,",
  "      rgba(251, 191, 36, 0) 85%,",
  "      transparent 100%",
  "    );",
  "  border-color: #8e918f1f;",
  "  color: rgb(252 211 77);",
  "}",
  "</style>",
  "",
].join("\n");

test("keeps a <style> color's opacity in the fix and skips fully transparent stops", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: { ...tailwind, "@nuxt/ui": "^4.0.0" },
    rules: [noRawColors],
    files: { "app/components/maintainer/ModuleCard.vue": shimmer },
  });
  expect(result.diagnostics.map((d) => [d.range!.line, d.suggestion])).toEqual([
    [
      9,
      "Replace rgba(251, 191, 36, 0.45) with a Nuxt UI color variable at the same 45% opacity, such as color-mix(in srgb, var(--ui-primary) 45%, transparent), or a theme variable declared in the theme stylesheet.",
    ],
    [
      13,
      "Replace #8e918f1f with a Nuxt UI color variable at the same 12.2% opacity, such as color-mix(in srgb, var(--ui-primary) 12.2%, transparent), or a theme variable declared in the theme stylesheet.",
    ],
    [
      14,
      "Replace rgb(252 211 77) with a Nuxt UI color variable such as var(--ui-primary) or var(--ui-text-muted), or a theme variable declared in the theme stylesheet.",
    ],
  ]);
});

// chaotic-art/app app/components/common/card/CollectionCard.client.vue:110
const collectionCard = [
  "<template>",
  '  <div class="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">Volume</div>',
  '  <div class="bg-gray-100 dark:text-gray-400">Items</div>',
  "</template>",
  "",
].join("\n");

test("does not say a raw palette color ignores dark mode when the class string pairs it with dark:", async () => {
  const files = { "app/assets/css/main.css": theme, "app/CollectionCard.vue": collectionCard };
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: tailwind,
    rules: [noRawColors],
    files,
  });
  const why = (className: string) =>
    result.diagnostics.find((d) => d.why.startsWith(`"${className}"`))!.why;
  const paired = expect.stringContaining("only through its hand-written dark: pair");
  expect(why("text-gray-500")).toEqual(paired);
  expect(why("dark:text-gray-400")).toEqual(paired);
  expect(why("bg-gray-100")).toEqual(expect.stringContaining(fixedColorConsequence));
});

// hslr-s/sun-panel src/icons/500.vue:3
const illustration = [
  "<template>",
  '  <div class="text-primary">',
  '    <svg viewBox="0 0 400 300" fill="none">',
  '      <mask id="a"><path d="M0 0Z" fill="#fff" /></mask>',
  '      <path d="M0 0Z" fill="#EBEBEB" />',
  '      <path d="M1 1Z" fill="#fff" />',
  '      <path d="M2 2Z" fill="currentColor" />',
  "    </svg>",
  '    <svg viewBox="0 0 24 24"><path d="M3 3Z" fill="#455A64" stroke="#455A64" /></svg>',
  "  </div>",
  "</template>",
  "",
].join("\n");

test("does not offer currentColor for a shape in an <svg> that paints several colors", async () => {
  const files = { "src/styles.css": theme, "src/icons/500.vue": illustration };
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: tailwind,
    rules: [noRawColors],
    files,
  });
  expect(result.diagnostics.map((d) => [d.range!.line, d.suggestion])).toEqual([
    [
      5,
      expect.stringMatching(/^Replace fill="#EBEBEB" with .* currentColor would give its shapes/),
    ],
    [6, expect.stringMatching(/^Replace fill="#fff" with .* currentColor would give its shapes/)],
    [9, expect.stringMatching(/^Use currentColor with a text color class/)],
    [9, expect.stringMatching(/^Use currentColor with a text color class/)],
  ]);
});
