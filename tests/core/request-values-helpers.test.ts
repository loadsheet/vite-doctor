import { expect, test } from "vite-plus/test";
import { isNode, setParent, walk, type Node, type NodeOf } from "../../src/core/ast.ts";
import {
  calleePath,
  logicalRightIsSkipped,
  requestImportName,
  resolvesToModuleBinding,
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

function calleeOf(source: string): Node {
  const calls = nodesOf(source, "CallExpression");
  const call = calls.at(-1);
  if (call?.type !== "CallExpression") throw new Error("no call");
  return call.callee;
}

const accepts = (source: string) => source === "#imports" || source === "h3";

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
