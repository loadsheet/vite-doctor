import type { AssignmentExpression, FunctionBody, ObjectProperty } from "oxc-parser";
import { relative } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import type { ScopeVariable } from "../../../core/internal/script-scope.js";
import {
  findLocalStateWrites,
  stateCollections,
  type LocalStateWrite,
} from "../../../core/internal/shared-state-writes.js";
import { diagnostics } from "../diagnostics.js";
import { declaredVariables, enclosing, nuxtForFile, type FunctionNode } from "./shared.js";
import {
  collectStores,
  readProperties,
  setupReturn,
  stateFactory,
  storeRange,
  vueApiCall,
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

const RULE_ID = "pinia/stores/no-unreturned-setup-state";
const MAX_LISTED_WRITES = 3;

export const noUnreturnedSetupState = createRule({
  meta: {
    id: RULE_ID,
    title: "Return every ref and reactive() a setup store changes",
    description:
      "Report ref() and reactive() state that a setup store's functions write but its setup function does not return.",
    why: "Pinia builds a setup store's state from the refs and reactive objects the setup function returns, and its docs say you must return all state properties. State left out is missing from store.$state, $patch(), $reset() in plugins, Devtools, and the payload that hydrates the store after server-side rendering, so the client starts from the initial value and anything computed from it can differ from the server.",
    recommendedReplacement:
      "Return the ref or reactive object from the setup function so Pinia can manage it.",
    examples: [
      {
        title: "Return the state the actions write",
        language: "ts",
        invalid:
          "export const useSearchStore = defineStore('search', () => {\n  const query = ref('')\n  const results = computed(() => search(query.value))\n  function setQuery(value: string) {\n    query.value = value\n  }\n  return { results, setQuery }\n})",
        valid:
          "export const useSearchStore = defineStore('search', () => {\n  const query = ref('')\n  const results = computed(() => search(query.value))\n  function setQuery(value: string) {\n    query.value = value\n  }\n  return { query, results, setQuery }\n})",
      },
    ],
    category: "stores",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    diagnosticCodes: ["PINIA0007"],
    docsUrl: "https://pinia.vuejs.org/core-concepts/#Setup-Stores",
    execution: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "small",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const collection = await collectStores(ctx);
        for (const store of collection.stores) {
          if (store.inventory.kind !== "setup") continue;
          const setup = store.located.store.setup;
          if (setup?.body?.type !== "BlockStatement") continue;
          const candidates = unreturnedCandidates(ctx, store, setup, setup.body);
          if (!candidates.length) continue;
          const returned = readProperties(setupReturn(store.scope, setup));
          if (!returned.complete) {
            ctx.project.evidenceGaps = [
              ...(ctx.project.evidenceGaps ?? []),
              {
                source: "vite-doctor/pinia",
                message: `${RULE_ID} could not read every key the setup function of store "${store.located.store.id}" returns, so it did not check whether ${candidates.map((item) => item.name).join(", ")} ${candidates.length === 1 ? "is" : "are"} returned.`,
                files: [relative(ctx.project.root, store.located.module.file)],
              },
            ];
            continue;
          }
          const exposedValues = returnedRefValues(store.scope, returned.properties.values());
          const exposedBindings = new Set<ScopeVariable>();
          for (const property of returned.properties.values()) {
            const value = unwrapExpression(property.value, TYPE_AND_PARENS);
            if (property.kind !== "init" || value.type !== "Identifier") continue;
            const binding = store.scope.references.get(value)?.resolved;
            if (binding) exposedBindings.add(binding);
          }
          for (const candidate of candidates) {
            const writes = candidate.writes.filter((write) => {
              if (candidate.exposesObjectValue && exposedValues.has(candidate.declaration))
                return replacesRefValue(write);
              const key = write.path[0];
              const binding = typeof key === "string" ? candidate.wrappedRefs.get(key) : undefined;
              return !binding || !exposedBindings.has(binding);
            });
            if (writes.length) report(ctx, store, { ...candidate, writes });
          }
        }
      },
    };
  },
});

interface Candidate {
  name: string;
  declaration: Node;
  exposesObjectValue: boolean;
  wrappedRefs: Map<string, ScopeVariable>;
  writes: LocalStateWrite[];
}

function replacesRefValue(write: LocalStateWrite): boolean {
  return !write.path.length && write.kind !== "mutating-call";
}

function wrappedRefBindings(
  ctx: RuleContext,
  store: CollectedStore,
  value: Node | undefined,
  writes: LocalStateWrite[],
  assignments: Map<number, AssignmentExpression>,
): Map<string, ScopeVariable> {
  const bindings = new Map<string, ScopeVariable>();
  const { properties, complete } = readProperties(value);
  if (!complete) return bindings;
  for (const [name, property] of properties) {
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (property.kind !== "init" || value.type !== "Identifier") continue;
    const binding = store.scope.references.get(value)?.resolved;
    const definition = binding?.defs.length === 1 ? binding.defs[0] : undefined;
    if (
      binding &&
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id.type === "Identifier" &&
      stateFactory(
        ctx,
        store.located.module.file,
        store.scope,
        unwrapExpression(scopeNode(definition.node.init), TYPE_AND_PARENS),
      ) === "ref"
    )
      bindings.set(name, binding);
  }
  for (const write of writes) {
    const key = write.path[0];
    if (typeof key !== "string") {
      bindings.clear();
      break;
    }
    if (write.path.length > 1 || write.kind === "update") continue;
    const assignment = assignments.get(write.range.start);
    const right = unwrapExpression(assignment?.right, TYPE_AND_PARENS);
    // Vue forwards non-ref assignments to the wrapped ref, but a new ref replaces the slot.
    if (
      write.kind !== "assignment" ||
      assignment?.operator !== "=" ||
      (right?.type !== "Literal" &&
        right?.type !== "ObjectExpression" &&
        right?.type !== "ArrayExpression")
    )
      bindings.delete(key);
  }
  return bindings;
}

function returnedRefValues(scope: CollectedStore["scope"], properties: Iterable<ObjectProperty>) {
  const declarations = new Set<Node>();
  for (const property of properties) {
    if (property.kind !== "init") continue;
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (value.type !== "MemberExpression" || memberName(value) !== "value") continue;
    const object = unwrapExpression(value.object, TYPE_AND_PARENS);
    if (object.type !== "Identifier") continue;
    for (const id of scope.references.get(object)?.resolved?.identifiers ?? [])
      declarations.add(scopeNode(id));
  }
  return declarations;
}

/**
 * Top-level `const x = ref()` or `reactive()` declarations of the setup function that a nested
 * function writes, and that are only used through `.value` or property access, so they cannot reach
 * the returned object through another binding.
 */
function unreturnedCandidates(
  ctx: RuleContext,
  store: CollectedStore,
  setup: FunctionNode,
  body: FunctionBody,
): Candidate[] {
  const { scope } = store;
  const { file, text } = store.located.module;
  const parents = new WeakMap<Node, Node>();
  const assignments = new Map<number, AssignmentExpression>();
  walk(scope, setup, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (parent) parents.set(node, parent);
    if (node.type === "AssignmentExpression") assignments.set(node.start, node);
  });
  const candidates: Candidate[] = [];
  for (const statement of body.body) {
    if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const init = unwrapExpression(declarator.init, TYPE_AND_PARENS);
      if (init?.type !== "CallExpression") continue;
      const shape = stateFactory(ctx, file, scope, init);
      if (!shape) continue;
      const variable = declaredVariables(scope, declarator).at(0);
      if (!variable) continue;
      const references = variable.references
        .filter((reference) => !reference.init)
        .map((reference) => scopeNode(reference.identifier));
      if (!references.every((node) => containedUse(ctx, store, node, parents))) continue;
      const value = unwrapExpression(init.arguments.at(0), TYPE_AND_PARENS);
      const api = vueApiCall(ctx, file, scope, init);
      const markedRaw = shape === "ref" && vueApiCall(ctx, file, scope, value) === "markRaw";
      const payload =
        markedRaw && value?.type === "CallExpression"
          ? unwrapExpression(value.arguments.at(0), TYPE_AND_PARENS)
          : value;
      const collectionAt = stateCollections(scope, payload);
      const rawInitializer =
        shape === "ref" &&
        (markedRaw || api === "shallowRef") &&
        (payload?.type === "ObjectExpression" || collectionAt([]) !== undefined);
      const allWrites = findLocalStateWrites(ctx, file, text, scope, variable, shape, collectionAt);
      const writes = allWrites.filter(
        (write) => write.enclosingFunction && write.enclosingFunction !== setup,
      );
      if (!writes.length) continue;
      candidates.push({
        name: declarator.id.name,
        declaration: declarator.id,
        exposesObjectValue:
          shape === "ref" && (!rawInitializer || allWrites.some(replacesRefValue)),
        wrappedRefs:
          api === "reactive"
            ? wrappedRefBindings(ctx, store, value, allWrites, assignments)
            : new Map(),
        writes,
      });
    }
  }
  return candidates;
}

/** `x.value`, `x.key`, or `watch(x, ...)`: uses that read or write the state without aliasing it. */
function containedUse(
  ctx: RuleContext,
  store: CollectedStore,
  node: Node,
  parents: WeakMap<Node, Node>,
): boolean {
  const { expression, parent } = enclosing(node, (child) => parents.get(child));
  if (parent?.type === "MemberExpression" && parent.object === expression) return true;
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === expression &&
    vueApiCall(ctx, store.located.module.file, store.scope, parent) === "watch"
  );
}

function report(ctx: RuleContext, store: CollectedStore, candidate: Candidate) {
  const { file, text } = store.located.module;
  const id = store.located.store.id;
  const range = storeRange(ctx, file, text, candidate.declaration);
  const lines = [...new Set(candidate.writes.map((write) => write.range.line))];
  const shown = lines.slice(0, MAX_LISTED_WRITES).join(", ");
  const more =
    lines.length > MAX_LISTED_WRITES ? `, and ${lines.length - MAX_LISTED_WRITES} more` : "";
  const missing = nuxtForFile(ctx, file)?.ssrDisabled
    ? "store.$state, $patch(), and Devtools"
    : "store.$state, $patch(), Devtools, and the state that hydrates the store after server-side rendering";
  ctx.report(
    diagnostics.PINIA0007({
      why: `Setup store "${id}" writes "${candidate.name}" from a function (line${lines.length === 1 ? "" : "s"} ${shown}${more}) but does not return it. It stays private reactive state and is missing from ${missing}.`,
      fix: `Add ${candidate.name} to the object the setup function of store "${id}" returns so Pinia can manage it.`,
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "stores",
      file,
      range,
      confidence: "heuristic-high",
      evidence: [
        {
          kind: "ast",
          file,
          range,
          summary: `"${candidate.name}" is declared with ref() or reactive() in the setup function and missing from its return object.`,
        },
      ],
      related: candidate.writes.map((write) => ({
        file,
        range: write.range,
        message: `Writes ${candidate.name}`,
      })),
    },
  );
}
