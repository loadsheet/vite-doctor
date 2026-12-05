import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.js";
import {
  noDeadParameterDefault,
  noUnpassedParameter,
} from "../../../src/rule-packs/typescript/index.js";

const strict = createProjectFixture({
  framework: "vite",
  files: { "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }) },
});
const loose = createProjectFixture({ framework: "vite", files: { "tsconfig.json": "{}" } });
afterAll(() => Promise.all([strict.dispose(), loose.dispose()]));

type Rule = typeof noDeadParameterDefault;

async function lines(rule: Rule, source: string, project = strict) {
  const result = await project.run({ rule, files: { "src/index.ts": source } });
  return result.diagnostics.map((item) => item.range?.line);
}

const clone = (...calls: string[]) => `export const entry = () => {
  const memo = new WeakMap<object, unknown>()
  ${calls.join("\n  ")}
}
function clone(value: unknown, memo = new WeakMap<object, unknown>(), active = new WeakMap<object, unknown>()): unknown {
  return typeof value === "object" && value ? clone(value, memo, active) : value
}
`;

test("reports every default that all calls override (vitehub agent-layers.ts:467)", async () => {
  const source = `function merge(parent: object, child: object | undefined, memo: WeakMap<object, unknown>, active: WeakMap<object, unknown>): unknown {
  return clone(child ?? parent, memo, active)
}
function clone(value: unknown, memo = new WeakMap<object, unknown>(), active = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value
  return merge(value, undefined, memo, active)
}
export function run(input: object) {
  return clone(input, new WeakMap(), new WeakMap())
}
`;
  expect(await lines(noDeadParameterDefault, source)).toEqual([4, 4]);
});

test("proves arguments from literals, constructed values and unchanged bindings", async () => {
  const source = `function configure(name = "x", flags = {}, list = [], level = 1, parse = () => 1) {
  return [name, flags, list, level, parse]
}
const flags = { on: true }
export const value = configure("a", flags, [], -1, function () { return 2 })
`;
  expect(await lines(noDeadParameterDefault, source)).toEqual([1, 1, 1, 1, 1]);
});

test("a call that omits the argument keeps the default", async () => {
  expect(
    await lines(noDeadParameterDefault, clone("clone({}, memo, new WeakMap())", "clone({}, memo)")),
  ).toEqual([6]);
});

test.each([
  ["an explicit undefined", clone("clone({}, undefined, undefined)", "clone({}, undefined, memo)")],
  ["a void expression", clone("clone({}, void 0, void 0)")],
  [
    "a name that may be undefined",
    `function pick(memo?: WeakMap<object, unknown>) { return clone({}, memo, memo) }
export const go = () => pick()
function clone(value: unknown, memo = new WeakMap<object, unknown>(), active = new WeakMap<object, unknown>()) { return [value, memo, active] }
`,
  ],
  [
    "a binding that is reassigned",
    `let memo: WeakMap<object, unknown> | undefined = new WeakMap()
export const reset = () => { memo = undefined }
function clone(value: unknown, store = new WeakMap<object, unknown>()) { return [value, store] }
export const go = () => clone({}, memo)
`,
  ],
  [
    "a call with a spread",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
export const go = (args: [unknown, Map<unknown, unknown>]) => [clone(1, new Map()), clone(...args)]
`,
  ],
  [
    "a function read as a value",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
export const go = (items: unknown[]) => items.map(clone)
export const once = () => clone(1, new Map())
`,
  ],
  [
    "a function bound with call",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
export const go = () => clone.call(undefined, 1, new Map())
`,
  ],
  [
    "an exported function",
    `export function clone(value: unknown, memo = new Map()) { return [value, memo] }
clone(1, new Map())
`,
  ],
  [
    "a function exported by name",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
clone(1, new Map())
export { clone as copy }
`,
  ],
  [
    "a function with no call",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
`,
  ],
  [
    "a function whose only caller never runs",
    `function clone(value: unknown, memo = new Map()) { return [value, memo] }
function unused() { return clone(1, new Map()) }
`,
  ],
  [
    "a function that only calls itself",
    `function clone(value: unknown, memo = new Map()): unknown { return clone(value, new Map()) }
`,
  ],
  [
    "an overloaded function",
    `function clone(value: string, memo: Map<unknown, unknown>): string
function clone(value: number, memo?: Map<unknown, unknown>): number
function clone(value: unknown, memo = new Map()) { return [value, memo] }
export const go = () => clone("a", new Map())
`,
  ],
  [
    "a function with a this parameter",
    `function clone(this: Window, value: unknown, memo = new Map()) { return [value, memo] }
export const go = () => clone.call(window, 1, new Map())
export const once = () => clone(1, new Map())
`,
  ],
  [
    "a result that may be undefined",
    `function find(): Map<unknown, unknown> | undefined { return undefined }
function clone(value: unknown, memo = new Map()) { return [value, memo] }
export const go = () => clone(1, find())
`,
  ],
])("keeps the default for %s", async (_name, source) => {
  expect(await lines(noDeadParameterDefault, source)).toEqual([]);
});

test("a declared type proves a parameter only under strictNullChecks", async () => {
  const source = `function clone(value: unknown, memo = new Map<unknown, unknown>()) { return [value, memo] }
export function go(memo: Map<unknown, unknown>) { return clone(1, memo) }
`;
  expect(await lines(noDeadParameterDefault, source, strict)).toEqual([1]);
  expect(await lines(noDeadParameterDefault, source, loose)).toEqual([]);
});

test("reports an option no call passes (Doctor auto-import-edges.ts:422)", async () => {
  const source = `function addEdge(name: string, requiresVerbatimModuleSyntax = false, possible = false, trace?: string) {
  return [name, requiresVerbatimModuleSyntax, possible, trace]
}
export function collect() {
  addEdge("a")
  addEdge("b")
}
`;
  expect(await lines(noUnpassedParameter, source)).toEqual([1, 1, 1]);
});

test("one call that passes the option keeps it", async () => {
  const source = `function addEdge(name: string, possible = false) { return [name, possible] }
export function collect() {
  addEdge("a")
  addEdge("b", true)
}
`;
  expect(await lines(noUnpassedParameter, source)).toEqual([]);
});

test.each([
  [
    "a spread call",
    `function addEdge(name: string, possible = false) { return [name, possible] }
export const go = (args: [string]) => [addEdge("a"), addEdge(...args)]
`,
  ],
  [
    "a function read as a value",
    `function addEdge(name: string, possible = false) { return [name, possible] }
export const go = (names: string[]) => [addEdge("a"), names.map(addEdge)]
`,
  ],
  [
    "an exported function",
    `export function addEdge(name: string, possible = false) { return [name, possible] }
addEdge("a")
`,
  ],
  ["no call", `function addEdge(name: string, possible = false) { return [name, possible] }\n`],
  [
    "a recursive call that passes it",
    `function walk(node: object, seen = new Set<object>()): number {
  if (seen.has(node)) return 0
  seen.add(node)
  return walk(node, seen)
}
export const go = () => walk({})
`,
  ],
  [
    "a call in code that never runs",
    `function addEdge(name: string, possible = false) { return [name, possible] }
function unused() { return addEdge("a", true) }
export const go = () => addEdge("b")
`,
  ],
])("does not report an unpassed option behind %s", async (_name, source) => {
  expect(await lines(noUnpassedParameter, source)).toEqual([]);
});

test("follows a const arrow function and skips a method", async () => {
  const source = `const addEdge = (name: string, possible = false) => [name, possible]
export const go = () => addEdge("a")
export class Graph {
  add(name: string, possible = false) { return [name, possible] }
  run() { return this.add("a") }
}
`;
  expect(await lines(noUnpassedParameter, source)).toEqual([1]);
});
