import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { isNuxtI18nImport } from "../i18n-imports.js";
import { staticNuxtLocaleKeys } from "../i18n-locales.js";
import { memberName, propertyName, type IndexedScript } from "../vue-api.js";
import {
  type HtmlSource,
  type Unit,
  type Where,
  TRUSTED,
  unknown,
  worst,
  type TracerState,
} from "./state.js";
import { importBinding, moduleVariable, unwrap } from "./syntax.js";
import { FUNCTION_TYPES, LOCALE_WRITES, MAX_STEPS } from "./tables.js";
import { classify, sourceText } from "./values.js";

export function classifyTranslation(
  state: TracerState,
  args: AnyNode[],
  where: Where,
): HtmlSource | undefined {
  const key = unwrap(args[0]);
  const descriptor = state.ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  if (
    key?.type !== "Literal" ||
    typeof key.value !== "string" ||
    !state.ctx.project.nuxt ||
    descriptor?.customBlocks.some((block) => block.type === "i18n")
  )
    return;
  const root = state.ctx.project.root;
  const cacheKey = `vue:static-nuxt-locales:${root}`;
  let keys = state.ctx.cache.get<ReadonlySet<string>>(cacheKey);
  if (!keys) {
    keys = staticNuxtLocaleKeys(state.ctx.fs, root, state.ctx.project.nuxt.appDir);
    state.ctx.cache.set(cacheKey, keys);
  }
  if (!keys.has(key.value)) return;
  let result: HtmlSource =
    (state.sfc && unitHasLocaleWrites(state, state.sfc)) ||
    (where.unit && where.unit !== state.sfc && unitHasLocaleWrites(state, where.unit))
      ? unknown("a locale message that may be replaced at runtime")
      : TRUSTED;
  for (const arg of args.slice(1)) result = worst(result, translationParameter(state, arg, where));
  return result;
}

function unitHasLocaleWrites(state: TracerState, unit: Unit): boolean {
  const { script } = unit;
  return hasLocaleWrites(script, (receiver) =>
    isIndependentLocalComposer(receiver, script, (callee) =>
      isVerifiedI18nFactory(state, callee, script),
    ),
  );
}

function isVerifiedI18nFactory(
  state: TracerState,
  callee: AnyNode,
  script: IndexedScript,
): boolean {
  callee = unwrap(callee);
  if (callee?.type !== "Identifier") return false;
  const variable = script.references.get(callee)?.resolved;
  const definition = variable?.defs[0];
  let name = callee.name;
  if (variable) {
    if (definition?.type !== "ImportBinding") return false;
    const { source, imported } = importBinding(definition);
    if (source === "vue-i18n") return imported === "useI18n";
    if (source !== "#imports") return false;
    name = imported;
  }
  const nuxt = state.ctx.project.nuxt;
  if (!variable && !nuxt?.autoImportEnabled) return false;
  return isNuxtI18nImport(nuxt, name);
}

function translationParameter(state: TracerState, node: AnyNode, where: Where): HtmlSource {
  if (++state.steps > MAX_STEPS) return unknown("a translation parameter Doctor stopped tracing");
  node = unwrap(node);
  if (node?.type === "Literal") return TRUSTED;
  if (node?.type === "ConditionalExpression")
    return worst(
      translationParameter(state, node.consequent, where),
      translationParameter(state, node.alternate, where),
    );
  if (node?.type === "CallExpression" && node.callee?.type === "Identifier") {
    const name = node.callee.name;
    const variable = where.template
      ? !where.template.has(name) && state.sfc && moduleVariable(state.sfc, name)
      : where.unit?.script.references.get(node.callee)?.resolved;
    if (
      (name === "$t" &&
        !variable &&
        where.template &&
        !where.template.has(name) &&
        !state.props.has(name)) ||
      (variable && where.unit && isI18nComposerTranslation(variable, where.unit))
    ) {
      const translation = classifyTranslation(state, node.arguments, where);
      if (translation) return translation;
    }
  }
  const values: AnyNode[] | undefined =
    node?.type === "ArrayExpression"
      ? node.elements
      : node?.type === "ObjectExpression" &&
          node.properties.every(
            (prop: AnyNode) =>
              prop.type === "Property" && !prop.computed && !prop.method && prop.kind === "init",
          )
        ? node.properties.map((prop: AnyNode) => prop.value)
        : undefined;
  if (values) {
    let result: HtmlSource = TRUSTED;
    for (const value of values) result = worst(result, translationParameter(state, value, where));
    return result;
  }
  const source = classify(state, node, [], where);
  return source.trust === "untrusted"
    ? source
    : unknown(`the translation parameter \`${sourceText(state, node, where)}\``);
}

function hasLocaleWrites(
  script: IndexedScript,
  isIndependentComposer: (node: AnyNode) => boolean,
): boolean {
  const isGlobalLocaleWriteMember = (member: AnyNode) =>
    LOCALE_WRITES.has(memberName(member) ?? "") && !isIndependentComposer(member.object);
  return script.nodes("CallExpression").some((call) => {
    const callee = unwrap(call.callee);
    if (callee?.type === "MemberExpression") return isGlobalLocaleWriteMember(callee);
    if (callee?.type !== "Identifier") return false;
    const variable = script.references.get(callee)?.resolved;
    const definition = variable?.defs[0];
    const namedWrite = LOCALE_WRITES.has(callee.name);
    const reassigned = variable?.references.some((ref) => !ref.init && ref.isWrite());
    if (definition?.type === "FunctionName") return namedWrite && !!reassigned;
    if (definition?.type !== "Variable") return namedWrite;
    const init = unwrap(definition.node.init);
    if (definition.node.id.type === "ObjectPattern") {
      const property = script.parent(definition.name);
      if (
        property?.type === "Property" &&
        (!property.computed || property.key.type === "Literal") &&
        LOCALE_WRITES.has(propertyName(property.key) ?? "")
      ) {
        return !!reassigned || !isIndependentComposer(init);
      }
    } else if (definition.node.id.type === "Identifier") {
      if (FUNCTION_TYPES.has(init?.type) && !reassigned) return false;
      if (LOCALE_WRITES.has(memberName(init) ?? ""))
        return !!reassigned || isGlobalLocaleWriteMember(init);
    }
    return namedWrite;
  });
}

function isIndependentLocalComposer(
  node: AnyNode,
  script: IndexedScript,
  isVerifiedFactory: (callee: AnyNode) => boolean,
): boolean {
  const seen = new Set<ScopeVariable>();
  node = unwrap(node);
  while (node?.type === "Identifier") {
    const variable = script.references.get(node)?.resolved;
    const definition = variable?.defs[0];
    if (
      !variable ||
      seen.has(variable) ||
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id.type !== "Identifier"
    )
      return false;
    seen.add(variable);
    node = unwrap(definition.node.init);
  }
  if (
    node?.type !== "CallExpression" ||
    !isVerifiedFactory(node.callee) ||
    !hasIndependentI18nOptions(node.arguments[0], true)
  )
    return false;

  return !script
    .nodes("CallExpression")
    .some(
      (call) =>
        call !== node &&
        call.arguments.length > 0 &&
        (isVerifiedFactory(call.callee) || isUseI18n(call.callee, script)) &&
        !hasIndependentI18nOptions(call.arguments[0], false),
    );
}

function hasIndependentI18nOptions(node: AnyNode, requireLocal: boolean): boolean {
  const options = unwrap(node);
  if (options?.type !== "ObjectExpression") return false;
  let scope: AnyNode;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") return false;
    const name = propertyName(property.key);
    if (name === "useScope") scope = unwrap(property.value);
    else if (name !== "messages" || !isFreshLocaleResource(property.value)) return false;
  }
  return !requireLocal || (scope?.type === "Literal" && scope.value === "local");
}

function isFreshLocaleResource(node: AnyNode): boolean {
  node = unwrap(node);
  if (node?.type === "Literal") return true;
  if (node?.type === "ArrayExpression")
    return node.elements.every(
      (element: AnyNode) => element == null || isFreshLocaleResource(element),
    );
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (property: AnyNode) =>
        property.type === "Property" &&
        !property.computed &&
        property.kind === "init" &&
        propertyName(property.key) !== "__proto__" &&
        isFreshLocaleResource(property.value),
    )
  );
}

export function isI18nComposerTranslation(variable: ScopeVariable, unit: Unit): boolean {
  const definition = variable.defs[0];
  if (
    definition?.type !== "Variable" ||
    definition.parent.kind !== "const" ||
    definition.node.id.type !== "ObjectPattern" ||
    variable.references.some((reference) => !reference.init && reference.isWrite())
  )
    return false;
  const property = unit.script.parent(definition.name);
  if (property?.type !== "Property" || property.computed || propertyName(property.key) !== "t")
    return false;
  const init = unwrap(definition.node.init);
  return (
    init?.type === "CallExpression" && !init.arguments.length && isUseI18n(init.callee, unit.script)
  );
}

function isUseI18n(callee: AnyNode, script: IndexedScript): boolean {
  callee = unwrap(callee);
  if (callee?.type !== "Identifier") return false;
  const factory = script.references.get(callee)?.resolved;
  if (!factory) return callee.name === "useI18n";
  const factoryDefinition = factory.defs[0];
  if (factoryDefinition?.type !== "ImportBinding") return false;
  const { source, imported } = importBinding(factoryDefinition);
  return imported === "useI18n" && (source === "vue-i18n" || source === "#imports");
}
