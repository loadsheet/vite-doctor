import { parse } from "@vue/compiler-sfc";
import { expect, test } from "vite-plus/test";
import {
  createVueScriptForParsing,
  parseVueScripts,
  parseVueScriptsResult,
} from "../../src/core/internal/sfc.ts";

/** The text with every character but line breaks replaced by a space. */
function blank(text: string) {
  return text.replace(/[^\r\n]/g, " ");
}

test.each([
  [`<script>1</script>`, "js"],
  [`<script lang="TS">1</script>`, "ts"],
  [`<script lang="ts">1</script><script setup lang="jsx">1</script>`, "jsx"],
  [`<script lang="tsx">1</script><script setup lang="jsx">1</script>`, "tsx"],
])("picks the script language from every block: %s", (source, lang) => {
  const { descriptor } = parse(source, { filename: "app.vue" });
  expect(createVueScriptForParsing(descriptor, source).lang).toBe(lang);
});

test.each([undefined, null, {}, { script: null, scriptSetup: null }])(
  "has no script to parse without script blocks: %j",
  (descriptor) => {
    const source = "<template><div /></template>\n";
    expect(createVueScriptForParsing(descriptor, source)).toEqual({
      text: blank(source),
      lang: "js",
    });
    expect(parseVueScripts("app.vue", descriptor, source)).toBeNull();
    expect(parseVueScriptsResult("app.vue", descriptor, source)).toEqual({
      ast: null,
      errors: [],
      incomplete: false,
    });
  },
);

test("keeps line breaks and blanks everything outside script blocks", () => {
  const source = `<template>\r\n<p />\n</template>\n<script>let a</script>`;
  const { descriptor } = parse(source, { filename: "app.vue" });
  const { text } = createVueScriptForParsing(descriptor, source);
  const start = source.indexOf("let a");
  expect(text).toBe(blank(source.slice(0, start)) + "let a" + blank(source.slice(start + 5)));
});

test("reports parse errors and incomplete scripts", () => {
  const source = `<script setup lang="ts">const = </script>`;
  const { descriptor } = parse(source, { filename: "app.vue" });
  const result = parseVueScriptsResult("app.vue", descriptor, source);
  expect(result.errors.length).toBeGreaterThan(0);
  expect(result.ast).not.toBeNull();
});
