import { parseSync } from "oxc-parser";
import { expect, test } from "vite-plus/test";
import {
  findProperty,
  hasEnvironmentOverrides,
  hasOpaqueKeys,
} from "../../../src/rule-packs/nitro/rules/nitro-config.ts";
import { memberName } from "../../../src/rule-packs/nitro/rules/nitro-handlers.ts";

/** The expression `code` as it appears on the right of an assignment. */
function expression(code: string) {
  const [statement] = parseSync("probe.ts", `value = ${code};`).program.body;
  if (
    statement?.type !== "ExpressionStatement" ||
    statement.expression.type !== "AssignmentExpression"
  )
    throw new Error(`not an assignment: ${code}`);
  return statement.expression.right;
}

function object(code: string) {
  const node = expression(`(${code})`);
  const inner = node.type === "ParenthesizedExpression" ? node.expression : node;
  if (inner.type !== "ObjectExpression") throw new Error(`not an object: ${code}`);
  return inner;
}

test("memberName names static and literal keys only", () => {
  const name = (code: string) => {
    const node = expression(code);
    return memberName(node.type === "ChainExpression" ? node.expression : node);
  };
  expect(name("a.b")).toBe("b");
  expect(name('a["b"]')).toBe("b");
  expect(name("a?.b")).toBe("b");
  expect(name("a[`b`]")).toBeUndefined();
  expect(name("a[b]")).toBeUndefined();
  expect(name("a[0]")).toBeUndefined();
  expect(name('a[("b")]')).toBeUndefined();
  expect(name("a")).toBeUndefined();
});

test("findProperty reads the last non-computed key", () => {
  const options = object('{ a: 1, "b": 2, [`c`]: 3, ["d"]: 4, 5: 6, ...e, b: 7 }');
  const value = (name: string) => {
    const node = findProperty(options, name);
    return node?.type === "Literal" ? node.value : node;
  };
  expect(value("a")).toBe(1);
  expect(value("b")).toBe(7);
  expect(value("c")).toBeUndefined();
  expect(value("d")).toBeUndefined();
  expect(value("5")).toBeUndefined();
  expect(findProperty(expression("[{ a: 1 }]"), "a")).toBeUndefined();
  expect(findProperty(expression("a"), "a")).toBeUndefined();
  expect(findProperty(null, "a")).toBeUndefined();
});

test("hasOpaqueKeys flags spreads, computed and numeric keys", () => {
  expect(hasOpaqueKeys(object('{ a: 1, "b": 2 }'))).toBe(false);
  expect(hasOpaqueKeys(object("{ 1: 2 }"))).toBe(true);
  expect(hasOpaqueKeys(object('{ ["a"]: 1 }'))).toBe(true);
  expect(hasOpaqueKeys(object("{ ...a }"))).toBe(true);
});

test("hasEnvironmentOverrides reads `$` keys, computed or not", () => {
  expect(hasEnvironmentOverrides(object("{ $production: {} }"))).toBe(true);
  expect(hasEnvironmentOverrides(object('{ "$env": {} }'))).toBe(true);
  expect(hasEnvironmentOverrides(object('{ ["$env"]: {} }'))).toBe(true);
  expect(hasEnvironmentOverrides(object("{ [$env]: {} }"))).toBe(true);
  expect(hasEnvironmentOverrides(object("{ [`$env`]: {} }"))).toBe(false);
  expect(hasEnvironmentOverrides(object("{ a: 1 }"))).toBe(false);
});
