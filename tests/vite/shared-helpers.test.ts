import { parseSync } from "oxc-parser";
import { describe, expect, test } from "vite-plus/test";
import {
  bindsName,
  exportName,
  memberName,
  memberPath,
  propertyName,
  staticString,
} from "../../src/rule-packs/vite/rules/shared.ts";

// The value of `const value = <source>;`, parsed with parentheses kept.
function expression(source: string) {
  const [statement] = parseSync("input.ts", `const value = ${source};`).program.body;
  if (statement?.type !== "VariableDeclaration") throw new Error("expected a declaration");
  return statement.declarations[0]!.init!;
}

function pattern(source: string) {
  const [statement] = parseSync("input.ts", `const ${source} = value;`).program.body;
  if (statement?.type !== "VariableDeclaration") throw new Error("expected a declaration");
  return statement.declarations[0]!.id;
}

describe("staticString", () => {
  test.each([
    ['"a"', "a"],
    ["('a')", "a"],
    ['"a" as const', "a"],
    ['"a" satisfies string', "a"],
    ["<string>'a'", "a"],
    ["(('a' as const))", "a"],
    ["`a`", "a"],
    ["`a${b}`", null],
    ["1", null],
    ["a", null],
    ["a?.b", null],
    ["f()", null],
  ])("%s", (source, expected) => {
    expect(staticString(expression(source))).toBe(expected);
  });

  test("reads no value from a missing node", () => {
    expect(staticString(undefined)).toBe(null);
  });
});

describe("member names", () => {
  test.each([
    ["a.b", "b"],
    ['a["b"]', "b"],
    ["a[`b`]", "b"],
    ['a[("b" as const)]', "b"],
    ["a?.b", null],
    ["a[0]", null],
    ["a[b]", null],
  ])("memberName(%s)", (source, expected) => {
    expect(memberName(expression(source))).toBe(expected);
  });

  test.each([
    ["a.b.c", "a.b.c"],
    ['a["b"].c', "a.b.c"],
    ["(a.b as any).c", "a.b.c"],
    ["a!.b", "a.b"],
    ["import.meta.env", "import.meta.env"],
    ["import.meta.env.MODE", "import.meta.env.MODE"],
    ["a[b].c", null],
    ["f().c", null],
  ])("memberPath(%s)", (source, expected) => {
    expect(memberPath(expression(source))).toBe(expected);
  });
});

describe("property and export names", () => {
  test.each([
    ["({ a: 1 })", "a"],
    ['({ "a": 1 })', "a"],
    ["({ 1: 1 })", "1"],
    ["({ [`a`]: 1 })", null],
  ])("propertyName(%s)", (source, expected) => {
    const object = expression(source);
    const unwrapped = object.type === "ParenthesizedExpression" ? object.expression : object;
    if (unwrapped.type !== "ObjectExpression") throw new Error("expected an object");
    const property = unwrapped.properties[0]!;
    if (property.type !== "Property") throw new Error("expected a property");
    expect(propertyName(property.key)).toBe(expected);
  });

  test.each([
    ["export { a }", "a"],
    ['export { a as "b c" }', "b c"],
    ["export { a as default }", "default"],
  ])("exportName(%s)", (source, expected) => {
    const [statement] = parseSync("input.ts", `const a = 1; ${source};`).program.body.slice(1);
    if (statement?.type !== "ExportNamedDeclaration") throw new Error("expected an export");
    expect(exportName(statement.specifiers[0]!.exported)).toBe(expected);
  });
});

describe("bindsName", () => {
  test.each([
    ["a", true],
    ["{ a }", true],
    ["{ b: a }", true],
    ["{ a: b }", false],
    ["[, a]", true],
    ["{ ...a }", true],
    ["[...a]", true],
    ["{ b = a }", false],
    ["{ a = 1 }", true],
    ["[{ b: [a] }]", true],
  ])("%s", (source, expected) => {
    expect(bindsName(pattern(source), "a")).toBe(expected);
  });

  test("a constructor parameter property", () => {
    const [statement] = parseSync("input.ts", "class C { constructor(private a: string) {} }")
      .program.body;
    if (statement?.type !== "ClassDeclaration") throw new Error("expected a class");
    const constructor = statement.body.body[0]!;
    if (constructor.type !== "MethodDefinition") throw new Error("expected a constructor");
    expect(bindsName(constructor.value.params[0], "a")).toBe(true);
  });
});
