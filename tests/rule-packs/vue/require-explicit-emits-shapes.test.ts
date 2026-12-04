import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { requireExplicitEmits } from "../../../src/rule-packs/vue/rules/vue/require-explicit-emits/index.ts";

const RULE_ID = "vue/attrs/require-explicit-emits";

const project = createProjectFixture({ framework: "vue" });
afterAll(() => project.dispose());

async function reportCount(source: string) {
  const result = await project.run({ rule: requireExplicitEmits, files: { "Comp.vue": source } });
  return result.diagnostics.filter((diagnostic) => diagnostic.ruleId === RULE_ID).length;
}

const withHandler = (handler: string, script = "") =>
  `${script}<template>\n  <button @click="${handler}">x</button>\n</template>`;

test.each([
  ["a parenthesised name", "$emit(('click'))", 1],
  ["an `as const` name", "$emit('click' as const)", 1],
  ["a `satisfies` name", "$emit('click' satisfies string)", 1],
  ["a non-null name", "$emit('click'!)", 1],
  ["an angle-bracket assertion, which Doctor does not unwrap", "$emit(<any>'click')", 0],
  ["a template literal name", "$emit(`click`)", 1],
  ["a template literal with an expression", "$emit(`cl${'ick'}`)", 0],
  ["an optional call", "$emit?.('click')", 1],
  ["a call without arguments", "$emit()", 0],
  ["a spread argument", "$emit(...args)", 0],
])("reads the event name of %s", async (_, handler, count) => {
  expect(await reportCount(withHandler(handler))).toBe(count);
});

test.each([
  ["an `as const` array", "defineEmits(['other'] as const)", 1],
  ["a parenthesised array", "defineEmits((['other']))", 1],
  [
    "an angle-bracket assertion, which Doctor does not unwrap",
    "defineEmits(<string[]>['other'])",
    0,
  ],
  ["a template literal element", "defineEmits([`other`])", 1],
  ["a spread element", "defineEmits([...names])", 0],
  ["a computed object key", "defineEmits({ ['other']: null })", 0],
])("reads defineEmits with %s", async (_, call, count) => {
  const script = `<script setup lang="ts">\n${call}\n</script>\n`;
  expect(await reportCount(withHandler("$emit('click')", script))).toBe(count);
});

test.each([
  ["an object pattern", "const { $emit } = useThing()", 0],
  ["a nested pattern with a default", "const { a: { $emit = f } } = useThing()", 0],
  ["an array pattern", "const [$emit] = useThing()", 0],
  ["an object rest element", "const { ...$emit } = useThing()", 0],
  ["an array rest element", "const [...$emit] = useThing()", 0],
  ["a function declaration", "function $emit() {}", 0],
  ["an import", "import { $emit } from './emit'", 0],
  ["a renamed key, which binds another name", "const { $emit: other } = useThing()", 1],
])("treats a script setup $emit binding from %s as shadowing", async (_, binding, count) => {
  const script = `<script setup lang="ts">\n${binding}\n</script>\n`;
  expect(await reportCount(withHandler("$emit('click')", script))).toBe(count);
});
