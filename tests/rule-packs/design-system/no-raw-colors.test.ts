import { expect, test } from "vite-plus/test";
import { noRawColors } from "../../../src/rule-packs/design-system/index.ts";
import { fixedColorConsequence } from "../../../src/rule-packs/design-system/rules/copy.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";

const tailwind = { tailwindcss: "^4.0.0" };
const theme =
  '@import "tailwindcss";\n@theme { --color-primary: #3b82f6; --color-muted: #f4f4f5; }\n';

test.each([
  ["^3.4.0", "@tailwind base;", false],
  ["^3.4.0", '@import "tailwindcss";', false],
  ["^4.0.0", '@import "tailwindcss";', true],
  ["^4.0.0", '@import "tailwindcss"; @theme { --color-*: initial; }', false],
  ["^4.0.0", '@import "tailwindcss"; @theme { --color-white: #fdfdff; }', false],
])("requires an exact and available paint token (%s, %s)", async (version, css, hasWhite) => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: { tailwindcss: version },
    rules: [noRawColors],
    files: {
      "src/styles.css": `${css}\n:root { --color-exact: #b3d4fc; }`,
      "src/App.vue": `<template><div /></template>
<style>
.example { color: #fff; background: #fdfeff; border: 1px solid #b2d4fc; outline: 1px solid #b3d4fc; }
</style>`,
    },
  });
  const [white, nearWhite, nearToken, exact] = result.diagnostics.map((item) => item.suggestion);
  expect(white).toContain(hasWhite ? "var(--color-white)" : "var(--color-<name>)");
  for (const suggestion of [nearWhite, nearToken]) {
    expect(suggestion).toContain("var(--color-<name>)");
    expect(suggestion).not.toContain("Use the same variable");
  }
  expect(exact).toContain("var(--color-exact)");
  expect(exact).not.toContain("Use the same variable");
});

test("does not recommend a token available only in another selector", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: tailwind,
    rules: [noRawColors],
    files: {
      "src/styles.css": `${theme}
.unrelated { --color-local: #123456; }
:root { --color-alias: var(--color-local); }
.sample::after { content: "--color-example: #123456;"; }`,
      "src/App.vue": `<template><div class="example" /></template>
<style>.example { color: #123456; }</style>`,
    },
  });
  expect(result.diagnostics[0]?.suggestion).toContain("var(--color-<name>)");
});

// harlan-zw/requestindexing.com layers/pro-gsc/app/components/pro/ProGscControlBar.vue:468
const controlBar = [
  "<template>",
  '  <button type="button" class="w-full rounded-md text-mini text-muted">Clear</button>',
  "</template>",
  "",
].join("\n");

// harlan-zw/requestindexing.com layers/pro-saas/app/components/ProLiveWorkDetails.vue:20
const liveWork = [
  "<template>",
  `  <span class="size-1.5 shrink-0 rounded-full" :class="activity.phase === 'running' ? 'bg-primary motion-safe:animate-pulse' : activity.phase === 'paused' ? 'bg-warning' : 'bg-dimmed'" aria-hidden="true" />`,
  "</template>",
  "",
].join("\n");

const nuxtConfig = (layers: string[]) =>
  `export default defineNuxtConfig({\n  extends: [${layers.map((layer) => `'${layer}'`).join(", ")}],\n})\n`;

const installedLayers = {
  "node_modules/@nuxtseo/pro-search/package.json": '{ "name": "@nuxtseo/pro-search" }\n',
  "node_modules/@nuxtseo/pro-search/nuxt.config.ts": nuxtConfig(["@nuxtseo/design-system"]),
  "node_modules/@nuxtseo/design-system/package.json": '{ "name": "@nuxtseo/design-system" }\n',
  "node_modules/@nuxtseo/design-system/nuxt.config.ts": "export default defineNuxtConfig({})\n",
  "node_modules/@nuxtseo/design-system/css/global.css":
    ":root {\n  --ui-text-dimmed: oklch(47.5% 0.052 292);\n}\n.text-mini {\n  @apply text-[10px];\n}\n",
};

const layeredApp = (
  layers: string[],
  { config = nuxtConfig(layers), installed = {} as Record<string, string> } = {},
) =>
  runProjectFixture({
    framework: "nuxt",
    dependencies: { ...tailwind, "@nuxt/ui": "^4.0.0" },
    rules: [noRawColors],
    files: {
      "nuxt.config.ts": config,
      "layers/core/app/assets/css/og-theme.css": theme,
      "layers/pro-gsc/nuxt.config.ts": "export default defineNuxtConfig({})\n",
      "layers/pro-gsc/app/components/pro/ProGscControlBar.vue": controlBar,
      "layers/pro-saas/nuxt.config.ts": "export default defineNuxtConfig({})\n",
      "layers/pro-saas/app/components/ProLiveWorkDetails.vue": liveWork,
      ...installed,
    },
  });

const undeclared = (result: Awaited<ReturnType<typeof layeredApp>>) =>
  result.diagnostics.map((d) => [
    d.file!.slice(d.file!.indexOf("layers/")),
    (
      d.why.match(/^"([^"]+)" is not a declared/) ??
      d.why.match(/^Doctor could not find a declaration for "([^"]+)"/)
    )?.[1],
  ]);

test("reads the classes a package layer declares instead of calling them undeclared", async () => {
  const result = await layeredApp(
    ["./layers/pro-gsc", "./layers/pro-saas", "./layers/core", "@nuxtseo/pro-search"],
    { installed: installedLayers },
  );
  expect(undeclared(result)).toEqual([
    ["layers/pro-saas/app/components/ProLiveWorkDetails.vue", "bg-dimmed"],
  ]);
  expect(result.diagnostics[0]!.why).not.toContain("Evidence is partial");
});

test("reports an undeclared class with partial evidence when a package layer is not installed", async () => {
  const result = await layeredApp(["./layers/pro-gsc", "./layers/pro-saas", "@nuxtseo/pro-search"]);
  expect(undeclared(result)).toEqual([
    ["layers/pro-gsc/app/components/pro/ProGscControlBar.vue", "text-mini"],
    ["layers/pro-saas/app/components/ProLiveWorkDetails.vue", "bg-dimmed"],
  ]);
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic.why).toContain(
      'Evidence is partial: Doctor could not read these Nuxt layers or their extends: "@nuxtseo/pro-search"',
    );
    expect(diagnostic.confidence).toBe("heuristic-low");
  }
});

test("finds package layers reached through a local layer", async () => {
  const result = await layeredApp(["./layers/pro-gsc"], {
    installed: {
      ...installedLayers,
      "app/components/ControlBar.vue": controlBar,
      "layers/pro-gsc/nuxt.config.ts": nuxtConfig(["@nuxtseo/pro-search"]),
    },
  });
  expect(undeclared(result)).toEqual([
    ["layers/pro-saas/app/components/ProLiveWorkDetails.vue", "bg-dimmed"],
  ]);
});

test("qualifies undeclared classes when a package layer's extends is dynamic", async () => {
  const result = await layeredApp(["@nuxtseo/pro-search"], {
    installed: {
      ...installedLayers,
      "node_modules/@nuxtseo/pro-search/nuxt.config.ts":
        "import layers from './layers'; export default defineNuxtConfig({ extends: layers });",
    },
  });
  expect(result.diagnostics.find((item) => item.why.includes('"text-mini"'))).toMatchObject({
    confidence: "heuristic-low",
    why: expect.stringContaining("@nuxtseo/pro-search (its extends)"),
  });
});

test("qualifies undeclared classes when the app's own extends is dynamic", async () => {
  const result = await layeredApp([], {
    config: "import layers from './layers'; export default defineNuxtConfig({ extends: layers });",
    installed: { ...installedLayers, "app/components/ControlBar.vue": controlBar },
  });
  expect(
    result.diagnostics.find((item) => item.file?.endsWith("app/components/ControlBar.vue")),
  ).toMatchObject({
    confidence: "heuristic-low",
    why: expect.stringContaining("nuxt.config.ts (its extends)"),
    suggestion: "Check the unread layers before changing the class.",
  });
});

test.each([
  ["every layer is local", nuxtConfig(["./layers/pro-gsc", "./layers/core"])],
  [
    "a spread sets other options",
    "export default defineNuxtConfig({\n  ...(process.env.DEV ? { devtools: { enabled: true } } : {}),\n})\n",
  ],
])("still reports an undeclared color class when %s", async (_, config) => {
  const result = await layeredApp([], { config });
  expect(undeclared(result)).toEqual([
    ["layers/pro-gsc/app/components/pro/ProGscControlBar.vue", "text-mini"],
    ["layers/pro-saas/app/components/ProLiveWorkDetails.vue", "bg-dimmed"],
  ]);
  expect(result.diagnostics[0]!.why).not.toContain("Evidence is partial");
});

// Flo0806/nuxt.care app/components/maintainer/ModuleCard.vue:294-301,
// thunfisch987/otaku-dashboard app/components/GoogleSignIn.vue:197-198,
// wolfstar-project/wolfstar.rocks app/components/app/PreferencesDialog.vue:752,
// alexanderop/second-brain-nuxt app/components/content/Mermaid.vue:196-197,
// Ojansen/co-driver app/components/GearingPlot.vue:334-335
const translucent = [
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
  "}",
  ".google { box-shadow: 0 1px 2px 0 rgba(60, 64, 67, 0.3), 0 1px 3px 1px rgba(60, 64, 67, 0.15); }",
  ".current { background-color: oklch(0% 0 0 / 0.07); }",
  ".mindmap { background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.06); }",
  ".select { background: rgba(34, 211, 238, 0.12); border: 1px solid rgba(34, 211, 238, 0.4); }",
  ".plain { color: #00c16a; }",
  "</style>",
  "",
].join("\n");

test("names a variable in a <style> color fix only when it has the same color, and keeps opacity", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: { ...tailwind, "@nuxt/ui": "^4.0.0" },
    rules: [noRawColors],
    files: {
      "app/assets/css/main.css":
        '@import "tailwindcss";\n@theme { --color-green-500: #00C16A; --color-green-950: #052E16; --color-glow: var(--glow); }\n:root { --glow: rgba(34, 211, 238, 0.6); }\n',
      "app/components/ModuleCard.vue": translucent,
    },
  });
  const fixes = result.diagnostics.map((d) => [d.range!.line, d.suggestion]);
  const unnamed = (color: string, percent: string) =>
    `Replace ${color} with color-mix(in srgb, var(--color-<name>) ${percent}, transparent), where --color-<name> is a theme variable with the same color, declared in the theme stylesheet if none exists, and the mix keeps its ${percent} opacity.`;
  expect(fixes).toEqual([
    [9, unnamed("rgba(251, 191, 36, 0.45)", "45%")],
    [
      14,
      `${unnamed("rgba(60, 64, 67, 0.3)", "30%")} Use the same variable for rgba(60, 64, 67, 0.15) in "box-shadow" in this rule, so the colors stay matched.`,
    ],
    [
      14,
      `${unnamed("rgba(60, 64, 67, 0.15)", "15%")} Use the same variable for rgba(60, 64, 67, 0.3) in "box-shadow" in this rule, so the colors stay matched.`,
    ],
    [
      15,
      "Replace oklch(0% 0 0 / 0.07) with color-mix(in srgb, var(--color-black) 7%, transparent), where --color-black has the same color, and the mix keeps its 7% opacity.",
    ],
    [
      16,
      `Replace rgba(255, 255, 255, 0.03) with color-mix(in srgb, var(--color-white) 3%, transparent), where --color-white has the same color, and the mix keeps its 3% opacity. Use the same variable for rgba(255, 255, 255, 0.06) in "border" in this rule, so the colors stay matched.`,
    ],
    [
      16,
      `Replace rgba(255, 255, 255, 0.06) with color-mix(in srgb, var(--color-white) 6%, transparent), where --color-white has the same color, and the mix keeps its 6% opacity. Use the same variable for rgba(255, 255, 255, 0.03) in "background" in this rule, so the colors stay matched.`,
    ],
    [
      17,
      `${unnamed("rgba(34, 211, 238, 0.12)", "12%")} Use the same variable for rgba(34, 211, 238, 0.4) in "border" in this rule, so the colors stay matched.`,
    ],
    [
      17,
      `${unnamed("rgba(34, 211, 238, 0.4)", "40%")} Use the same variable for rgba(34, 211, 238, 0.12) in "background" in this rule, so the colors stay matched.`,
    ],
    [
      18,
      "Replace #00c16a with var(--color-green-500), where --color-green-500 has the same color.",
    ],
  ]);
});

// chaotic-art/app app/components/common/card/CollectionCard.client.vue:110,
// hslr-s/sun-panel src/views/home/components/AppStarter/index.vue:159
const darkClasses = [
  "<template>",
  '  <div class="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase">Volume</div>',
  '  <div class="bg-gray-100 dark:text-gray-400">Items</div>',
  '  <div class="p-[5px] rounded-xl overflow-auto border dark:border-zinc-700 bg-slate-200 dark:bg-zinc-900 ">Apps</div>',
  '  <div class="text-[12px] dark:text-red-500">Size is not a color</div>',
  '  <div class="hover:bg-blue-500 dark:hover:bg-[color:#414755]">Typed color</div>',
  "</template>",
  "",
].join("\n");

test("claims a dark: pair only when the class string sets the same color utility for dark mode", async () => {
  const files = { "app/assets/css/main.css": theme, "app/CollectionCard.vue": darkClasses };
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
  expect(why("dark:border-zinc-700")).toEqual(
    expect.stringContaining("The color applies only in dark mode"),
  );
  expect(why("bg-slate-200")).toEqual(paired);
  expect(why("dark:bg-zinc-900")).toEqual(paired);
  expect(why("dark:text-red-500")).toContain("The color applies only in dark mode");
  expect(why("hover:bg-blue-500")).toEqual(paired);
});

test("preserves small CSS and SVG alpha values", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: tailwind,
    rules: [noRawColors],
    files: {
      "src/styles.css": `${theme}\n:root { --color-ink: #003366; }`,
      "src/App.vue": `<template><svg><path fill="#00336680" /><path fill="#fff" /></svg></template>
<style>
.example { color: rgb(0 51 102 / 1e-4); background: rgb(0 51 102 / -10%); }
</style>`,
    },
  });
  expect(result.diagnostics).toHaveLength(3);
  const suggestion = (color: string) =>
    result.diagnostics.find((item) => item.why.includes(color))?.suggestion;
  expect(suggestion("1e-4")).toContain("color-mix(in srgb, var(--color-ink) 0.01%, transparent)");
  expect(suggestion("#00336680")).toContain("color-mix(in srgb, var(--color-ink) 50.196");
});

// hslr-s/sun-panel src/icons/500.vue:3, Ojansen/co-driver app/components/cluster/Dial.vue:53,
// pondorasti/duodmv src/components/diagrams/HandSignalsDiagram.tsx:30-35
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
  '    <svg viewBox="0 0 200 200">',
  '      <circle cx="100" cy="100" r="96" fill="#0f0f12" stroke="#27272a" stroke-width="1" />',
  "    </svg>",
  '    <svg viewBox="-60 0 120 120">',
  '      <line x1="25" y1="85" x2="-15" y2="85" stroke="#fbbf24" stroke-width="8" />',
  '      <circle cx="-15" cy="85" r="6" fill="#fbbf24" />',
  '      <path d="M4 4Z" fill="#00C16A" />',
  "    </svg>",
  "  </div>",
  "</template>",
  "",
].join("\n");

test("keeps distinct colors in SVG attributes written as JSX expressions", async () => {
  const result = await runProjectFixture({
    dependencies: tailwind,
    rules: [noRawColors],
    files: {
      "src/styles.css": theme,
      "src/Icon.tsx": `export const Icon = () => (
        <svg><path fill={"#ebebeb"} /><path fill={'#455a64'} /></svg>
      );`,
    },
  });
  expect(result.diagnostics).toHaveLength(2);
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic.suggestion).toContain("The <svg> paints several colors");
  }
});

test("names a variable for an SVG color only when it has the same color", async () => {
  const files = {
    "src/styles.css":
      '@import "tailwindcss";\n@theme { --color-primary: #3b82f6; --color-green-500: #00C16A; --color-green-950: #052E16; --color-streak-500: #ff9600; }\n',
    "src/icons/500.vue": illustration,
  };
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: tailwind,
    rules: [noRawColors],
    files,
  });
  const unnamed =
    "a theme variable with the same color, declaring --color-<name> in the theme stylesheet if none exists";
  const several =
    "The <svg> paints several colors, so currentColor would give its shapes the same color.";
  expect(result.diagnostics.map((d) => [d.range!.line, d.suggestion])).toEqual([
    [5, `Replace fill="#EBEBEB" on this shape with ${unnamed}. ${several}`],
    [
      6,
      `Replace fill="#fff" on this shape with var(--color-white), which has the same color. ${several}`,
    ],
    [
      9,
      `Use currentColor with a text color class, or ${unnamed}. Use the same variable for the other paint attributes set to #455A64 on line 9, so they stay matched.`,
    ],
    [
      9,
      `Use currentColor with a text color class, or ${unnamed}. Use the same variable for the other paint attributes set to #455A64 on line 9, so they stay matched.`,
    ],
    [11, `Replace fill="#0f0f12" on this shape with ${unnamed}. ${several}`],
    [11, `Replace stroke="#27272a" on this shape with ${unnamed}. ${several}`],
    [
      14,
      `Replace stroke="#fbbf24" on this shape with ${unnamed}. Use the same variable for the other paint attributes set to #fbbf24 on line 15, so they stay matched. ${several}`,
    ],
    [
      15,
      `Replace fill="#fbbf24" on this shape with ${unnamed}. Use the same variable for the other paint attributes set to #fbbf24 on line 14, so they stay matched. ${several}`,
    ],
    [
      16,
      `Replace fill="#00C16A" on this shape with var(--color-green-500), which has the same color. ${several}`,
    ],
  ]);
});
