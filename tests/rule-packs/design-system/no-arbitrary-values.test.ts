import { expect, test } from "vite-plus/test";
import { noArbitraryValues } from "../../../src/rule-packs/design-system/index.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";

const v4Theme = '@import "tailwindcss";\n@theme { --color-primary: #3b82f6; }\n';

async function findings(
  files: Record<string, string>,
  dependencies: Record<string, string> = { tailwindcss: "^4.0.0" },
) {
  const { diagnostics } = await runProjectFixture({
    framework: "vue",
    dependencies,
    rules: [noArbitraryValues],
    files,
  });
  return diagnostics.map(({ why, suggestion, fix }) => ({
    className: /^"([^"]+)"/.exec(why)?.[1],
    why,
    fix: suggestion,
    edit: fix?.edits[0]?.text ?? null,
  }));
}

// Sun Panel's own config extends animation and keyframes only.
const sunPanelConfig = `module.exports = {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{vue,js,ts,jsx,tsx}'],
  theme: { extend: { animation: { blink: 'blink 1.2s infinite steps(1, start)' } } },
  plugins: [],
}
`;

const generic = "Use a theme token or scale value instead.";

test.each(["catalog:", ">=3.2.7", "^3.2.7 || ^4.0.0"])(
  "does not assume v4 utilities for %s",
  async (tailwindcss) => {
    const result = await findings(
      { "src/Card.vue": '<template><div class="h-[70px] scale-[0.98]" /></template>' },
      { tailwindcss },
    );
    expect(result.map(({ fix, edit }) => [fix, edit])).toEqual([
      [generic, null],
      [generic, null],
    ]);
  },
);

test.each([
  ["^3.2.7", []],
  ["^3.3.0", ["ms-px", "ps-px"]],
  ["^3.4.0", ["ms-px", "ps-px", "size-px", "min-w-px", "min-h-px", "max-w-px"]],
] as const)("gates spacing utilities on Tailwind %s", async (tailwindcss, names) => {
  const result = await findings(
    {
      "src/Card.vue":
        '<template><div class="ms-[1px] ps-[1px] size-[1px] min-w-[1px] min-h-[1px] max-w-[1px]" /></template>',
    },
    { tailwindcss },
  );
  expect(result).toHaveLength(6);
  expect(
    result
      .filter(({ fix }) => fix !== generic)
      .map(({ fix }) => /^Consider "([^"]+)"/.exec(fix ?? "")?.[1]),
  ).toEqual(names);
});

test("does not name v3 scale and fraction defaults when the config overrides them", async () => {
  const result = await findings(
    {
      "tailwind.config.js":
        "module.exports = { theme: { extend: { scale: { 105: '1.2' }, translate: { '1/2': '60%' } } } }",
      "src/Card.vue":
        '<template><div class="scale-[1.05] translate-x-[-50%] top-[50%]" /></template>',
    },
    { tailwindcss: "^3.4.0" },
  );
  expect(result.slice(0, 2).map(({ fix }) => fix)).toEqual([generic, generic]);
  expect(result[2]?.fix).toContain('"top-1/2"');
});

test("does not treat a rounded third or a v4 whole-element scale as equivalent", async () => {
  const result = await findings({
    "src/Card.vue":
      '<template><div class="scale-[1.05] hover:scale-y-75 w-[33.333%]" /></template>',
  });
  expect(result.map(({ fix }) => fix)).toEqual([generic, generic]);
});

test.each([
  ["^3.4.0", ["transition-[none]", "transition-[transform]"]],
  ["^4.0.0", []],
] as const)("only reports named transition lists on %s", async (tailwindcss, expected) => {
  const result = await findings(
    {
      "src/Card.vue":
        '<template><div class="transition-[none] transition-[transform] transition-[margin]" /></template>',
    },
    { tailwindcss },
  );
  expect(result.map(({ className }) => className)).toEqual(expected);
});

test("hslr-s/sun-panel src/views/home/components/AppIcon/index.vue:73", async () => {
  const result = await findings(
    {
      "tailwind.config.js": sunPanelConfig,
      "src/AppIcon.vue":
        '<template>\n  <div class="w-[70px] h-[70px] mx-auto mt-[2px] p-[5px]" />\n</template>\n',
    },
    { tailwindcss: "^3.2.7" },
  );
  expect(result.map(({ className, fix, edit }) => ({ className, fix, edit }))).toEqual([
    {
      className: "w-[70px]",
      fix: 'Replace "w-[70px]" with one of the nearest scale values: "w-16" (64px), "w-20" (80px) (assuming a 16px root font size).',
      edit: null,
    },
    {
      className: "h-[70px]",
      fix: 'Replace "h-[70px]" with one of the nearest scale values: "h-16" (64px), "h-20" (80px) (assuming a 16px root font size).',
      edit: null,
    },
    {
      className: "mt-[2px]",
      fix: 'Consider "mt-0.5" (assuming a 16px root font size); check the generated styles before replacing "mt-[2px]".',
      edit: null,
    },
    {
      className: "p-[5px]",
      fix: 'Replace "p-[5px]" with one of the nearest scale values: "p-1" (4px), "p-1.5" (6px) (assuming a 16px root font size).',
      edit: null,
    },
  ]);
});

test("names no v3 step when the Tailwind config changes the spacing scale", async () => {
  const result = await findings(
    {
      "tailwind.config.js":
        "module.exports = { theme: { extend: { spacing: { 17.5: '70px' } } } }\n",
      "src/AppIcon.vue": '<template>\n  <div class="h-[70px] w-[1px]" />\n</template>\n',
    },
    { tailwindcss: "^3.4.0" },
  );
  expect(result.map(({ className, fix, edit }) => ({ className, fix, edit }))).toEqual([
    { className: "h-[70px]", fix: "Use a theme token or scale value instead.", edit: null },
    { className: "w-[1px]", fix: "Use a theme token or scale value instead.", edit: null },
  ]);
});

test("keeps Tailwind v4 quarter steps, which exist on its scale", async () => {
  const result = await findings({
    "src/styles.css": v4Theme,
    "src/AppIcon.vue": '<template>\n  <div class="h-[70px]" />\n</template>\n',
  });
  expect(result).toEqual([
    {
      className: "h-[70px]",
      why: '"h-[70px]" hardcodes an off-token value. A named utility is a candidate for this value, but it can use different units or set additional properties.',
      fix: 'Consider "h-17.5"; check the generated styles before replacing "h-[70px]".',
      edit: null,
    },
  ]);
});

test("linkcraftstudio/feedlog app/components/ui/alert-dialog/AlertDialogContent.vue:36", async () => {
  const result = await findings({
    "src/styles.css": v4Theme,
    "src/AlertDialogContent.vue": [
      "<template>",
      '  <div class="fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4" />',
      "</template>",
      "",
    ].join("\n"),
  });
  expect(result.map(({ className, fix }) => [className, fix])).toEqual([
    ["top-[50%]", 'Consider "top-1/2"; check the generated styles before replacing "top-[50%]".'],
    [
      "left-[50%]",
      'Consider "left-1/2"; check the generated styles before replacing "left-[50%]".',
    ],
    ["max-w-[calc(100%-2rem)]", "Use a theme token or scale value instead."],
    [
      "translate-x-[-50%]",
      'Consider "-translate-x-1/2"; check the generated styles before replacing "translate-x-[-50%]".',
    ],
    [
      "translate-y-[-50%]",
      'Consider "-translate-y-1/2"; check the generated styles before replacing "translate-y-[-50%]".',
    ],
  ]);
  expect(result.find((item) => item.className === "max-w-[calc(100%-2rem)]")?.why).toBe(
    '"max-w-[calc(100%-2rem)]" hardcodes an off-token value. An arbitrary value bypasses the theme, so this element keeps it when the theme\'s tokens or scale change.',
  );
  expect(result.map(({ why }) => why).join("\n")).not.toContain("renders the same");
});

test("nurRiyad/nuxt-blog app/components/category/card.vue:26", async () => {
  const card = [
    "<template>",
    '  <div class="px-5 py-3 hover:scale-[1.05] active:scale-[0.98] w-[33.33%] w-[40%] h-[-50%]" />',
    "</template>",
    "",
  ].join("\n");
  const v4 = await findings({ "src/styles.css": v4Theme, "src/card.vue": card });
  expect(v4.map(({ className, fix }) => [className, fix])).toEqual([
    ["hover:scale-[1.05]", generic],
    ["active:scale-[0.98]", generic],
    ["w-[33.33%]", "Use a theme token or scale value instead."],
    ["w-[40%]", "Use a theme token or scale value instead."],
    ["h-[-50%]", "Use a theme token or scale value instead."],
  ]);
  // Tailwind v3 has no scale-98.
  const v3 = await findings({ "src/card.vue": card }, { tailwindcss: "^3.4.0" });
  expect(v3.slice(0, 2).map(({ fix }) => fix)).toEqual([
    'Consider "hover:scale-105"; check the generated styles before replacing "hover:scale-[1.05]".',
    "Use a theme token or scale value instead.",
  ]);
});

test("wolfstar-project/wolfstar.rocks app/components/guild/automod/WordPreview.vue:63", async () => {
  const result = await findings({
    "src/styles.css": v4Theme,
    "src/WordPreview.vue":
      '<template>\n  <span class="shrink-0 text-[0.75rem] font-medium" />\n  <span class="text-[0.8125rem]" />\n</template>\n',
  });
  expect(result.map(({ why }) => why)).toEqual([
    '"text-[0.75rem]" hardcodes an off-token value. A named utility is a candidate for this value, but it can use different units or set additional properties.',
    '"text-[0.8125rem]" hardcodes an off-token value. The value differs from the compared scale steps, so adopting one of them can change the appearance.',
  ]);
  expect(result[0]?.fix).toContain('Consider "text-xs"');
  expect(result[0]?.edit).toBeNull();
});

test("vercel-labs/knowledge-agent-template apps/app/app/layouts/default.vue:364", async () => {
  const result = await findings({
    "src/styles.css": v4Theme,
    "src/default.vue": [
      "<template>",
      '  <div class="flex-1 m-2 transition-[margin] duration-300 ease-out" />',
      '  <div class="transition-[opacity] transition-[box-shadow] transition-[all]" />',
      "</template>",
      "",
    ].join("\n"),
  });
  expect(result.map(({ className }) => className)).toEqual([
    "transition-[opacity]",
    "transition-[box-shadow]",
    "transition-[all]",
  ]);
});
