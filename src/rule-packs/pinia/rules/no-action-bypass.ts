import type { Expression, Function, ObjectExpression } from "oxc-parser";
import { relative } from "pathe";
import { createRule, type RuleContext, type SourceRange } from "../../../core/index.js";
import type { ScopeVariable, ScriptScope } from "../../../core/internal/script-scope.js";
import {
  findLocalStateWrites,
  findSharedStateWrites,
  findThisWrites,
  ownPropertyName,
  rebindsThis,
  stateCollections,
  type PropertyPath,
  type SharedStateWrite,
} from "../../../core/internal/shared-state-writes.js";
import { diagnostics } from "../diagnostics.js";
import { isFunctionExpression, type FunctionNode, type LocatedStore } from "./shared.js";
import {
  collectStores,
  implicitImportsEnabled,
  readProperties,
  returnedObject,
  stateFactory,
  walk,
  type CollectedStore,
} from "./store-inventory.js";
import {
  memberName,
  scopeNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

type CollectionAt = (path: PropertyPath) => "array" | "map" | "set" | undefined;

const RULE_ID = "pinia/state/no-action-bypass";
const MAX_LISTED_WRITES = 3;

interface StoreState {
  /** The node Diagnostics point at: the state key or the setup variable. */
  declaration: Node;
  /** Actions that write this property, by the name the store exposes them under. */
  actions: Set<string>;
}

interface AnalyzedStore {
  located: LocatedStore;
  kind: "option" | "setup";
  exportNames: string[];
  state: Map<string, StoreState>;
  collectionAt: CollectionAt;
}

export const noActionBypass = createRule({
  meta: {
    id: RULE_ID,
    title: "Write store state through the action that already writes it",
    description:
      "Report Pinia state that the store's own action writes, yet two or more other files write directly.",
    why: "Pinia lets any component write store state, but an action that already writes a property shows that the store author meant changes to go through it. When several components write the same property directly, the changes are scattered across files and skip whatever the action enforces, such as validation, derived bookkeeping, or persistence.",
    recommendedReplacement:
      "Call the store's existing action from the components, or add an action for a change it does not cover yet, such as a reset. Keep the property in the store's state; do not copy it into components.",
    examples: [
      {
        title: "Change state through the store's action",
        language: "vue",
        invalid:
          '<!-- stores/cart.ts -->\nexport const useCartStore = defineStore(\'cart\', () => {\n  const items = ref<string[]>([])\n  function addItem(item: string) {\n    items.value.push(item)\n  }\n  return { items, addItem }\n})\n\n<!-- AddButton.vue and ClearButton.vue -->\n<script setup lang="ts">\nconst cart = useCartStore()\n</script>\n\n<template>\n  <button @click="cart.items.push(\'apple\')">Add</button>\n  <button @click="cart.items = []">Clear</button>\n</template>',
        valid:
          '<!-- stores/cart.ts -->\nexport const useCartStore = defineStore(\'cart\', () => {\n  const items = ref<string[]>([])\n  function addItem(item: string) {\n    items.value.push(item)\n  }\n  function clear() {\n    items.value = []\n  }\n  return { items, addItem, clear }\n})\n\n<!-- AddButton.vue and ClearButton.vue -->\n<script setup lang="ts">\nconst cart = useCartStore()\n</script>\n\n<template>\n  <button @click="cart.addItem(\'apple\')">Add</button>\n  <button @click="cart.clear()">Clear</button>\n</template>',
      },
    ],
    category: "state",
    severity: "info",
    confidence: "heuristic-high",
    fixable: false,
    diagnosticCodes: ["PINIA0004"],
    docsUrl: "https://pinia.vuejs.org/core-concepts/actions.html",
    execution: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const collection = await collectStores(ctx);
        const { storeCalls, resolveUse, registeredNames } = collection;
        const stores = collection.stores.flatMap((store) => analyzeStore(ctx, store) ?? []);
        if (!stores.length) return;
        const graph = await ctx.inventory.importGraph();
        for (const store of stores) {
          const writes = new Map<string, SharedStateWrite>();
          for (const [index, exportName] of store.exportNames.entries()) {
            const found = await findSharedStateWrites(ctx, graph, {
              file: store.located.module.file,
              exportName,
              shape: "reactive",
              access: "call",
              collectionAt: store.collectionAt,
              autoImports:
                index === 0
                  ? {
                      names(file) {
                        return (
                          registeredNames(file, store.located) ??
                          store.exportNames.filter((name) => name !== "default")
                        );
                      },
                      resolve(file, name, kind) {
                        if (kind === "implicit" && !implicitImportsEnabled(ctx, file))
                          return undefined;
                        const registered = registeredNames(file, store.located);
                        if (registered) return registered.includes(name) ? "resolved" : undefined;
                        if (kind === "explicit") return undefined;
                        const target = resolveUse(file, { kind: "auto-import", name });
                        if (target?.store !== store.located) return undefined;
                        return target.byName ? "by-name" : "resolved";
                      },
                    }
                  : undefined,
            });
            for (const write of found) {
              const inStore = storeCalls
                .get(write.file)
                ?.some(([start, end]) => write.range.start >= start && write.range.start < end);
              const key = `${write.file}:${write.range.start}`;
              if (!inStore && (!write.byName || !writes.has(key))) writes.set(key, write);
            }
          }
          for (const [property, state] of store.state) {
            if (!state.actions.size) continue;
            const byFile = new Map<string, SharedStateWrite[]>();
            for (const write of writes.values()) {
              if (!writesProperty(write, property)) continue;
              const list = byFile.get(write.file) ?? [];
              list.push(write);
              byFile.set(write.file, list);
            }
            if (byFile.size < 2) continue;
            report(ctx, store, property, state, byFile);
          }
        }
      },
    };
  },
});

function analyzeStore(ctx: RuleContext, collected: CollectedStore): AnalyzedStore | undefined {
  const { located, scope, call, exportNames } = collected;
  if (!exportNames.length) return undefined;
  const { file, text } = located.module;
  const setup = located.store.setup;
  if (setup) {
    const analyzed = analyzeSetupStore(ctx, file, text, scope, setup);
    return analyzed && { located, kind: "setup", exportNames, ...analyzed };
  }
  const first = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  const options =
    first?.type === "ObjectExpression"
      ? first
      : unwrapExpression(call.arguments.at(1), TYPE_AND_PARENS);
  if (options?.type !== "ObjectExpression") return undefined;
  const analyzed = analyzeOptionStore(ctx, file, text, scope, options);
  return analyzed && { located, kind: "option", exportNames, ...analyzed };
}

function analyzeOptionStore(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  options: ObjectExpression,
): Pick<AnalyzedStore, "state" | "collectionAt"> | undefined {
  const literal = returnedObject(scope, propertyValue(options, "state"));
  if (!literal) return undefined;
  const { properties } = readProperties(literal);
  const collectionAt: CollectionAt = ([key, ...path]) => {
    const property = key == null ? undefined : properties.get(key);
    return property?.kind === "init" ? stateCollections(scope, property.value)(path) : undefined;
  };
  const state = new Map<string, StoreState>();
  for (const [name, property] of properties) {
    if (property.kind === "init")
      state.set(name, { declaration: property.key, actions: new Set() });
  }
  for (const [name, property] of readProperties(propertyValue(options, "actions")).properties) {
    const fn = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (property.kind !== "init" || fn.type !== "FunctionExpression") continue;
    const written = [
      ...findThisWrites(ctx, file, text, scope, fn, collectionAt).flatMap<
        string | null | undefined
      >((write) => write.assignedKeys ?? [write.path[0]]),
      ...thisPatchKeys(scope, fn),
    ];
    for (const key of written) if (typeof key === "string") state.get(key)?.actions.add(name);
  }
  return { state, collectionAt };
}

function analyzeSetupStore(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  setup: FunctionNode,
): Pick<AnalyzedStore, "state" | "collectionAt"> | undefined {
  if (setup.body?.type !== "BlockStatement") return undefined;
  const returned = unwrapExpression(
    setup.body.body.findLast((statement) => statement.type === "ReturnStatement")?.argument,
    TYPE_AND_PARENS,
  );
  if (returned?.type !== "ObjectExpression") return undefined;
  const state = new Map<string, StoreState>();
  const collections = new Map<string, CollectionAt>();
  const actions: Array<{ name: string; range: [number, number] }> = [];
  const variables: Array<{
    variable: ScopeVariable;
    shape: "ref" | "reactive";
    state: StoreState;
    collectionAt: CollectionAt;
  }> = [];
  for (const [name, property] of readProperties(returned).properties) {
    if (property.kind !== "init") continue;
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (isFunctionExpression(value)) {
      actions.push({ name, range: [value.start, value.end] });
      continue;
    }
    if (value.type !== "Identifier") continue;
    const variable = scope.references.get(value)?.resolved;
    if (variable?.defs.length !== 1) continue;
    const definition = variable.defs[0];
    if (definition.type === "FunctionName") {
      const declaration = scopeNode(definition.node);
      actions.push({ name, range: [declaration.start, declaration.end] });
      continue;
    }
    if (definition.type !== "Variable") continue;
    const init = unwrapExpression(scopeNode(definition.node.init), TYPE_AND_PARENS);
    if (isFunctionExpression(init)) {
      actions.push({ name, range: [init.start, init.end] });
      continue;
    }
    if (init?.type !== "CallExpression" || definition.parent.kind !== "const") continue;
    const shape = stateFactory(ctx, file, scope, init);
    if (!shape) continue;
    const entry: StoreState = { declaration: scopeNode(definition.name), actions: new Set() };
    const collectionAt = stateCollections(scope, init.arguments[0]);
    state.set(name, entry);
    collections.set(name, collectionAt);
    variables.push({ variable, shape, state: entry, collectionAt });
  }
  for (const { variable, shape, state: entry, collectionAt } of variables) {
    const writes = findLocalStateWrites(ctx, file, text, scope, variable, shape, collectionAt);
    for (const write of writes) {
      for (const action of actions) {
        if (write.range.start >= action.range[0] && write.range.start < action.range[1])
          entry.actions.add(action.name);
      }
    }
  }
  return {
    state,
    collectionAt: ([name, ...rest]) =>
      typeof name === "string" ? collections.get(name)?.(rest) : undefined,
  };
}

/** Keys of object literals passed to `this.$patch()` inside an option-store action. */
function thisPatchKeys(scope: ScriptScope, fn: Function): string[] {
  const keys: string[] = [];
  if (!fn.body) return keys;
  walk(scope, fn.body, (node) => {
    if (rebindsThis(node)) return false;
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee.type !== "MemberExpression" || callee.object.type !== "ThisExpression") return;
    if (memberName(callee) !== "$patch") return;
    const patch = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
    for (const property of patch?.type === "ObjectExpression" ? patch.properties : []) {
      const name = ownPropertyName(property);
      if (name !== null) keys.push(name);
    }
  });
  return keys;
}

function report(
  ctx: RuleContext,
  store: AnalyzedStore,
  property: string,
  state: StoreState,
  byFile: Map<string, SharedStateWrite[]>,
) {
  const { file, text } = store.located.module;
  const id = store.located.store.id;
  const path = (target: string) => relative(ctx.project.root, target);
  const writes = [...byFile.values()].flat();
  const files = [...byFile].map(([target, list]) => {
    const shown = [...new Set(list.map(describeWrite))];
    const listed = shown.slice(0, MAX_LISTED_WRITES).join(", ");
    const more =
      shown.length > MAX_LISTED_WRITES ? `, and ${shown.length - MAX_LISTED_WRITES} more` : "";
    return `${path(target)} (${listed}${more})`;
  });
  const actions = [...state.actions].map((name) => `${name}()`);
  const actionList =
    actions.length === 1 ? actions[0] : `${actions.slice(0, -1).join(", ")} or ${actions.at(-1)}`;
  const matched = [...byFile]
    .filter(([, list]) => list.some((write) => write.byName))
    .map(([target]) => target);
  const partial = matched.length
    ? ` Doctor found no import of the store in ${matched.map(path).join(", ")}, so it matched the call to the only store exported under that name, as an auto-import from @pinia/nuxt or unplugin-auto-import would resolve it; check that no other store is auto-imported under that name.`
    : "";
  const keep =
    store.kind === "setup"
      ? `Keep "${property}" in the object the setup function returns, since Pinia requires setup stores to return all state`
      : `Keep "${property}" in the store's state`;
  const range: SourceRange = ctx.helpers.rangeFromOffsets(
    file,
    text,
    state.declaration.start,
    state.declaration.end,
  );
  ctx.report(
    diagnostics.PINIA0004({
      why: `Store "${id}" (${path(file)}) writes its "${property}" state in ${actionList}, yet ${byFile.size} other files write it directly (${writes.length} ${writes.length === 1 ? "write" : "writes"}): ${files.join("; ")}. Pinia allows direct writes, but an action that already writes "${property}" shows the store author meant changes to go through it; direct writes skip whatever the action enforces.${partial}`,
      fix: `Replace each direct write with a call to ${actionList}, or add an action to store "${id}" for a change it does not cover yet (such as a reset) and call that. ${keep}; do not copy it into components.`,
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "state",
      file,
      range,
      confidence: matched.length ? "heuristic-medium" : "heuristic-high",
      evidence: [
        {
          kind: "graph",
          file,
          range,
          summary: `"${property}" of store "${id}" is written by ${actionList} and directly in ${byFile.size} other files${matched.length ? ", some matched by exported name" : ""}.`,
        },
      ],
      related: writes.map((write) => ({
        file: write.file,
        range: write.range,
        message: `Writes ${write.target} directly${write.in === "template" ? " in the template" : ""}`,
      })),
    },
  );
}

function describeWrite(write: SharedStateWrite): string {
  const where = write.in === "template" ? " in the template" : "";
  switch (write.kind) {
    case "update":
      return `${write.target}++${where}`;
    case "delete":
      return `delete ${write.target}${where}`;
    case "mutating-call":
      return `mutates ${write.target}${where}`;
    case "v-model":
      return `v-model="${write.target}"`;
    default:
      return `${write.target} =${where}`;
  }
}

function writesProperty(write: SharedStateWrite, property: string): boolean {
  return write.path[0] === property || write.assignedKeys?.includes(property) === true;
}

function propertyValue(object: Node | undefined, name: string): Expression | undefined {
  const property = readProperties(object).properties.get(name);
  return property?.kind === "init" ? property.value : undefined;
}
