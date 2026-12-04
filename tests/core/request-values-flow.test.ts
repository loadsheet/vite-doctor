import { expect, test } from "vite-plus/test";
import { isNode, setParent, walk, type Node } from "../../src/core/ast.ts";
import {
  holdsRequestValue,
  resolveLexicalBinding,
  type RequestValueSources,
} from "../../src/core/internal/request-values.ts";
import { parseScript } from "../../src/core/internal/script.ts";
import { findStatementBinding } from "../../src/core/internal/script-index.ts";

// Characterization of the flow on the shapes the rule packs feed it: wrapped nodes, spreads,
// zero-argument calls, optional chains, computed keys, object member writes and promise chains.

const isUseRoute = (node: Node) =>
  node.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === "useRoute";

const plain: RequestValueSources = {
  isSource: isUseRoute,
  programBinding: findStatementBinding,
  maxDepth: 3,
};
const projecting: RequestValueSources = { ...plain, maxDepth: 8, projectObjectMembers: true };
const asynchronous: RequestValueSources = {
  ...projecting,
  asyncCallBinding: (callee) => resolveLexicalBinding(callee),
};

/** Whether the initializer of `const rendered` holds a request value. */
function traced(source: string, sources: RequestValueSources): boolean | undefined {
  const program = parseScript("fixture.ts", source);
  if (!isNode(program)) throw new Error("fixture did not parse");
  walk(program, (node, parent) => {
    if (parent) setParent(node, parent);
  });
  let result: boolean | undefined;
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === "rendered"
    )
      result = holdsRequestValue(node.init, sources);
  });
  return result;
}

const route = "const r = useRoute()\n";

const plainCases: [string, string, boolean][] = [
  ["a source call", "const rendered = useRoute()", true],
  ["a local initialized from a source", `${route}const rendered = r`, true],
  ["a member of a source local", `${route}const rendered = r.params.id`, true],
  ["a computed member", `${route}const rendered = x[r.id]`, true],
  ["an as-cast source", `${route}const rendered = (r as any).id`, true],
  ["a satisfies source", `${route}const rendered = r satisfies object`, true],
  ["a non-null source", `${route}const rendered = r!.id`, true],
  ["an optional chain", `${route}const rendered = r?.query?.x`, true],
  ["a template literal", `${route}const rendered = \`/\${r.path}\``, true],
  ["a spread array", `${route}const rendered = [...r.list]`, true],
  ["a spread argument", `${route}const rendered = f(...r.list)`, true],
  ["a conditional branch", `${route}const rendered = c ? r : 1`, true],
  ["a zero-argument call", "const rendered = f()", false],
  ["an unrelated value", "const rendered = 1 + x", false],
  ["a missing initializer", "let rendered", false],
  ["a local that does not reach a source", "const r = 1\nconst rendered = r", false],
  ["a property key named like the local", `${route}const rendered = { r: 1 }`, false],
  ["a shorthand property", `${route}const rendered = { r }`, true],
  ["a non-computed member name", `${route}const rendered = x.r`, false],
  ["a skipped right side", `${route}const rendered = 0 && r`, false],
  ["a running right side", `${route}const rendered = 1 && r`, true],
  ["a nullish right side after unknown", `${route}const rendered = a ?? r`, true],
  ["a nullish right side after null", `${route}const rendered = 'x' ?? r`, false],
  ["a function that is not called", `${route}const rendered = () => r.path`, false],
  ["an invoked function", `${route}const rendered = (() => r.path)()`, true],
  ["an invoked wrapped function", `${route}const rendered = ((() => r.path) as any)()`, true],
  ["a callback argument", `${route}const rendered = list.map((x) => r.path)`, false],
  ["a dynamic import", `${route}const rendered = import(r.path)`, false],
  ["an import continuation", `${route}const rendered = import('x').then(() => r)`, true],
  ["an import continuation callee", `${route}const rendered = import('x').then(f)`, false],
  [
    "a parameter without a resolver",
    `${route}function f(r) { return r }\nconst rendered = f`,
    false,
  ],
  [
    "a binding past the depth limit",
    "const a = useRoute()\nconst b = a\nconst c = b\nconst d = c\nconst e = d\nconst rendered = e",
    false,
  ],
  ["a catch parameter shadow", `${route}try {} catch (r) { var x = r }\nconst rendered = x`, false],
  ["a nearer parameter shadow", `${route}const rendered = ((r) => r)(1)`, false],
  ["a class expression name", `${route}const rendered = (class r { m() { return r } })`, false],
];

for (const [name, source, expected] of plainCases)
  test(`holdsRequestValue plain: ${name}`, () => {
    expect(traced(source, plain)).toBe(expected);
  });

/** `true`, `false`, or `false+uncertain` when the flow could not prove a write either way. */
type Outcome = "true" | "false" | "false+uncertain" | "true+uncertain";

function tracedOutcome(source: string): Outcome {
  let uncertain = false;
  const result = traced(source, { ...projecting, onUncertainProjection: () => (uncertain = true) });
  return `${result}${uncertain ? "+uncertain" : ""}` as Outcome;
}

const memberCases: [string, string, Outcome][] = [
  ["an untouched other member", `${route}const o = { a: r, b: 1 }\nconst rendered = o.b`, "false"],
  [
    "the member holding the source",
    `${route}const o = { a: r, b: 1 }\nconst rendered = o.a`,
    "true",
  ],
  ["a string-keyed member", `${route}const o = { 'a': r }\nconst rendered = o['a']`, "true"],
  ["a template-keyed member", `${route}const o = { a: r }\nconst rendered = o[\`a\`]`, "true"],
  ["a wrapped object", `${route}const o = { a: r }\nconst rendered = (o as any).a`, "true"],
  ["a later duplicate key", `${route}const o = { a: r, a: 1 }\nconst rendered = o.a`, "false"],
  ["a spread before the key", `${route}const o = { ...r, b: 1 }\nconst rendered = o.b`, "false"],
  ["a spread after the key", `${route}const o = { b: 1, ...r }\nconst rendered = o.b`, "true"],
  ["a computed key", `${route}const o = { [k]: r, b: 1 }\nconst rendered = o.b`, "false"],
  ["a getter", `${route}const o = { get b() { return r }, c: 1 }\nconst rendered = o.b`, "false"],
  ["a nested member", `${route}const o = { a: { b: r, c: 1 } }\nconst rendered = o.a.c`, "false"],
  [
    "a nested projected member",
    `${route}const o = { a: { b: r, c: 1 } }\nconst rendered = o.a.b`,
    "true",
  ],
  [
    "a member of a bound inner object",
    `${route}const i = { b: r }\nconst o = { a: i }\nconst rendered = o.a.b`,
    "true",
  ],
  ["a write of the member", `${route}const o = { b: 1 }\no.b = r\nconst rendered = o.b`, "true"],
  [
    "a write of another member",
    `${route}const o = { b: 1 }\no.c = r\nconst rendered = o.b`,
    "false",
  ],
  [
    "a write of a computed member",
    `${route}const o = { b: 1 }\no[k] = r\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write through a wrapper",
    `${route}const o = { b: 1 }\n;(o as any).b = r\nconst rendered = o.b`,
    "true",
  ],
  [
    "a write through an alias",
    `${route}const o = { b: 1 }\nconst p = o\np.b = r\nconst rendered = o.b`,
    "true",
  ],
  [
    "a definite write that overwrites a possible one",
    `${route}const o = { b: 1 }\nif (c) o.b = r\no.b = 2\nconst rendered = o.b`,
    "false",
  ],
  [
    "a conditional write",
    `${route}const o = { b: 1 }\nif (c) o.b = r\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write skipped by a static branch",
    `${route}const o = { b: 1 }\nif (false) o.b = r\nconst rendered = o.b`,
    "false",
  ],
  [
    "a write of the member in a destructuring target",
    `${route}const o = { b: 1 }\n;[o.b] = [r]\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "an object destructuring write",
    `${route}const o = { b: 1 }\n;({ x: o.b } = { x: r })\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a rest destructuring write",
    `${route}const o = { b: 1 }\n;[...o.b] = [r]\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "an assignment pattern write",
    `${route}const o = { b: 1 }\n;[o.b = 2] = [r]\nconst rendered = o.b`,
    "false+uncertain",
  ],
  ["an update", `${route}const o = { b: 1 }\no.b++\nconst rendered = o.b`, "false"],
  ["a delete", `${route}const o = { b: r }\ndelete o.b\nconst rendered = o.b`, "false+uncertain"],
  ["a typeof", `${route}const o = { b: 1 }\ntypeof o.b\nconst rendered = o.b`, "false"],
  [
    "a for-of target",
    `${route}const o = { b: 1 }\nfor (o.b of [r]) {}\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a for-in target",
    `${route}const o = { b: 1 }\nfor (o.b in r) {}\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a call that receives the object",
    `${route}const o = { b: 1 }\nObject.assign(o, r)\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a call that receives the object by alias",
    `${route}const o = { b: 1 }\nconst p = o\nmerge(p, r)\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a call with a spread argument",
    `${route}const o = { b: 1 }\nmerge(...[o], r)\nconst rendered = o.b`,
    "false",
  ],
  [
    "a method call on the object",
    `${route}const o = { b: 1 }\no.set(r)\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a method call on a nested member of the object",
    `${route}const o = { b: 1 }\no.inner.set(r)\nconst rendered = o.b`,
    "false",
  ],
  [
    "a new expression",
    `${route}const o = { b: 1 }\nnew Setter(o, r)\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a call that does not touch the object",
    `${route}const o = { b: 1 }\nlog(r)\nconst rendered = o.b`,
    "false",
  ],
  ["a zero-argument call", `${route}const o = { b: 1 }\nlog()\nconst rendered = o.b`, "false"],
  [
    "a function that writes",
    `${route}const o = { b: 1 }\nfunction set() { o.b = r }\nset()\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a function that writes and is never called",
    `${route}const o = { b: 1 }\nfunction set() { o.b = r }\nconst rendered = o.b`,
    "false",
  ],
  [
    "a const arrow that writes",
    `${route}const o = { b: 1 }\nconst set = () => { o.b = r }\nset()\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a function that calls a function that writes",
    `${route}const o = { b: 1 }\nfunction set() { o.b = r }\nfunction run() { set() }\nrun()\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a generator function that writes",
    `${route}const o = { b: 1 }\nfunction* set() { o.b = r }\nset()\nconst rendered = o.b`,
    "false",
  ],
  [
    "a callback forwarded through a parameter",
    `${route}const o = { b: 1 }\nconst run = (fn) => fn()\nrun(() => { o.b = r })\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a callback forwarded with a spread argument",
    `${route}const o = { b: 1 }\nconst run = (fn) => fn()\nrun(...[() => { o.b = r }])\nconst rendered = o.b`,
    "false",
  ],
  [
    "a guarded function call",
    `${route}const o = { b: 1 }\nfunction set() { o.b = 2 }\nif (r.ok) set()\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write guarded by a source",
    `${route}const o = { b: 1 }\nif (r.ok) o.b = 2\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write guarded by a while test",
    `${route}const o = { b: 1 }\nwhile (r.next()) { o.b = 2 }\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write with a request-dependent computed key",
    `${route}const o = { b: 1 }\no[r.key] = 2\nconst rendered = o.b`,
    "false+uncertain",
  ],
  [
    "a write in a switch case",
    `${route}const o = { b: 1 }\nswitch (r.kind) { case 'x': o.b = 2 }\nconst rendered = o.b`,
    "false+uncertain",
  ],
  ["a write after the read", `${route}const o = { b: 1 }\nconst rendered = o.b\no.b = r`, "false"],
  [
    "a write inside the reading function",
    `${route}const o = { b: 1 }\nfunction f() { o.b = r; return o.b }\nconst rendered = f()`,
    "false",
  ],
  ["a proto key", `${route}const o = { b: r }\nconst rendered = o.__proto__`, "true"],
  [
    "a proto write",
    `${route}const o = { b: 1 }\no.__proto__ = r\nconst rendered = o.b`,
    "false+uncertain",
  ],
  ["a member of a non-const local", `${route}let o = { b: r }\nconst rendered = o.b`, "true"],
  [
    "a bound member of another binding",
    `${route}const i = { b: r }\nconst o = i\nconst rendered = o.b`,
    "true",
  ],
  ["a member of an array", `${route}const o = [r]\nconst rendered = o.length`, "true"],
];

for (const [name, source, expected] of memberCases)
  test(`holdsRequestValue projecting: ${name}`, () => {
    expect(tracedOutcome(source)).toBe(expected);
  });

test("holdsRequestValue reports unproven writes as uncertain, not as a request value", () => {
  let uncertain = 0;
  const sources = { ...projecting, onUncertainProjection: () => uncertain++ };
  expect(traced(`${route}const o = { b: 1 }\nif (c) o.b = r\nconst rendered = o.b`, sources)).toBe(
    false,
  );
  expect(uncertain).toBe(1);
  uncertain = 0;
  expect(
    traced(`${route}const o = { b: 1 }\nif (r.ok) o.b = 2\nconst rendered = o.b`, sources),
  ).toBe(false);
  expect(uncertain).toBe(1);
});

test("holdsRequestValue stops a projection that works too long", () => {
  const writes = Array.from({ length: 30_000 }, () => "o.c = 1").join("\n");
  let uncertain = 0;
  const sources = { ...projecting, onUncertainProjection: () => uncertain++ };
  expect(traced(`${route}const o = { b: 1 }\n${writes}\nconst rendered = o.b`, sources)).toBe(
    false,
  );
  expect(uncertain).toBe(1);
});

const asyncCases: [string, string, boolean][] = [
  [
    "an awaited async function result",
    `${route}const f = async () => r.path\nconst rendered = await f()`,
    true,
  ],
  [
    "an awaited unrelated async result",
    `${route}const f = async () => 1\nconst rendered = await f()`,
    false,
  ],
  ["a non-async function result", `${route}const f = () => r.path\nconst rendered = f()`, false],
  ["an invoked async arrow", `${route}const rendered = (async () => r.path)()`, true],
  [
    "an async function with a block body",
    `${route}async function f() { return r }\nconst rendered = f()`,
    true,
  ],
  [
    "an async function that throws",
    `${route}async function f() { throw r }\nconst rendered = f()`,
    true,
  ],
  [
    "an async function that returns nothing",
    `${route}async function f() { r.x }\nconst rendered = f()`,
    false,
  ],
  ["an async call argument", `${route}const f = async (x) => 1\nconst rendered = f(r)`, true],
  ["a zero-argument async call", `${route}const f = async () => 1\nconst rendered = f()`, false],
  ["a spread async call", `${route}const f = async () => 1\nconst rendered = f(...r.list)`, true],
  [
    "a promise resolved with a source",
    `${route}const rendered = new Promise((resolve) => resolve(r))`,
    true,
  ],
  [
    "a promise resolved with a local",
    `${route}const rendered = new Promise((resolve) => resolve(1))`,
    false,
  ],
  [
    "a promise rejected with a source",
    `${route}const rendered = new Promise((_, reject) => reject(r))`,
    true,
  ],
  [
    "a promise that throws a source",
    `${route}const rendered = new Promise(() => { throw r })`,
    true,
  ],
  ["a promise without arguments", `${route}const rendered = new Promise()`, false],
  [
    "a promise with a wrapped executor",
    `${route}const rendered = new Promise(((resolve) => resolve(r)) as any)`,
    true,
  ],
  [
    "a promise with a named executor",
    `${route}const run = (resolve) => resolve(r)\nconst rendered = new Promise(run)`,
    true,
  ],
  [
    "a shadowed Promise",
    `${route}class Promise {}\nconst rendered = new Promise((resolve) => resolve(r))`,
    false,
  ],
  ["a then callback", `${route}const rendered = fetchIt().then(() => r)`, true],
  [
    "a then callback with a block",
    `${route}const rendered = fetchIt().then(() => { return r })`,
    true,
  ],
  [
    "a then rejection callback",
    `${route}const rendered = fetchIt().then(undefined, () => r)`,
    true,
  ],
  ["a catch callback", `${route}const rendered = fetchIt().catch(() => r)`, true],
  ["a finally callback", `${route}const rendered = fetchIt().finally(() => r)`, false],
  [
    "a finally callback that rejects",
    `${route}const rendered = fetchIt().finally(() => Promise.reject(r))`,
    true,
  ],
  ["a then call without callbacks", `${route}const rendered = fetchIt().then()`, false],
  ["a then call on a source", `${route}const rendered = r.then(() => 1)`, true],
  ["a then call on a computed source", `${route}const rendered = fetchIt()[r.key]((x) => x)`, true],
  ["a then call with a spread", `${route}const rendered = fetchIt().then(...handlers)`, false],
  [
    "a then callback past the depth limit",
    `${route}const rendered = fetchIt().then(() => r)`,
    true,
  ],
  ["a promise reject", `${route}const rendered = Promise.reject(r)`, true],
  ["an import before then", `${route}const rendered = import('x').then((m) => m.default)`, false],
  ["a request effect", `${route}const rendered = (async function () { this.value = 1 })()`, false],
];

for (const [name, source, expected] of asyncCases)
  test(`holdsRequestValue async: ${name}`, () => {
    expect(traced(source, asynchronous)).toBe(expected);
  });

test("holdsRequestValue asks isRequestEffect about writes in an async function", () => {
  const sources: RequestValueSources = {
    ...asynchronous,
    isRequestEffect: (node) => node.type === "AssignmentExpression",
  };
  expect(traced("async function f() { state.value = 1 }\nconst rendered = f()", sources)).toBe(
    true,
  );
  expect(
    traced(
      "async function f() { const g = () => { state.value = 1 }; return 1 }\nconst rendered = f()",
      sources,
    ),
  ).toBe(false);
  expect(
    traced("async function f() { state.value = 1 }\nconst rendered = f()", {
      ...sources,
      isSkippedOperation: (node) => node.type === "AssignmentExpression",
    }),
  ).toBe(false);
});

test("holdsRequestValue resolves parameters through the parameter hook", () => {
  const sources: RequestValueSources = {
    ...plain,
    isSource: () => false,
    parameter: (_fn, index) => index === 0,
  };
  expect(traced("const f = (event, other) => { const rendered = event.x }", sources)).toBe(true);
  expect(traced("const f = (event, other) => { const rendered = other.x }", sources)).toBe(false);
  expect(traced("const f = ({ a }, other) => { const rendered = a }", sources)).toBe(true);
  expect(traced("const f = (event) => { const rendered = (() => event.x)() }", sources)).toBe(true);
});
