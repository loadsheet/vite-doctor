import type { ObjectAssignmentTarget, ObjectPattern } from "oxc-parser";
import { relative } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import {
  findLocalStateWrites,
  findSharedStateWrites,
  findThisWrites,
  ownPropertyName,
  rebindsThis,
  type SharedStateWrite,
} from "../../../core/internal/shared-state-writes.js";
import { diagnostics } from "../diagnostics.js";
import { declaredVariables, enclosing, isFunctionExpression } from "./shared.js";
import {
  collectStores,
  findStoreCalls,
  implicitImportsEnabled,
  readProperties,
  storeRange,
  vueApiCall,
  walk,
  type CollectedStore,
  type StoreCall,
  type StoreCollection,
  type StoreKey,
} from "./store-inventory.js";
import { scopeNode, unwrapExpression, TYPE_AND_PARENS, type Node } from "../../../core/ast.js";

type DestructuringPattern = ObjectPattern | ObjectAssignmentTarget;

const RULE_ID = "pinia/state/no-store-destructure";

export const noStoreDestructure = createRule({
  meta: {
    id: RULE_ID,
    title: "Destructure store state and getters through storeToRefs()",
    description:
      "Report state and getters destructured straight from a Pinia store during setup when the captured value can go stale.",
    why: "Destructuring reads the store property once. Replacing it leaves the local holding the previous value. In-place changes to a reactive object still reach readers of its properties. A getter that returns a function without reading reactive state can keep reading state when the function is called.",
    recommendedReplacement:
      "Destructure state and getters from storeToRefs(store), which returns a ref for each of them, and keep destructuring actions from the store itself. Or read store.key where the value is used.",
    examples: [
      {
        title: "Extract state and getters with storeToRefs()",
        language: "vue",
        invalid:
          '<script setup lang="ts">\nconst store = useCounterStore()\nconst { count, doubleCount, increment } = store\n</script>',
        valid:
          "<script setup lang=\"ts\">\nimport { storeToRefs } from 'pinia'\n\nconst store = useCounterStore()\nconst { count, doubleCount } = storeToRefs(store)\nconst { increment } = store\n</script>",
      },
    ],
    category: "state",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    diagnosticCodes: ["PINIA0005"],
    docsUrl: "https://pinia.vuejs.org/core-concepts/#Destructuring-from-a-Store",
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
        if (!collection.stores.length) return;
        const gaps = new Map<CollectedStore, Set<string>>();
        const calls = await findStoreCalls(ctx, collection);
        const replacements = new Map<CollectedStore, Set<string | null>>();
        for (const call of calls) {
          const keys = replacements.get(call.store) ?? new Set();
          for (const use of storeUses(call))
            recordReplacement(keys, use, (node) => call.parents.get(node));
          replacements.set(call.store, keys);
        }
        const stableObjects = new Map<CollectedStore, Set<string>>();
        for (const call of calls) {
          for (const pattern of destructuredStore(call)) {
            if (call.contextOf(pattern) !== "setup") continue;
            const { inventory } = call.store;
            let stable = stableObjects.get(call.store);
            if (!stable) {
              stable = await stableObjectKeys(
                ctx,
                collection,
                call.store,
                replacements.get(call.store) ?? new Set(),
              );
              stableObjects.set(call.store, stable);
            }
            const copied: Array<[string, StoreKey]> = [];
            for (const property of pattern.properties) {
              const key = property.type === "Property" ? ownPropertyName(property) : null;
              if (key === null) continue;
              const entry = inventory.keys.get(key);
              if (entry?.kind === "state" && !stable.has(key)) copied.push([key, entry]);
              else if (entry?.kind === "getter" && !returnsLiveFunction(call.store, entry))
                copied.push([key, entry]);
              else if (!entry && inventory.gap) {
                const files = gaps.get(call.store) ?? new Set();
                files.add(call.file);
                gaps.set(call.store, files);
              }
            }
            if (copied.length) report(ctx, call, pattern, copied);
          }
        }
        for (const [store, files] of gaps) {
          ctx.project.evidenceGaps = [
            ...(ctx.project.evidenceGaps ?? []),
            {
              source: "vite-doctor/pinia",
              message: `${RULE_ID} could not tell whether keys destructured from store "${store.located.store.id}" are state or actions: ${store.inventory.gap}.`,
              files: [store.located.module.file, ...files].map((file) =>
                relative(ctx.project.root, file),
              ),
            },
          ];
        }
      },
    };
  },
});

/**
 * Object patterns that receive the store itself: `const { a } = useXStore()`, or a pattern
 * destructuring a const binding of the store.
 */
function* destructuredStore(call: StoreCall): Iterable<DestructuringPattern> {
  for (const node of storeUses(call)) {
    const { expression, parent } = enclosing(node, (child) => call.parents.get(child));
    const pattern = objectPattern(expression, parent);
    if (pattern) yield pattern;
  }
}

function* storeUses(call: StoreCall, node: Node = call.call): Iterable<Node> {
  yield node;
  const { expression, parent } = enclosing(node, (child) => call.parents.get(child));
  if (parent?.type !== "VariableDeclarator" || parent.init !== expression) return;
  const declaration = call.parents.get(parent);
  if (
    parent.id.type !== "Identifier" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const"
  )
    return;
  const variable = declaredVariables(call.source.scope, parent).at(0);
  for (const reference of variable?.references ?? []) {
    if (reference.init || !reference.isRead()) continue;
    yield* storeUses(call, scopeNode(reference.identifier));
  }
}

function returnsLiveFunction(store: CollectedStore, entry: StoreKey): boolean {
  const getter = entry.value;
  if (store.inventory.kind !== "option" || !isFunctionExpression(getter)) return false;
  if (
    getter.async ||
    getter.generator ||
    getter.params.some((param) => param.type !== "Identifier")
  )
    return false;
  const body = getter.body;
  if (body?.type !== "BlockStatement")
    return isFunctionExpression(unwrapExpression(body, TYPE_AND_PARENS));
  const statement = body.body.at(0);
  return (
    body.body.length === 1 &&
    statement?.type === "ReturnStatement" &&
    isFunctionExpression(unwrapExpression(statement.argument, TYPE_AND_PARENS))
  );
}

async function stableObjectKeys(
  ctx: RuleContext,
  collection: StoreCollection,
  store: CollectedStore,
  external: Set<string | null>,
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (external.has(null) || store.inventory.gap) return keys;
  const { scope } = store;
  const { file, text } = store.located.module;
  const options = store.inventory.kind === "option";
  for (const [name, entry] of store.inventory.keys) {
    if (entry.kind !== "state" || external.has(name)) continue;
    const init = entry.value;
    if (options) {
      if (isObjectLiteral(init)) keys.add(name);
      continue;
    }
    if (init?.type !== "CallExpression") continue;
    const api = vueApiCall(ctx, file, scope, init);
    if (api !== "ref" && api !== "reactive") continue;
    const initial = unwrapExpression(init.arguments[0], TYPE_AND_PARENS);
    if (!isObjectLiteral(initial)) continue;
    if (api === "reactive") {
      keys.add(name);
    } else if (entry.binding) {
      const writes = findLocalStateWrites(
        ctx,
        file,
        text,
        scope,
        entry.binding,
        "ref",
        () => undefined,
      );
      if (!writes.some((write) => !write.path.length && write.kind !== "mutating-call"))
        keys.add(name);
    }
  }
  if (!keys.size) return keys;
  if (options) {
    for (const entry of store.inventory.keys.values()) {
      if (entry.kind === "state" || entry.value?.type !== "FunctionExpression") continue;
      for (const write of findThisWrites(ctx, file, text, scope, entry.value, () => undefined))
        recordWholeWrite(external, write);
      if (!entry.value.body) continue;
      const parents = new WeakMap<Node, Node>();
      walk(scope, entry.value.body, (node, ancestors) => {
        if (rebindsThis(node)) return false;
        const parent = ancestors.at(-1);
        if (parent) parents.set(node, parent);
        if (node.type === "ThisExpression")
          recordReplacement(external, node, (child) => parents.get(child));
      });
    }
  }
  if (!external.has(null)) await recordImportedWrites(ctx, collection, store, external);
  if (external.has(null)) keys.clear();
  else for (const name of keys) if (external.has(name)) keys.delete(name);
  return keys;
}

async function recordImportedWrites(
  ctx: RuleContext,
  { resolveUse, registeredNames }: StoreCollection,
  store: CollectedStore,
  replacements: Set<string | null>,
) {
  const graph = await ctx.inventory.importGraph();
  for (const [index, exportName] of store.exportNames.entries()) {
    const writes = await findSharedStateWrites(ctx, graph, {
      file: store.located.module.file,
      exportName,
      shape: "reactive",
      access: "call",
      autoImports:
        index === 0
          ? {
              names: (file) =>
                registeredNames(file, store.located) ??
                store.exportNames.filter((name) => name !== "default"),
              resolve(file, name, kind) {
                if (kind === "implicit" && !implicitImportsEnabled(ctx, file)) return undefined;
                const registered = registeredNames(file, store.located);
                if (registered) return registered.includes(name) ? "resolved" : undefined;
                if (kind === "explicit") return undefined;
                const target = resolveUse(file, { kind: "auto-import", name });
                if (target?.store === store.located) return target.byName ? "by-name" : "resolved";
              },
            }
          : undefined,
    });
    for (const write of writes) recordWholeWrite(replacements, write);
  }
}

function recordWholeWrite(keys: Set<string | null>, write: SharedStateWrite) {
  const path =
    write.path[0] === "$state" && write.path.length > 1 ? write.path.slice(1) : write.path;
  if (
    !path.length ||
    (path.length === 1 && (write.kind !== "mutating-call" || path[0] === "$state"))
  )
    keys.add(path[0] === "$state" ? null : (path[0] ?? null));
}

function isObjectLiteral(node: Node | undefined): boolean {
  return node?.type === "ObjectExpression" || node?.type === "ArrayExpression";
}

function recordReplacement(
  keys: Set<string | null>,
  use: Node,
  parentOf: (node: Node) => Node | undefined,
) {
  let receiver = use;
  let member = parentOf(receiver);
  while (member && unwrapExpression(member, TYPE_AND_PARENS) === receiver) {
    receiver = member;
    member = parentOf(receiver);
  }
  if (member?.type !== "MemberExpression" || member.object !== receiver) return;
  const name = ownPropertyName({
    type: "Property",
    key: member.property,
    computed: member.computed,
  });
  let expression: Node = member;
  let parent = parentOf(expression);
  while (parent && unwrapExpression(parent, TYPE_AND_PARENS) === expression) {
    expression = parent;
    parent = parentOf(expression);
  }
  if (
    (parent?.type === "AssignmentExpression" && parent.left === expression) ||
    ((parent?.type === "UpdateExpression" ||
      (parent?.type === "UnaryExpression" && parent.operator === "delete")) &&
      parent.argument === expression)
  ) {
    keys.add(name === "$state" ? null : name);
  } else if (parent?.type === "CallExpression" && parent.callee === expression) {
    if (name === "$reset" || name === "$hydrate") keys.add(null);
    if (name === "$patch") {
      const { properties, complete } = readProperties(parent.arguments.at(0));
      if (!complete) keys.add(null);
      else
        for (const [key, property] of properties) {
          if (unwrapExpression(property.value, TYPE_AND_PARENS).type !== "ObjectExpression")
            keys.add(key);
        }
    }
  }
}

function objectPattern(
  expression: Node,
  parent: Node | undefined,
): DestructuringPattern | undefined {
  if (
    parent?.type === "VariableDeclarator" &&
    parent.init === expression &&
    parent.id.type === "ObjectPattern"
  )
    return parent.id;
  if (
    parent?.type === "AssignmentExpression" &&
    parent.right === expression &&
    parent.left.type === "ObjectPattern"
  )
    return parent.left;
  return undefined;
}

function report(
  ctx: RuleContext,
  call: StoreCall,
  pattern: DestructuringPattern,
  copied: Array<[string, StoreKey]>,
) {
  const { located, inventory } = call.store;
  const id = located.store.id;
  const definition = relative(ctx.project.root, located.module.file);
  const keys = copied.map(([key]) => key);
  const list = copied.map(([key, entry]) => `"${key}" (${entry.kind})`).join(", ");
  const actions: string[] = [];
  for (const property of pattern.properties) {
    const key = property.type === "Property" ? ownPropertyName(property) : null;
    if (key !== null && inventory.keys.get(key)?.kind === "action") actions.push(key);
  }
  const byName = call.byName
    ? ` Doctor found no import of the store here, so it matched the call to the only store exported under that name, as an auto-import from @pinia/nuxt or unplugin-auto-import would resolve it.`
    : "";
  const range = storeRange(ctx, call.file, call.text, pattern);
  ctx.report(
    diagnostics.PINIA0005({
      why: `This destructures ${list} straight from store "${id}" (${definition}). Each local keeps the value read during setup. If Pinia replaces the property or reevaluates the getter, the local does not receive the new value.${byName}`,
      fix: `Destructure ${keys.join(", ")} from storeToRefs(store) (imported from pinia) and read them with .value in script${actions.length ? `; keep destructuring the actions ${actions.join(", ")} from the store` : ""}. Or read store.${keys[0]} where the value is used.`,
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "state",
      file: call.file,
      range,
      confidence: call.byName ? "heuristic-medium" : "heuristic-high",
      evidence: [
        {
          kind: "ast",
          file: call.file,
          range,
          summary: `Store "${id}" declares ${list} in ${definition}.`,
        },
      ],
      related: copied.map(([key, entry]) => ({
        file: located.module.file,
        range: storeRange(ctx, located.module.file, located.module.text, entry.node),
        message: `Declares ${entry.kind} "${key}"`,
      })),
    },
  );
}
