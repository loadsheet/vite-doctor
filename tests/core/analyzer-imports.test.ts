import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "pathe";
import { expect, test } from "vite-plus/test";

// #192 removes the ESLint stack from Doctor's runtime. Until the bridged eslint-plugin-vue Rules
// and the design-system pack stop using it, no other code may start loading it again.
const ESLINT_STACK_IMPORT =
  /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\(\s*|\boptionalImport\b[^(]*\(\s*)["'](eslint|eslint-plugin-vue|vue-eslint-parser|@typescript-eslint\/parser)["']/g;
const ALLOWED = /^src\/rule-packs\/(?:vue\/rules\/vue\/shared\.ts|design-system\/rules\/)/;

test("detects side-effect imports of the ESLint stack", () => {
  expect(
    [...`import "eslint"; import 'vue-eslint-parser';`.matchAll(ESLINT_STACK_IMPORT)].map(
      (match) => match[1],
    ),
  ).toEqual(["eslint", "vue-eslint-parser"]);
});

test("only the eslint-plugin-vue bridge and the design-system pack load the ESLint stack", () => {
  const root = join(import.meta.dirname, "../..");
  const importers = new Set<string>();
  for (const entry of readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?tsx?$/.test(entry.name)) continue;
    const file = relative(root, join(entry.parentPath, entry.name));
    if (ESLINT_STACK_IMPORT.test(readFileSync(join(root, file), "utf8"))) importers.add(file);
    ESLINT_STACK_IMPORT.lastIndex = 0;
  }
  expect([...importers].filter((file) => !ALLOWED.test(file))).toEqual([]);
  expect(importers).toContain("src/rule-packs/vue/rules/vue/shared.ts");
});
