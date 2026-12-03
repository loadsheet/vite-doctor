import { parseScriptScope, type ScriptScope } from "../../../../../core/internal/script-scope.js";
import { propertyName, type AnyNode } from "../../shared.js";
import { VITE_CONFIG_MODULES, type AliasState } from "./state.js";
import { aliasResolveImmutable, aliasArrayElementsAt, aliasCollectMutations } from "./mutations.js";
import {
  aliasCollect,
  aliasObjectValueAt,
  aliasStaticKey,
  aliasResolve,
  aliasReadProperties,
} from "./resolve.js";

export function readAliasInitializers(source: string) {
  let parsed: ScriptScope;
  try {
    parsed = parseScriptScope(source, { sourceType: "module" });
  } catch {
    return {
      initializers: new Map<number, [number, number][]>(),
      bindingKeys: new Map<number, string>(),
      serializationHooks: new Map<
        number,
        { range: [number, number]; prefix: string; getter?: boolean }
      >(),
      memberReturns: new Map<
        number,
        { range: [number, number]; getter: boolean; prefix: string }
      >(),
      configHelpers: new Set<number>(),
      mergeHelpers: new Set<number>(),
      shadowedPromises: new Set<number>(),
      localCalls: new Set<number>(),
      source,
    };
  }
  const { scopeManager } = parsed;
  const state: AliasState = {
    source,
    parsed,
    references: new Map(
      scopeManager.scopes.flatMap((scope) =>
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
  aliasCollectMutations(state, parsed.ast);
  aliasReadBindingKeys(state);
  aliasReadReferences(state);
  aliasCollect(state, parsed.ast);
  aliasMaterializeObjects(state);
  for (const reference of state.references.values()) aliasResolve(state, reference.identifier);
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
          ? `binding:${reference.resolved.identifiers[0]?.range[0]}`
          : `global:${reference.identifier.name}`,
      );
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        ["node:process", "process"].includes(definition.parent.source.value as string) &&
        (["ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(definition.node.type) ||
          (definition.node.type === "ImportSpecifier" &&
            propertyName(definition.node.imported) === "default"))
      )
        state.bindingKeys.set(reference.identifier.range[0], "global:process");
    }
  }
}

function aliasReadReferences(state: AliasState) {
  for (const scope of state.parsed.scopeManager.scopes) {
    for (const reference of scope.references) {
      const definition = reference.resolved?.defs[0];
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        VITE_CONFIG_MODULES.includes(definition.parent.source.value as string) &&
        definition.node.type === "ImportNamespaceSpecifier"
      )
        state.namespaces.add(reference.identifier.range[0]);
      if (reference.identifier.name === "Promise" && definition)
        state.shadowedPromises.add(reference.identifier.range[0]);
      if (
        definition?.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        VITE_CONFIG_MODULES.includes(definition.parent.source.value as string) &&
        definition.node.type === "ImportSpecifier" &&
        ["defineConfig", "mergeConfig"].includes(propertyName(definition.node.imported) ?? "")
      )
        (propertyName(definition.node.imported) === "mergeConfig"
          ? state.mergeHelpers
          : state.configHelpers
        ).add(reference.identifier.range[0]);
      if (
        reference.resolved?.defs.length === 1 &&
        definition?.type === "FunctionName" &&
        definition.node.type === "FunctionDeclaration" &&
        !reference.resolved.references.some((item) => item.isWrite())
      ) {
        state.initializers.set(reference.identifier.range[0], [definition.node.range]);
        continue;
      }
      if (
        reference.resolved?.defs.length !== 1 ||
        definition?.type !== "Variable" ||
        definition.parent.kind !== "const" ||
        !definition.node.init
      )
        continue;
      const { id } = definition.node;
      const init =
        id.type === "ObjectPattern"
          ? aliasResolveImmutable(state, definition.node.init)
          : definition.node.init;
      if (
        init.type === "CallExpression" &&
        init.callee.type === "Identifier" &&
        init.callee.name === "require" &&
        !state.references.get(init.callee.range[0])?.resolved &&
        init.arguments.length === 1 &&
        init.arguments[0]?.type === "Literal" &&
        VITE_CONFIG_MODULES.includes(init.arguments[0].value as string)
      ) {
        if (id.type === "Identifier") state.namespaces.add(reference.identifier.range[0]);
        if (id.type === "ObjectPattern") {
          const property = id.properties.find(
            (item) =>
              item.type === "Property" &&
              item.value.type === "Identifier" &&
              item.value.name === reference.identifier.name,
          );
          const name = property?.type === "Property" ? propertyName(property.key) : null;
          if (name === "defineConfig") state.configHelpers.add(reference.identifier.range[0]);
          if (name === "mergeConfig") state.mergeHelpers.add(reference.identifier.range[0]);
        }
      }
      const projectedArray =
        id.type === "Identifier"
          ? undefined
          : aliasArrayElementsAt(
              state,
              aliasResolveImmutable(state, reference.identifier),
              reference.identifier.range[0],
            );
      if (id.type === "Identifier") {
        const effective = aliasArrayElementsAt(
          state,
          aliasResolveImmutable(state, init),
          reference.identifier.range[0],
        );
        if (effective === undefined)
          state.initializers.set(reference.identifier.range[0], [
            aliasObjectValueAt(
              state,
              aliasResolveImmutable(state, init),
              reference.identifier.range[0],
            ) ?? init.range,
          ]);
        else if (effective) state.initializers.set(reference.identifier.range[0], effective);
      } else if (projectedArray) {
        state.initializers.set(reference.identifier.range[0], projectedArray);
      } else if (
        id.type === "ObjectPattern" &&
        init.type === "MemberExpression" &&
        !init.computed &&
        init.property.type === "Identifier" &&
        init.property.name === "env" &&
        ((init.object.type === "Identifier" &&
          state.bindingKeys.get(init.object.range[0]) === "global:process") ||
          (init.object.type === "MetaProperty" &&
            init.object.meta.name === "import" &&
            init.object.property.name === "meta"))
      ) {
        const property = id.properties.find((property) => {
          if (property.type !== "Property") return false;
          const binding =
            property.value.type === "AssignmentPattern" ? property.value.left : property.value;
          return binding.type === "Identifier" && binding.name === reference.identifier.name;
        });
        const key =
          property?.type === "Property"
            ? property.computed
              ? aliasResolveImmutable(state, property.key)
              : property.key
            : undefined;
        if (
          property?.type === "Property" &&
          key &&
          ((!property.computed && key.type === "Identifier") ||
            (key.type === "Literal" && typeof key.value === "string") ||
            (key.type === "TemplateLiteral" && key.expressions.length === 0))
        ) {
          const ranges = [key.range];
          if (property.value.type === "AssignmentPattern") {
            ranges.push(property.value.right.range);
          }
          state.initializers.set(reference.identifier.range[0], ranges);
        }
      }
    }
  }
}

function aliasMaterializeObjects(state: AliasState) {
  for (const [start, end] of state.syntheticObjects) {
    const expression = parseScriptScope(`(${state.source.slice(start, end)})`).ast
      .body[0] as AnyNode;
    const move = (node: AnyNode) => {
      if (!node || typeof node !== "object") return;
      node.range = [node.range[0] + start - 1, node.range[1] + start - 1];
      state.nodesByRange.set(node.range.join(":"), node);
      for (const key of state.parsed.visitorKeys[node.type] ?? []) {
        const child = node[key];
        if (Array.isArray(child)) child.forEach(move);
        else if (child) move(child);
      }
    };
    move(expression.expression);
  }
}

function aliasReadSerializationHooks(state: AliasState) {
  for (const object of state.nodesByRange.values()) {
    if (object.type !== "ObjectExpression") continue;
    const hook = aliasReadProperties(state, object, new Set([object])).findLast(
      (property) => property.type === "Property" && aliasStaticKey(state, property) === "toJSON",
    );
    const value = hook && ["init", "get"].includes(hook.kind) && aliasResolve(state, hook.value);
    if (
      !value ||
      !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(value.type)
    )
      continue;
    const prefix =
      value.type === "FunctionExpression" && state.source[value.range[0]] === "("
        ? `${value.async ? "async " : ""}function${value.generator ? "*" : ""}`
        : "";
    state.serializationHooks.set(object.range[0], {
      range: value.range,
      prefix,
      getter: hook.kind === "get",
    });
  }
}

function aliasReadLocalCalls(state: AliasState) {
  for (const call of state.calls) {
    const callee = aliasResolve(state, call.callee);
    if (
      ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
        callee?.type,
      )
    )
      state.localCalls.add(call.range[0]);
  }
}

function aliasReadMemberReturns(state: AliasState) {
  for (const member of state.members) {
    if (state.namespaces.has(member.object.range[0])) {
      const name = member.computed ? member.property.value : member.property.name;
      if (name === "defineConfig") state.configHelpers.add(member.range[0]);
      if (name === "mergeConfig") state.mergeHelpers.add(member.range[0]);
    }
    const value = aliasResolve(state, member);
    if (
      !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
        value?.type,
      )
    )
      continue;
    // Method ranges omit the function keyword; restore it for expression parsing.
    const prefix =
      value.type === "FunctionExpression" && state.source[value.range[0]] === "("
        ? `${value.async ? "async " : ""}function${value.generator ? "*" : ""}`
        : "";
    state.memberReturns.set(member.range[0], {
      range: value.range,
      getter: state.getters.has(value),
      prefix,
    });
  }
}
