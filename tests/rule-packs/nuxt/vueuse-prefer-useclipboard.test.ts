import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { expect, test } from "vite-plus/test";
import { runViteDoctor } from "../../../src/doctor.ts";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { vueUseRulePack } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

const extensions = [{ name: "fixture/vueuse", rulePacks: [vueUseRulePack] }];

function component(script: string) {
  return `<script setup lang="ts">\n${script}\n</script>\n<template><button /></template>\n`;
}

async function clipboard(files: Record<string, string>, dependencies: Record<string, string>) {
  const result = await runProjectFixture({ framework: "nuxt", files, dependencies, extensions });
  return result.diagnostics
    .filter((diagnostic) => diagnostic.code === "NUXT0070")
    .map((diagnostic) => `${diagnostic.file.split("/").pop()}:${diagnostic.range?.line}`);
}

// The feedlog and directus/docs shape: a direct write with a hand-made copied flag and timer.
const copyButton = component(`const copied = ref(false)
async function copy(text: string) {
  await navigator.clipboard.writeText(text)
  copied.value = true
  setTimeout(() => (copied.value = false), 2000)
}
const share = () => window.navigator.clipboard.writeText(location.href)
const copyImage = (item: ClipboardItem) => navigator.clipboard.write([item])
const paste = () => navigator.clipboard.readText()`);

test.each([
  ["@vueuse/core", { "@vueuse/core": "^14.0.0" }],
  ["@vueuse/nuxt", { "@vueuse/nuxt": "^14.0.0" }],
])("the Recommended Preset reports clipboard writes in a project with %s", async (_name, deps) => {
  expect(await clipboard({ "app/components/CopyButton.vue": copyButton }, deps)).toEqual([
    "CopyButton.vue:4",
    "CopyButton.vue:8",
    "CopyButton.vue:9",
  ]);
});

test("names the VueUse composable that replaces each write", async () => {
  const result = await runProjectFixture({
    framework: "nuxt",
    files: { "app/components/CopyButton.vue": copyButton },
    dependencies: { "@vueuse/nuxt": "^14.0.0" },
    extensions,
  });
  const [text, , items] = result.diagnostics.filter((diagnostic) => diagnostic.code === "NUXT0070");
  expect(text!.suggestion).toContain("useClipboard()");
  expect(text!.why).toContain("copiedDuring");
  expect(items!.suggestion).toContain("useClipboardItems()");
});

test("leaves projects without VueUse alone", async () => {
  expect(await clipboard({ "app/components/CopyButton.vue": copyButton }, {})).toEqual([]);
});

test("recommends only the text API when the VueUse version predates useClipboardItems", async () => {
  expect(
    await clipboard({ "app/components/CopyButton.vue": copyButton }, { "@vueuse/core": "^10.5.0" }),
  ).toEqual(["CopyButton.vue:4", "CopyButton.vue:8"]);
});

test("leaves files that already use useClipboard and keep a direct call as a fallback", async () => {
  expect(
    await clipboard(
      {
        "app/components/content/CopyDocButton.vue":
          component(`const { copy, isSupported } = useClipboard()
async function copyDoc(text: string) {
  if (isSupported.value) return copy(text)
  await navigator.clipboard.writeText(text)
}`),
        "server/api/share.post.ts":
          "export default defineEventHandler(() => navigator.clipboard.writeText('x'))",
      },
      { "@vueuse/nuxt": "^14.0.0" },
    ),
  ).toEqual([]);
});

test("checks a Nuxt app that lives in a docs/ or packages/ workspace package", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-vueuse-workspace-"));
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "tool", private: true, type: "module" }),
    "pnpm-workspace.yaml": 'packages:\n  - "docs"\n  - "packages/*"\n',
    "docs/package.json": JSON.stringify({
      name: "docs",
      dependencies: { nuxt: "^4.0.0", "@vueuse/core": "^14.0.0" },
    }),
    "docs/nuxt.config.ts": "export default defineNuxtConfig({})\n",
    "docs/app/components/CopyButton.vue": copyButton,
    "packages/site/package.json": JSON.stringify({
      name: "site",
      dependencies: { nuxt: "^4.0.0", "@vueuse/nuxt": "^14.0.0" },
    }),
    "packages/site/nuxt.config.ts": "export default defineNuxtConfig({})\n",
    "packages/site/app/components/CopyButton.vue": copyButton,
    "packages/site/docs/CopyButton.vue": copyButton,
  };
  for (const app of ["docs", "packages/site"])
    for (const [name, version] of [
      ["nuxt", "4.2.0"],
      ["@vueuse/core", "14.0.0"],
      ["@vueuse/nuxt", "14.0.0"],
    ])
      files[`${app}/node_modules/${name}/package.json`] = JSON.stringify({ name, version });
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    const result = await runViteDoctor({ root, cache: false });
    const reported = result.diagnostics
      .filter((diagnostic) => diagnostic.code === "NUXT0070")
      .map((diagnostic) => diagnostic.file.slice(root.length + 1));
    expect([...new Set(reported)]).toEqual([
      "docs/app/components/CopyButton.vue",
      "packages/site/app/components/CopyButton.vue",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
