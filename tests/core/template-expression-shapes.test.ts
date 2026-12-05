import { expect, test } from "vite-plus/test";
import { parseSfcFile } from "../../src/core/internal/sfc.ts";
import {
  parseTemplateExpression,
  parseTemplateParameter,
  templateDirectiveBindings,
  templateExpressionReferences,
  walkTemplate,
} from "../../src/core/internal/template.ts";
import type { TemplateDirectiveNode, TemplateElementNode } from "../../src/core/primitives.ts";

async function parse(template: string) {
  const source = `<template>${template}</template>`;
  const sfc = await parseSfcFile("/app.vue", source);
  const directives: TemplateDirectiveNode[] = [];
  const elements: TemplateElementNode[] = [];
  walkTemplate(sfc.getTemplateAst()!, (node) => {
    if (node.type === 7) directives.push(node);
    if (node.type === 1) elements.push(node);
  });
  return { source, directives, elements, root: sfc.getTemplateAst() };
}

test.each([
  [
    `<li v-for="({ a, b: [c, , d = 1], ...rest }, [e, ...f], g) in rows" />`,
    "for",
    ["a", "c", "d", "rest", "e", "f", "g"],
  ],
  [
    `<Comp v-slot="{ row: { id }, list: [first = 0, ...others], ...tail }" />`,
    "slot",
    ["id", "first", "others", "tail"],
  ],
  [`<Comp v-slot:[name]="props" />`, "slot", ["props"]],
  [`<Comp #default="{ item = fallback }" />`, "slot", ["item"]],
])("binds the names of destructured aliases in %s", async (template, name, names) => {
  const { directives } = await parse(template);
  expect(
    templateDirectiveBindings(directives.find((directive) => directive.name === name)!),
  ).toEqual(names);
});

test.each([
  ["(a: Foo) => a + b", ["b"]],
  ["x as Foo", ["x"]],
  ["x! + y satisfies Bar", ["x", "y"]],
  ["<Foo>x", ["x"]],
  ["fn<number>(arg)", ["fn", "arg"]],
  ["(function named(p) { return named + p + free })", ["free"]],
  [
    "class Local extends Base { [key] = Local; method() { return other } }",
    ["Base", "key", "other"],
  ],
  [
    "(() => { try { risky() } catch ({ message }) { return message + extra } })()",
    ["risky", "extra"],
  ],
  ["(() => { outer: for (const item of list) { break outer } return item })()", ["list", "item"]],
  ["items.map(({ id, tags: [tag = dflt] }) => id + tag + suffix)", ["items", "dflt", "suffix"]],
  ["{ a, [computed]: b, c: d.e }", ["a", "computed", "b", "d"]],
  ["new.target ?? import.meta.url", []],
])("collects the free references of %s", async (code, names) => {
  const { directives } = await parse(`<div :value="${code.replaceAll('"', "&quot;")}" />`);
  const references = templateExpressionReferences(parseTemplateExpression(directives[0]!.exp!)!);
  expect(references.map(({ id }) => id.name)).toEqual(names);
});

test("records how an expression uses each reference", async () => {
  const { directives } = await parse(
    `<div :value="(a += 1, b = c, i++, [d, e] = pair, ({ p: q = dflt, ...r } = obj), f.g = h)" />`,
  );
  const references = templateExpressionReferences(parseTemplateExpression(directives[0]!.exp!)!);
  expect(references.map(({ id, mode }) => `${id.name}:${mode}`)).toEqual([
    "a:rw",
    "b:w",
    "c:r",
    "i:rw",
    "d:w",
    "e:w",
    "pair:r",
    "q:w",
    "dflt:r",
    "r:w",
    "obj:r",
    "f:r",
    "h:r",
  ]);
});

test("parses one parameter pattern for a slot or loop alias", async () => {
  const { directives } = await parse(
    `<Comp v-slot="{ row }" /><Comp v-slot="a, b" /><Comp v-slot="" />`,
  );
  expect(parseTemplateParameter(directives[0]!.exp!)).toMatchObject({ type: "ObjectPattern" });
  expect(parseTemplateParameter(directives[1]!.exp!)).toBeNull();
});
