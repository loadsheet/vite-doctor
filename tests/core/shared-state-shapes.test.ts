import { join } from "pathe";
import { expect, test } from "vite-plus/test";
import { createRule } from "../../src/core/index.ts";
import { analyzeScript } from "../../src/core/internal/script-scope.ts";
import {
  findLocalStateWrites,
  findSharedStateWrites,
  stateCollections,
} from "../../src/core/internal/shared-state-writes.ts";
import { runRuleFixture } from "../../src/core/testkit.ts";

// Source shapes around a written member chain: wrappers, computed keys, destructuring targets,
// re-exports, `Object.assign` arguments, and `this` inside functions that do or do not rebind it.
const files = {
  "store.ts":
    "export const store = reactive({ count: 0, items: [], map: new Map(), nested: { list: [1] }, inc() { this.count++; const f = () => { this.count += 2 }; function g() { this.count += 3 } }, arrow: () => { store.count = 9 } })",
  "a.ts": `import { store } from './store'
const items = store.items
for (store.count of [1]) {}
for (store.count in {}) {}
;[store.a, ...store.b] = [1, 2]
;({ a: store.c, ...store.rest } = {})
delete store['k']
delete store.nested
store[\`k\`].x = 1
store[0] = 1
store[1 + 1] = 2
store['a-b'].c++
;(store satisfies object).count = 1
;(store as any).count = 2
store!.count = 3
store?.count
store.items.push(1)
store.items?.push(2)
store.items['push'](3)
;(store.items.push)(4)
;(0, store.items.push)(5)
store.map.set('a', 1)
store.nested.list.push(2)
store.nested.list[0] = 3
Object.assign(store, { a: 1, ...{ b: 1 }, ['c']: 2, [\`d\`]: 3, __proto__: {}, e() {}, get f() { return 1 } })
Object.assign(store)
Object.assign(store.nested, { z: 1 })
Object.assign(store.nested, ...rest)
Object.assign(store, other as any)
Object.assign(store, ...[{ k: 1 }])
const Object2 = { assign() {} }
function shadow(Object: any) { Object.assign(store, { s: 1 }) }
store.count++, --store.count
const { x = store.count } = {}
`,
  "b.ts": `import * as ns from './store'
import { store as s2 } from './store'
ns.store.count = 1
ns['store'].count = 2
s2.count = 3
export { s2 }
`,
  "c.ts": `import { s2 } from './b'
s2.count = 4
`,
  "d.ts": `import def from './store'
def.count = 1
export * from './b'
export * as bb from './b'
`,
  "e.ts": `import { s2, bb } from './d'
s2.count = 5
bb.s2.count = 6
`,
};

test("writes keep their kind, target and path across source shapes", async () => {
  let writes: unknown;
  let local: unknown;
  const rule = createRule({
    meta: {
      id: "test/shared-state-shapes",
      title: "Capture shared state writes",
      category: "state",
      severity: "info",
      execution: "workspace",
      cacheScope: "none",
    },
    create(ctx) {
      return {
        async onWorkspaceEnd() {
          const graph = await ctx.inventory.importGraph();
          const found = await findSharedStateWrites(ctx, graph, {
            file: join(ctx.project.root, "store.ts"),
            exportName: "store",
            shape: "reactive",
            collectionAt: (path) => {
              const key = path.join(".");
              if (key === "items" || key === "nested.list") return "array";
              return key === "map" ? "map" : undefined;
            },
          });
          writes = found.map((write) => [
            write.file.split("/").pop(),
            write.range.line,
            write.kind,
            write.target,
            JSON.stringify(write.path),
            ...(write.assignedKeys ? [[...write.assignedKeys]] : []),
          ]);
          const text = ctx.fs.readText(join(ctx.project.root, "store.ts")) ?? "";
          const scope = analyzeScript(text, "ts");
          const variable = scope?.scopeManager.scopes
            .flatMap((item) => item.variables)
            .find((item) => item.name === "store");
          if (!scope || !variable) throw new Error("store.ts has no `store` variable.");
          local = findLocalStateWrites(
            ctx,
            "store.ts",
            text,
            scope,
            variable,
            "reactive",
            () => "array",
          ).map((write) => [
            write.range.line,
            write.kind,
            write.target,
            write.enclosingFunction?.type,
            write.assignment?.type,
          ]);
        },
      };
    },
  });
  await runRuleFixture({ rule, files });

  expect(writes).toEqual([
    ["a.ts", 3, "assignment", "store.count", '["count"]'],
    ["a.ts", 4, "assignment", "store.count", '["count"]'],
    ["a.ts", 5, "assignment", "store.a", '["a"]'],
    ["a.ts", 5, "assignment", "store.b", '["b"]'],
    ["a.ts", 6, "assignment", "store.c", '["c"]'],
    ["a.ts", 6, "assignment", "store.rest", '["rest"]'],
    ["a.ts", 7, "delete", "store['k']", '["k"]'],
    ["a.ts", 8, "delete", "store.nested", '["nested"]'],
    ["a.ts", 9, "assignment", "store[`k`].x", '["k","x"]'],
    ["a.ts", 10, "assignment", "store[0]", '["0"]'],
    ["a.ts", 11, "assignment", "store[1 + 1]", "[null]"],
    ["a.ts", 12, "update", "store['a-b'].c", '["a-b","c"]'],
    ["a.ts", 13, "assignment", "(store satisfies object).count", '["count"]'],
    ["a.ts", 14, "assignment", "(store as any).count", '["count"]'],
    ["a.ts", 15, "assignment", "store!.count", '["count"]'],
    ["a.ts", 17, "mutating-call", "store.items", '["items"]'],
    ["a.ts", 18, "mutating-call", "store.items", '["items"]'],
    ["a.ts", 19, "mutating-call", "store.items", '["items"]'],
    ["a.ts", 20, "mutating-call", "store.items", '["items"]'],
    ["a.ts", 22, "mutating-call", "store.map", '["map"]'],
    ["a.ts", 23, "mutating-call", "store.nested.list", '["nested","list"]'],
    ["a.ts", 24, "assignment", "store.nested.list[0]", '["nested","list","0"]'],
    ["a.ts", 25, "mutating-call", "store", "[]", ["a", "b", "c", "d", "e", "f"]],
    ["a.ts", 27, "mutating-call", "store.nested", '["nested"]'],
    ["a.ts", 28, "mutating-call", "store.nested", '["nested"]'],
    ["a.ts", 29, "mutating-call", "store", "[]"],
    ["a.ts", 30, "mutating-call", "store", "[]"],
    ["a.ts", 33, "update", "store.count", '["count"]'],
    ["a.ts", 33, "update", "store.count", '["count"]'],
    ["b.ts", 3, "assignment", "ns.store.count", '["count"]'],
    ["b.ts", 4, "assignment", "ns['store'].count", '["count"]'],
    ["b.ts", 5, "assignment", "s2.count", '["count"]'],
    ["c.ts", 2, "assignment", "s2.count", '["count"]'],
    ["e.ts", 2, "assignment", "s2.count", '["count"]'],
    ["e.ts", 3, "assignment", "bb.s2.count", '["count"]'],
  ]);
  expect(local).toEqual([
    [1, "assignment", "store.count", "ArrowFunctionExpression", "AssignmentExpression"],
    [1, "assignment", "this.count", "ArrowFunctionExpression", "AssignmentExpression"],
    [1, "update", "this.count", "FunctionExpression", undefined],
  ]);
});

test("a collection kind follows literal paths and stops at spreads, computed keys and shadowed constructors", () => {
  const kind = (source: string, ...path: (string | null)[]) => {
    const scope = analyzeScript(source, "ts");
    const statement = scope?.ast.body.at(0);
    if (!scope || statement?.type !== "VariableDeclaration") throw new Error("Expected a const.");
    return stateCollections(scope, statement.declarations[0]?.init)(path);
  };
  expect(kind("const s = [1]")).toBe("array");
  expect(kind("const s = new Set()")).toBe("set");
  expect(kind("const s = (new Map() as Map<string, number>)")).toBe("map");
  expect(kind("const s = { a: { b: new Array() } }", "a", "b")).toBe("array");
  expect(kind("const s = { a: [new Set()] }", "a", "0")).toBe("set");
  expect(kind("const s = { a: [new Set()] }", "a", "01")).toBeUndefined();
  expect(kind("const s = { a: [...x, new Set()] }", "a", "1")).toBeUndefined();
  expect(kind("const s = { a: new Set(), ...x }", "a")).toBeUndefined();
  expect(kind("const s = { a: new Set(), [x]: 1 }", "a")).toBeUndefined();
  expect(kind("const s = { get a() { return new Set() } }", "a")).toBeUndefined();
  expect(kind("const s = { a: new Set() }", null)).toBeUndefined();
  expect(kind("const Map = class {}; const s = new Map()")).toBeUndefined();
  expect(kind("const s = new Foo()")).toBeUndefined();
});
