import { expect, test } from "vite-plus/test";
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
