import { parseSync } from "oxc-parser";
import { describe, expect, test } from "vite-plus/test";
import { bindsName, memberPath } from "../../src/rule-packs/vite/rules/shared.ts";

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

describe("member names", () => {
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
