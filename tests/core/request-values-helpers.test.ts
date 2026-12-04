import { expect, test } from "vite-plus/test";
import { isNode, setParent, walk, type Node, type NodeOf } from "../../src/core/ast.ts";
import {
  calleePath,
  logicalRightIsSkipped,
  moduleNames,
  requestImportName,
  resolveLexicalBinding,
  resolvesToModuleBinding,
  staticMemberName,
  staticRequestString,
} from "../../src/core/internal/request-values.ts";
import { parseScript } from "../../src/core/internal/script.ts";

function parse(source: string): Node {
  const program = parseScript("fixture.ts", source);
  if (!isNode(program)) throw new Error("fixture did not parse");
  walk(program, (node, parent) => {
    if (parent) setParent(node, parent);
  });
  return program;
}

/** The nodes of `type` in `source`, in source order. */
function nodesOf(source: string, type: Node["type"]): Node[] {
  const found: Node[] = [];
  walk(parse(source), (node) => {
    if (node.type === type) found.push(node);
  });
  return found;
}

/** The expression of the last statement, as `(source)` would be parsed. */
function lastExpression(source: string): Node {
  const program = parse(source);
  if (program.type !== "Program") throw new Error("not a program");
  const statement = program.body.at(-1);
  if (statement?.type !== "ExpressionStatement") throw new Error("not an expression statement");
  return statement.expression;
}

test("staticMemberName reads dot, string, template and wrapped computed names", () => {
  const names = [
    "a.b",
    'a["b"]',
    "a[`b`]",
    'a[("b")]',
    'a["b" as const]',
    'a["b" satisfies string]',
    'a["b"!]',
    "a[<string>'b']",
  ].map((source) => staticMemberName(lastExpression(source)));
  expect(names).toEqual(["b", "b", "b", "b", "b", "b", "b", "b"]);
});

test("staticMemberName gives nothing for dynamic keys and other nodes", () => {
  const dynamic = [
    "a[b]",
    "a[1]",
    "a[`b${c}`]",
    "a[b + 'c']",
    "a[null]",
    "a.b()",
    "a",
    "(a.b)",
  ].map((source) => staticMemberName(lastExpression(source)));
  expect(dynamic).toEqual(Array(dynamic.length).fill(undefined));
  expect(staticMemberName(undefined)).toBeUndefined();
  expect(staticMemberName(null)).toBeUndefined();
});

test("staticMemberName on optional chains names the inner member only", () => {
  const chain = lastExpression("a?.b");
  expect(chain.type).toBe("ChainExpression");
  expect(staticMemberName(chain)).toBeUndefined();
  expect(staticMemberName(nodesOf("a?.b", "MemberExpression")[0])).toBe("b");
  expect(staticMemberName(nodesOf("a?.['b']", "MemberExpression")[0])).toBe("b");
});

test("staticMemberName names a private member without its hash", () => {
  const [member] = nodesOf("class C { #b = 1; m() { return this.#b } }", "MemberExpression");
  expect(staticMemberName(member)).toBe("b");
});

test("staticRequestString reads string and plain template literals, through wrappers", () => {
  const values = [
    "'a'",
    "`a`",
    "('a')",
    "('a' as const)",
    "('a' satisfies string)",
    "('a'!)",
    "(<string>'a')",
    "`` ",
  ].map((source) => staticRequestString(lastExpression(source)));
  expect(values).toEqual(["a", "a", "a", "a", "a", "a", "a", ""]);
});

test("staticRequestString gives nothing for other values", () => {
  const values = ["1", "a", "`a${b}`", "null", "true", "a.b", "`a${1}`", "/a/", "1n"].map(
    (source) => staticRequestString(lastExpression(source)),
  );
  expect(values).toEqual(Array(values.length).fill(undefined));
  expect(staticRequestString(undefined)).toBeUndefined();
  expect(staticRequestString(null)).toBeUndefined();
});

test("calleePath spells identifiers, this, member chains and call receivers", () => {
  const names = [
    "a",
    "a.b",
    "this.a",
    "this.a.b",
    "a.b.c",
    "f().b",
    "a.b().c",
    "(a).b",
    "(a as any).b",
    "(a!).b",
    "(a satisfies X).b",
    "new Foo().bar",
    "(a.b).c",
    "(f()).b",
    "f(...args).b",
  ].map((source) => calleePath(lastExpression(source)));
  expect(names).toEqual([
    "a",
    "a.b",
    "this.a",
    "this.a.b",
    "a.b.c",
    "f().b",
    "a.b().c",
    "a.b",
    "a.b",
    "a.b",
    "a.b",
    ".bar",
    "a.b.c",
    ".b",
    "f().b",
  ]);
});

test("calleePath gives null for computed, optional and unnamed callees", () => {
  const names = ["a['b']", "a[b]", "a?.b", "a()", "1", "'a'", "a.b[c]"].map((source) =>
    calleePath(lastExpression(source)),
  );
  expect(names).toEqual(Array(names.length).fill(null));
  expect(calleePath(undefined)).toBeNull();
  expect(calleePath(null)).toBeNull();
});

test("calleePath names a private member and a call receiver of an optional call", () => {
  const [member] = nodesOf("class C { #b = 1; m() { return this.#b } }", "MemberExpression");
  expect(calleePath(member)).toBe("this.b");
  const [inner] = nodesOf("a?.b().c", "MemberExpression");
  expect(calleePath(inner)).toBe("a.b().c");
});

function logicalOf(source: string): NodeOf<"LogicalExpression"> {
  const logical = nodesOf(source, "LogicalExpression")[0];
  if (logical?.type !== "LogicalExpression") throw new Error("no logical expression");
  return logical;
}

test("logicalRightIsSkipped follows literal, template, wrapped and const-bound left sides", () => {
  const skipped = [
    "0 && x",
    "1 || x",
    "null ?? x",
    "'a' ?? x",
    "(1) || x",
    "(1 as const) || x",
    "(0 satisfies number) && x",
    "`a` || x",
    "`` && x",
    "const k = 1; k || x",
    "const k = 0; k && x",
    "const k = null; const j = k; (j ?? 1) || x",
  ].map((source) => logicalRightIsSkipped(logicalOf(source)));
  expect(skipped).toEqual([
    true,
    true,
    false,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
  ]);
});

test("logicalRightIsSkipped keeps the right side of unknown or running left sides", () => {
  const skipped = [
    "a && x",
    "1 && x",
    "0 || x",
    "null || x",
    "a ?? x",
    "/a/ || x",
    "let k = 1; k || x",
    "var k = 1; k || x",
    "`a${b}` || x",
    "f() || x",
    "a.b || x",
  ].map((source) => logicalRightIsSkipped(logicalOf(source)));
  expect(skipped).toEqual(Array(skipped.length).fill(false));
});

test("logicalRightIsSkipped reads a binding declared after the expression as unknown", () => {
  expect(logicalRightIsSkipped(logicalOf("k || x; const k = 1"))).toBe(false);
  expect(logicalRightIsSkipped(logicalOf("function f() { return k || x } const k = 1"))).toBe(
    false,
  );
});

test("logicalRightIsSkipped uses the given programBinding", () => {
  const logical = logicalOf("k || x");
  let seen: string | undefined;
  expect(
    logicalRightIsSkipped(logical, (_program, name) => {
      seen = name;
      return null;
    }),
  ).toBe(false);
  expect(seen).toBe("k");
});

function calleeOf(source: string): Node {
  const calls = nodesOf(source, "CallExpression");
  const call = calls.at(-1);
  if (call?.type !== "CallExpression") throw new Error("no call");
  return call.callee;
}

const accepts = (source: string) => source === "#imports" || source === "h3";

test("requestImportName names named, renamed and string-named imports", () => {
  expect(requestImportName(calleeOf("import { a } from 'h3'; a()"), accepts)).toBe("a");
  expect(requestImportName(calleeOf("import { a as b } from 'h3'; b()"), accepts)).toBe("a");
  expect(requestImportName(calleeOf("import { 'a-b' as c } from 'h3'; c()"), accepts)).toBe("a-b");
  // A wrapped identifier callee is not unwrapped; only a namespace object is.
  expect(requestImportName(calleeOf("import { a } from 'h3'; (a)()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import { a } from 'h3'; (a as any)()"), accepts)).toBeNull();
});

test("requestImportName names namespace members, through wrappers and computed keys", () => {
  const prefix = "import * as h from 'h3'; ";
  expect(requestImportName(calleeOf(`${prefix}h.a()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}h['a']()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}h[\`a\`]()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}(h).a()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}(h as any).a()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}h?.a()`), accepts)).toBe("a");
  expect(requestImportName(calleeOf(`${prefix}h[a]()`), accepts)).toBeNull();
  expect(requestImportName(calleeOf(`${prefix}h.a.b()`), accepts)).toBeNull();
});

test("requestImportName rejects type imports, other sources and the wrong specifier kind", () => {
  expect(requestImportName(calleeOf("import type { a } from 'h3'; a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import { type a } from 'h3'; a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import { a } from 'other'; a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import a from 'h3'; a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import * as h from 'h3'; h()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("import { a } from 'h3'; a.b()"), accepts)).toBeNull();
});

test("requestImportName tells an unbound identifier from a local one", () => {
  expect(requestImportName(calleeOf("a()"), accepts)).toBeUndefined();
  expect(requestImportName(calleeOf("function a() {} a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("const a = 1; a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("export const { a } = b; a()"), accepts)).toBeNull();
  expect(
    requestImportName(calleeOf("import { a } from 'h3'; function f(a) { a() }"), accepts),
  ).toBeNull();
  expect(requestImportName(calleeOf("h.a()"), accepts)).toBeNull();
  expect(requestImportName(calleeOf("(() => 1)()"), accepts)).toBeNull();
  expect(requestImportName(undefined, accepts)).toBeNull();
  expect(requestImportName(null, accepts)).toBeNull();
});

test("moduleNames lists imports and top-level declarations of the program", () => {
  const source = [
    "import a, { b as c } from 'x'",
    "import * as d from 'y'",
    "function e() {}",
    "export function f() {}",
    "const { g, h: [i], ...j } = k",
    "export const l = 1",
    "let m = 2",
    "class N {}",
    "function z() { const inner = 1 }",
    "target",
  ].join("\n");
  const [target] = nodesOf(source, "Identifier").filter(
    (node) => node.type === "Identifier" && node.name === "target",
  );
  if (!target) throw new Error("no target");
  expect([...moduleNames(target)].sort()).toEqual([
    "a",
    "c",
    "d",
    "e",
    "f",
    "g",
    "i",
    "j",
    "l",
    "m",
    "z",
  ]);
  expect(moduleNames(target)).toBe(moduleNames(target));
});

test("resolvesToModuleBinding stops at the nearest declaration", () => {
  const source = [
    "const a = 1",
    "function f(b) { a; b }",
    "function g() { const a = 2; a }",
    "function h() { { let a = 3 } a }",
    "try {} catch (a) { a }",
    "for (const a of []) a",
    "(function a() { a })",
    "switch (a) { case 1: a }",
  ].join("\n");
  const references = nodesOf(source, "Identifier").filter(
    (node) => node.type === "Identifier" && node.name === "a",
  );
  const results = references.map(
    (node) => node.type === "Identifier" && resolvesToModuleBinding(node, "a"),
  );
  const found = references.map((node) => (node.type === "Identifier" ? node.start : -1));
  expect(found.length).toBe(results.length);
  expect(
    Object.fromEntries(
      references.map((node, index) => [
        source.slice(0, node.start).split("\n").length,
        results[index],
      ]),
    ),
  ).toEqual({ 1: true, 2: true, 3: false, 4: true, 5: false, 6: false, 7: false, 8: true });
});

test("resolveLexicalBinding finds the nearest declaration or program binding", () => {
  const source = [
    "const a = 1",
    "function f(b) { return [a, b] }",
    "function g() { var c = 1; return c }",
    "function h() { return unknown }",
    "(function i() { return i })",
  ].join("\n");
  const byName = (name: string, nth = 0) => {
    const reference = nodesOf(source, "Identifier").filter(
      (node) => node.type === "Identifier" && node.name === name,
    )[nth];
    if (reference?.type !== "Identifier") throw new Error(`no ${name}`);
    return resolveLexicalBinding(reference);
  };
  expect(byName("a", 1)?.type).toBe("VariableDeclarator");
  expect(byName("b", 1)?.type).toBe("Identifier");
  expect(byName("c", 1)?.type).toBe("VariableDeclarator");
  expect(byName("unknown")).toBeNull();
  expect(byName("i", 1)?.type).toBe("FunctionExpression");
});

test("resolveLexicalBinding resolves a probe that carries only a name and a parent", () => {
  const assignment = nodesOf("function f(key) { key = 1 }", "AssignmentExpression")[0];
  if (!assignment) throw new Error("no assignment");
  const probe = { name: "key", __doctorParent: assignment };
  // @ts-expect-error the probe is not a parsed node, as the Nuxt module-scope rule builds it
  expect(resolveLexicalBinding(probe)?.type).toBe("Identifier");
});
