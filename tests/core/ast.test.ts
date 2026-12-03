import { parseSync } from "oxc-parser";
import { expect, test } from "vite-plus/test";
import { walk } from "../../src/core/ast.ts";
import { findDefaultNuxtModuleDefinition } from "../../src/core/internal/nuxt-module-inventory.ts";

test("walk visits template literal children in source order", () => {
  const { program } = parseSync("template.js", "`left ${value} right`");
  const parts: string[] = [];

  walk(program, (node, parent) => {
    if (parent?.type !== "TemplateLiteral") return;
    if (node.type === "TemplateElement") parts.push(node.value.raw);
    if (node.type === "Identifier") parts.push(node.name);
  });

  expect(parts).toEqual(["left ", "value", " right"]);
});

test("finds a Nuxt module definition behind deeply nested TypeScript wrappers", () => {
  const { program, errors } = parseSync(
    "module.ts",
    `import { defineNuxtModule } from '@nuxt/kit';
export default defineNuxtModule({})${"!".repeat(15_000)};`,
  );

  expect(errors).toEqual([]);
  expect(findDefaultNuxtModuleDefinition(program)?.definition.type).toBe("ObjectExpression");
});
