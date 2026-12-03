import type { Program } from "oxc-parser";
import { isFunctionNode, scopeNode, type Node, type NodeOf } from "../../../../../core/ast.js";
import { parseScriptScope, type ScriptScope } from "../../../../../core/internal/script-scope.js";
import { propertyName } from "../../shared.js";
import { aliasResolveImmutable, aliasArrayElementsAt, aliasCollectMutations } from "./mutations.js";
import {
  aliasAddFragment,
  aliasCollect,
  aliasObjectValueAt,
  aliasStaticKey,
  aliasResolve,
  aliasReadProperties,
} from "./resolve.js";
import {
  aliasFunctionPrefix,
  aliasMemberKey,
  isViteConfigModule,
  type AliasResult,
  type AliasState,
  type Range,
} from "./state.js";

export function readAliasInitializers(source: string): AliasResult {
  let parsed: ScriptScope;
  try {
    parsed = parseScriptScope(source, { sourceType: "module" });
  } catch {
    // Source that does not parse has no aliases to trace.
    return {
      initializers: new Map(),
      bindingKeys: new Map(),
      serializationHooks: new Map(),
      memberReturns: new Map(),
      configHelpers: new Set(),
      mergeHelpers: new Set(),
      shadowedPromises: new Set(),
      localCalls: new Set(),
      source,
    };
  }
  const program: Program = parsed.ast;
  const state: AliasState = {
    source,
    parsed,
    references: new Map(
      parsed.scopeManager.scopes.flatMap((scope) =>
        scope.references.map((reference) => [reference.identifier.range[0], reference] as const),
      ),
    ),
    initializers: new Map(),
    serializationHooks: new Map(),
    namespaces: new Set(),
    bindingKeys: new Map(),
    configHelpers: new Set(),
    mergeHelpers: new Set(),
    shadowedPromises: new Set(),
    localCalls: new Set(),
    memberReturns: new Map(),
    arrayMutations: new Map(),
    objectMutations: new Map(),
    syntheticObjects: [],
    executionRanges: new Map(),
    executedFunctions: new Map(),
    activeBindings: undefined,
    nodesByRange: new Map(),
    members: [],
    calls: [],
    getters: new Set(),
  };
  aliasCollectMutations(state, program);
  aliasReadBindingKeys(state);
  aliasReadReferences(state);
  aliasCollect(state, program);
  aliasMaterializeObjects(state);
  for (const reference of state.references.values())
    aliasResolve(state, scopeNode(reference.identifier));
  aliasReadSerializationHooks(state);
  aliasReadLocalCalls(state);
  aliasReadMemberReturns(state);
  return {
    initializers: state.initializers,
    bindingKeys: state.bindingKeys,
    serializationHooks: state.serializationHooks,
    memberReturns: state.memberReturns,
    configHelpers: state.configHelpers,
    mergeHelpers: state.mergeHelpers,
    shadowedPromises: state.shadowedPromises,
    localCalls: state.localCalls,
    source: state.source,
  };
}

function aliasReadBindingKeys(state: AliasState) {
  for (const scope of state.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const definition = reference.resolved?.defs[0];
      state.bindingKeys.set(
        reference.identifier.range[0],
        reference.resolved?.defs.length
          ? `binding:${reference.resolved.identifiers.at(0)?.range[0]}`
          : `global:${reference.identifier.name}`,
      );
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        ["node:process", "process"].includes(definition.parent.source.value) &&
        (["ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(definition.node.type) ||
          (definition.node.type === "ImportSpecifier" &&
            propertyName(scopeNode(definition.node.imported)) === "default"))
      )
        state.bindingKeys.set(reference.identifier.range[0], "global:process");
    }
  }
}

function aliasReadReferences(state: AliasState) {
  for (const scope of state.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const definition = reference.resolved?.defs[0];
      const at = reference.identifier.range[0];
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        isViteConfigModule(definition.parent.source.value) &&
        definition.node.type === "ImportNamespaceSpecifier"
      )
        state.namespaces.add(at);
      if (reference.identifier.name === "Promise" && definition) state.shadowedPromises.add(at);
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        isViteConfigModule(definition.parent.source.value) &&
        definition.node.type === "ImportSpecifier"
      ) {
        const imported = propertyName(scopeNode(definition.node.imported));
        if (imported === "mergeConfig") state.mergeHelpers.add(at);
        else if (imported === "defineConfig") state.configHelpers.add(at);
      }
      if (
        reference.resolved?.defs.length === 1 &&
        definition?.type === "FunctionName" &&
        definition.node.type === "FunctionDeclaration" &&
        !reference.resolved.references.some((item) => item.isWrite())
      ) {
        state.initializers.set(at, [[definition.node.range[0], definition.node.range[1]]]);
        continue;
      }
      if (
        reference.resolved?.defs.length !== 1 ||
        definition?.type !== "Variable" ||
        definition.parent.kind !== "const" ||
        !definition.node.init
      )
        continue;
      const id = scopeNode(definition.node.id);
      const declared = scopeNode(definition.node.init);
      const init = id.type === "ObjectPattern" ? aliasResolveImmutable(state, declared) : declared;
      aliasReadRequireHelpers(state, reference.identifier.name, at, id, init);
      if (id.type === "Identifier") {
        const resolved = aliasResolveImmutable(state, init);
        const effective = aliasArrayElementsAt(state, resolved, at);
        if (effective === undefined)
          state.initializers.set(at, [
            aliasObjectValueAt(state, resolved, at) ?? [init.start, init.end],
          ]);
        else if (effective) state.initializers.set(at, effective);
        continue;
      }
      const projectedArray = aliasArrayElementsAt(
        state,
        aliasResolveImmutable(state, scopeNode(reference.identifier)),
        at,
      );
      if (projectedArray) state.initializers.set(at, projectedArray);
      else if (id.type === "ObjectPattern" && isEnvObject(state, init))
        aliasReadEnvProperty(state, reference.identifier.name, at, id);
    }
  }
}

/** Records `require("vite")` namespaces and destructured `defineConfig` and `mergeConfig`. */
function aliasReadRequireHelpers(
  state: AliasState,
  name: string,
  at: number,
  id: Node,
  init: Node,
) {
  if (
    init.type !== "CallExpression" ||
    init.callee.type !== "Identifier" ||
    init.callee.name !== "require" ||
    state.references.get(init.callee.start)?.resolved ||
    init.arguments.length !== 1 ||
    init.arguments[0].type !== "Literal" ||
    !isViteConfigModule(init.arguments[0].value)
  )
    return;
  if (id.type === "Identifier") state.namespaces.add(at);
  if (id.type !== "ObjectPattern") return;
  const property = id.properties.find(
    (item) =>
      item.type === "Property" && item.value.type === "Identifier" && item.value.name === name,
  );
  const key = property?.type === "Property" ? propertyName(property.key) : null;
  if (key === "defineConfig") state.configHelpers.add(at);
  if (key === "mergeConfig") state.mergeHelpers.add(at);
}

/** Whether `init` is `process.env` or `import.meta.env`. */
function isEnvObject(state: AliasState, init: Node): boolean {
  return (
    init.type === "MemberExpression" &&
    !init.computed &&
    init.property.type === "Identifier" &&
    init.property.name === "env" &&
    ((init.object.type === "Identifier" &&
      state.bindingKeys.get(init.object.start) === "global:process") ||
      (init.object.type === "MetaProperty" &&
        init.object.meta.name === "import" &&
        init.object.property.name === "meta"))
  );
}

/** Records the env key, and its default, that `const { KEY = "x" } = process.env` binds. */
function aliasReadEnvProperty(
  state: AliasState,
  name: string,
  at: number,
  id: NodeOf<"ObjectPattern">,
) {
  const property = id.properties.find((item) => {
    if (item.type !== "Property") return false;
    const binding = item.value.type === "AssignmentPattern" ? item.value.left : item.value;
    return binding.type === "Identifier" && binding.name === name;
  });
  if (property?.type !== "Property") return;
  const key = property.computed ? aliasResolveImmutable(state, property.key) : property.key;
  if (
    (!property.computed && key.type === "Identifier") ||
    (key.type === "Literal" && typeof key.value === "string") ||
    (key.type === "TemplateLiteral" && key.expressions.length === 0)
  ) {
    const ranges: Range[] = [[key.start, key.end]];
    if (property.value.type === "AssignmentPattern")
      ranges.push([property.value.right.start, property.value.right.end]);
    state.initializers.set(at, ranges);
  }
}

function aliasMaterializeObjects(state: AliasState) {
  for (const [start, end] of state.syntheticObjects) aliasAddFragment(state, start, end);
}

function aliasReadSerializationHooks(state: AliasState) {
  for (const object of state.nodesByRange.values()) {
    if (object.type !== "ObjectExpression") continue;
    const hook = aliasReadProperties(state, object, new Set<Node>([object])).findLast(
      (property) => aliasStaticKey(state, property) === "toJSON",
    );
    if (!hook || (hook.kind !== "init" && hook.kind !== "get")) continue;
    const value = aliasResolve(state, hook.value);
    if (!isFunctionNode(value)) continue;
    state.serializationHooks.set(object.start, {
      range: [value.start, value.end],
      prefix: aliasFunctionPrefix(state, value),
      getter: hook.kind === "get",
    });
  }
}

function aliasReadLocalCalls(state: AliasState) {
  for (const call of state.calls)
    if (isFunctionNode(aliasResolve(state, call.callee))) state.localCalls.add(call.start);
}

function aliasReadMemberReturns(state: AliasState) {
  for (const member of state.members) {
    if (state.namespaces.has(member.object.start)) {
      const name = aliasMemberKey(member);
      if (name === "defineConfig") state.configHelpers.add(member.start);
      if (name === "mergeConfig") state.mergeHelpers.add(member.start);
    }
    const value = aliasResolve(state, member);
    if (!isFunctionNode(value)) continue;
    state.memberReturns.set(member.start, {
      range: [value.start, value.end],
      getter: state.getters.has(value),
      prefix: aliasFunctionPrefix(state, value),
    });
  }
}
