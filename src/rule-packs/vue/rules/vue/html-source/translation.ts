import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Argument, ObjectProperty } from "oxc-parser";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { isFunctionNode, type Node, type NodeOf } from "../../../../../core/ast.js";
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
import { resolveTracedName } from "./calls.js";
import { declaratorOf, importOfVariable, unwrapValue } from "./syntax.js";
import { LOCALE_WRITES, MAX_STEPS } from "./tables.js";
import { classify, sourceText } from "./values.js";

export function classifyTranslation(
  state: TracerState,
  args: Argument[],
  where: Where,
): HtmlSource | undefined {
  const key = unwrapValue(args.at(0));
  // Boundary: SfcHandle types the descriptor as unknown; it is the @vue/compiler-sfc descriptor.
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

function isVerifiedI18nFactory(state: TracerState, input: Node, script: IndexedScript): boolean {
  const callee = unwrapValue(input);
  if (callee.type !== "Identifier") return false;
  const variable = script.references.get(callee)?.resolved;
  let name = callee.name;
  if (variable) {
    const binding = importOfVariable(variable);
    if (!binding) return false;
    if (binding.source === "vue-i18n") return binding.imported === "useI18n";
    if (binding.source !== "#imports") return false;
    name = binding.imported;
  }
  const nuxt = state.ctx.project.nuxt;
  if (!variable && !nuxt?.autoImportEnabled) return false;
  return isNuxtI18nImport(nuxt, name);
}

function translationParameter(state: TracerState, input: Node | null, where: Where): HtmlSource {
  if (++state.steps > MAX_STEPS) return unknown("a translation parameter Doctor stopped tracing");
  const node = unwrapValue(input);
  // An array hole holds no value.
  if (!node || node.type === "Literal") return TRUSTED;
  if (node.type === "ConditionalExpression")
    return worst(
      translationParameter(state, node.consequent, where),
      translationParameter(state, node.alternate, where),
    );
  if (node.type === "CallExpression" && node.callee.type === "Identifier") {
    const callee = node.callee;
    const local = where.template?.has(callee.name) === true;
    const variable = local ? undefined : resolveTracedName(state, callee, where);
    if (
      (callee.name === "$t" &&
        !variable &&
        where.template &&
        !local &&
        !state.props.has(callee.name)) ||
      (variable && where.unit && isI18nComposerTranslation(variable, where.unit))
    ) {
      const translation = classifyTranslation(state, node.arguments, where);
      if (translation) return translation;
    }
  }
  const values = translationValues(node);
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

/** The values of an array, or of an object of plain `key: value` properties. */
function translationValues(node: Node): (Node | null)[] | undefined {
  if (node.type === "ArrayExpression") return node.elements;
  if (node.type !== "ObjectExpression") return undefined;
  const plain = node.properties.filter(
    (prop): prop is ObjectProperty =>
      prop.type === "Property" && !prop.computed && !prop.method && prop.kind === "init",
  );
  return plain.length === node.properties.length ? plain.map((prop) => prop.value) : undefined;
}

function hasLocaleWrites(
  script: IndexedScript,
  isIndependentComposer: (node: Node | null | undefined) => boolean,
): boolean {
  const isGlobalLocaleWriteMember = (member: NodeOf<"MemberExpression">) =>
    LOCALE_WRITES.has(memberName(member) ?? "") && !isIndependentComposer(member.object);
  return script.nodes("CallExpression").some((call) => {
    const callee = unwrapValue(call.callee);
    if (callee.type === "MemberExpression") return isGlobalLocaleWriteMember(callee);
    if (callee.type !== "Identifier") return false;
    const variable = script.references.get(callee)?.resolved;
    const definition = variable?.defs.at(0);
    const namedWrite = LOCALE_WRITES.has(callee.name);
    const reassigned = variable?.references.some((ref) => !ref.init && ref.isWrite());
    if (definition?.type === "FunctionName") return namedWrite && !!reassigned;
    if (definition?.type !== "Variable") return namedWrite;
    const declarator = declaratorOf(definition);
    const init = unwrapValue(declarator.init);
    if (declarator.id.type === "ObjectPattern") {
      const property = script.parent(definition.name);
      if (
        property?.type === "Property" &&
        (!property.computed || property.key.type === "Literal") &&
        LOCALE_WRITES.has(propertyName(property.key) ?? "")
      ) {
        return !!reassigned || !isIndependentComposer(init);
      }
    } else if (declarator.id.type === "Identifier") {
      if (isFunctionNode(init) && !reassigned) return false;
      if (init?.type === "MemberExpression" && LOCALE_WRITES.has(memberName(init) ?? ""))
        return !!reassigned || isGlobalLocaleWriteMember(init);
    }
    return namedWrite;
  });
}

function isIndependentLocalComposer(
  input: Node | null | undefined,
  script: IndexedScript,
  isVerifiedFactory: (callee: Node) => boolean,
): boolean {
  const seen = new Set<ScopeVariable>();
  let node = unwrapValue(input);
  while (node?.type === "Identifier") {
    const variable = script.references.get(node)?.resolved;
    const definition = variable?.defs.at(0);
    if (
      !variable ||
      seen.has(variable) ||
      definition?.type !== "Variable" ||
      definition.parent.kind !== "const" ||
      definition.node.id.type !== "Identifier"
    )
      return false;
    seen.add(variable);
    node = unwrapValue(declaratorOf(definition).init);
  }
  if (
    node?.type !== "CallExpression" ||
    !isVerifiedFactory(node.callee) ||
    !hasIndependentI18nOptions(node.arguments.at(0), true)
  )
    return false;
  const factoryCall = node;
  return !script
    .nodes("CallExpression")
    .some(
      (call) =>
        call !== factoryCall &&
        call.arguments.length > 0 &&
        (isVerifiedFactory(call.callee) || isUseI18n(call.callee, script)) &&
        !hasIndependentI18nOptions(call.arguments.at(0), false),
    );
}

function hasIndependentI18nOptions(node: Node | undefined, requireLocal: boolean): boolean {
  const options = unwrapValue(node);
  if (options?.type !== "ObjectExpression") return false;
  let scope: Node | undefined;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") return false;
    const name = propertyName(property.key);
    if (name === "useScope") scope = unwrapValue(property.value);
    else if (name !== "messages" || !isFreshLocaleResource(property.value)) return false;
  }
  return !requireLocal || (scope?.type === "Literal" && scope.value === "local");
}

function isFreshLocaleResource(input: Node): boolean {
  const node = unwrapValue(input);
  if (node.type === "Literal") return true;
  if (node.type === "ArrayExpression")
    return node.elements.every((element) => element === null || isFreshLocaleResource(element));
  return (
    node.type === "ObjectExpression" &&
    node.properties.every(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        property.kind === "init" &&
        propertyName(property.key) !== "__proto__" &&
        isFreshLocaleResource(property.value),
    )
  );
}

export function isI18nComposerTranslation(variable: ScopeVariable, unit: Unit): boolean {
  const definition = variable.defs.at(0);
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
  const init = unwrapValue(declaratorOf(definition).init);
  return (
    init?.type === "CallExpression" && !init.arguments.length && isUseI18n(init.callee, unit.script)
  );
}

function isUseI18n(input: Node, script: IndexedScript): boolean {
  const callee = unwrapValue(input);
  if (callee.type !== "Identifier") return false;
  const factory = script.references.get(callee)?.resolved;
  if (!factory) return callee.name === "useI18n";
  const binding = importOfVariable(factory);
  return (
    binding?.imported === "useI18n" &&
    (binding.source === "vue-i18n" || binding.source === "#imports")
  );
}
