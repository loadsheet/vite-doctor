import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { memberName, propertyName, vueApiCall } from "../vue-api.js";
import { autoImport, viteAlias, resolveModule, loadUnit, exportedBinding } from "./modules.js";
import {
  type HtmlSource,
  type Unit,
  type Where,
  TRUSTED,
  TEXT,
  untrusted,
  unknown,
  worst,
  withoutEscape,
  isText,
  compose,
  type TracerState,
} from "./state.js";
import {
  importBinding,
  moduleVariable,
  isLocalSpecifier,
  escapesMarkup,
  unwrap,
  literalString,
  isAppPath,
  hasFixedFetchOptions,
  collectionElementPath,
} from "./syntax.js";
import {
  UNTRUSTED_CALLS,
  APP_FETCH_CALLS,
  ASYNC_DATA,
  PACKAGE_CALLS,
  DOMPURIFY,
  MARKED_METHODS,
  MARKDOWN_IT_METHODS,
  STRING_METHODS,
  ARGUMENT_METHODS,
  TEXT_PRESERVING_METHODS,
  ARRAY_PASSTHROUGH,
  PASS_GLOBALS,
  SAFE_GLOBALS,
  REACTIVE_CALLS,
  UNWRAP_CALLS,
  FUNCTION_TYPES,
  MAX_STEPS,
} from "./tables.js";
import { classifyTranslation, isI18nComposerTranslation } from "./translation.js";
import { classify, classifyAll, returns, sourceText } from "./values.js";

export function classifyCall(
  state: TracerState,
  node: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const callee = unwrap(node.callee);
  const args: AnyNode[] = node.arguments;
  if (callee.type === "Identifier") return callName(state, callee, args, path, where);
  if (callee.type !== "MemberExpression")
    return unknown(`the result of \`${sourceText(state, node, where)}\``);
  const method = memberName(callee) ?? "";
  const object = unwrap(callee.object);
  const binding = object.type === "Identifier" ? importOf(state, object, where) : undefined;
  const alias = binding && viteAlias(state, binding.source);
  if (binding && alias) {
    if (alias.path && binding.imported === "*" && where.unit)
      return callImport(state, binding.source, method, args, path, where, where.unit.file);
    return unknown(`the result of \`${sourceText(state, callee, where)}()\``);
  }
  if (method === "codeToHtml" && isShiki(state, object, where)) return TRUSTED;
  const imported = binding;
  if (
    method === "escape" &&
    imported &&
    (imported.imported === "*" ||
      (imported.imported === "default" && /^lodash(?:-es)?$/.test(imported.source))) &&
    PACKAGE_CALLS.some((call) => call.name === method && call.source.test(imported.source))
  )
    return TRUSTED;
  if (method === "sanitize") {
    if (imported && DOMPURIFY.test(imported.source)) return TRUSTED;
    if (
      !imported &&
      object.type === "Identifier" &&
      object.name === "DOMPurify" &&
      !resolves(state, object, where)
    )
      return TRUSTED;
  }
  if (imported?.source === "marked" && MARKED_METHODS.has(method))
    return rendered(state, args[0], "marked", where);
  if (MARKDOWN_IT_METHODS.has(method)) {
    const mode = markdownMode(state, object, where);
    if (mode === "safe") return TRUSTED;
    if (mode === "html") return rendered(state, args[0], "markdown-it", where);
    if (mode === "unknown") return unknown("a customized markdown-it renderer");
  }
  if (method === "then" && FUNCTION_TYPES.has(unwrap(args[0])?.type))
    return returns(state, args[0], path, where);
  if (STRING_METHODS.has(method)) {
    const receiver = classify(state, object, [], where);
    if ((method === "replace" || method === "replaceAll") && escapesMarkup(args)) {
      return receiver.trust === "trusted" ? TEXT : { ...receiver, escaped: "text" };
    }
    if (method === "concat" || method === "join") {
      return compose(receiver, classifyAll(state, args, [], where, { composed: true }));
    }
    if (isText(receiver)) {
      if (TEXT_PRESERVING_METHODS.has(method)) return receiver;
      if (method === "replace" || method === "replaceAll") {
        const search = unwrap(args[0]);
        const replacement = unwrap(args[1]);
        if (
          search?.type === "Literal" &&
          replacement?.type === "Literal" &&
          typeof replacement.value === "string"
        ) {
          if (!replacement.value.includes("<")) return receiver;
          if (
            receiver.trust !== "trusted" &&
            /^<(code|strong|em|b|i|span)>\$[1-9]<\/\1>$/.test(replacement.value)
          ) {
            return { ...receiver, escaped: "fragment" };
          }
        }
      }
    }
    const source = withoutEscape(receiver);
    return ARGUMENT_METHODS.has(method)
      ? worst(source, withoutEscape(classifyAll(state, args, [], where)))
      : source;
  }
  if (ARRAY_PASSTHROUGH.has(method)) return classify(state, object, path, where);
  if ((method === "map" || method === "flatMap") && FUNCTION_TYPES.has(unwrap(args[0])?.type))
    return returns(state, args[0], collectionElementPath(path), where);
  if (object.type === "Identifier" && object.name === "JSON" && !resolves(state, object, where))
    return method === "stringify" ? classify(state, args[0], [], where) : unknown("`JSON.parse()`");
  const receiver = classify(state, object, [], where);
  if (receiver.trust === "untrusted") return receiver;
  return unknown(`the result of \`${sourceText(state, callee, where)}()\``);
}

function callName(
  state: TracerState,
  callee: AnyNode,
  args: AnyNode[],
  path: string[],
  where: Where,
): HtmlSource {
  const name: string = callee.name;
  let variable: ScopeVariable | undefined;
  if (where.template) {
    if (where.template.has(name)) return unknown(`the result of \`${name}()\``);
    variable = (state.sfc && moduleVariable(state.sfc, name)) || undefined;
  } else {
    variable = where.unit?.script.references.get(callee)?.resolved ?? undefined;
    const unit = where.unit;
    if (unit && vueApiCall(unit.script, callee, UNWRAP_CALLS))
      return classify(state, args[0], [], where);
    if (unit && vueApiCall(unit.script, callee, REACTIVE_CALLS))
      return classify(state, args[0], path, where);
  }
  if (!variable) return callGlobal(state, name, args, path, where);
  return callVariable(state, variable, args, path, where, where.unit!);
}

function callVariable(
  state: TracerState,
  variable: ScopeVariable,
  args: AnyNode[],
  path: string[],
  caller: Where,
  unit: Unit,
): HtmlSource {
  const definition = variable.defs[0] as AnyNode;
  if (variable.references.some((reference) => !reference.init && reference.isWrite()))
    return unknown(`a reassigned callable \`${variable.name}\``);
  if (definition?.type === "ImportBinding") {
    const { source, imported } = importBinding(definition);
    return callImport(state, source, imported, args, path, caller, unit.file);
  }
  if (definition?.type === "FunctionName")
    return callFunction(state, definition.node, args, path, caller, unit);
  if (definition?.type === "Variable" && FUNCTION_TYPES.has(unwrap(definition.node.init)?.type))
    return callFunction(state, unwrap(definition.node.init), args, path, caller, unit);
  if (isI18nComposerTranslation(variable, unit)) {
    const translation = classifyTranslation(state, args, caller);
    if (translation) return translation;
  }
  return unknown(`the result of \`${variable.name}()\``);
}

function callFunction(
  state: TracerState,
  fn: AnyNode,
  args: AnyNode[],
  path: string[],
  caller: Where,
  unit: Unit,
): HtmlSource {
  if (state.active.has(fn)) return TRUSTED;
  state.active.add(fn);
  try {
    const params = new Map<ScopeVariable, (path: string[]) => HtmlSource>();
    const declared = unit.script.scopeManager.getDeclaredVariables(fn);
    fn.params.forEach((param: AnyNode, index: number) => {
      const id = param.type === "AssignmentPattern" ? param.left : param;
      if (id.type !== "Identifier") return;
      const variable = declared.find((candidate) => candidate.identifiers.includes(id));
      if (!variable) return;
      const arg = args[index];
      params.set(variable, (selected) =>
        arg
          ? arg.type === "SpreadElement"
            ? unknown(`a spread argument of \`${sourceText(state, arg.argument, caller)}\``)
            : classify(state, arg, selected, caller)
          : param.type === "AssignmentPattern"
            ? classify(state, param.right, selected, { unit })
            : TRUSTED,
      );
    });
    return returns(state, fn, path, { unit, params });
  } finally {
    state.active.delete(fn);
  }
}

function callImport(
  state: TracerState,
  source: string,
  imported: string,
  args: AnyNode[],
  path: string[],
  caller: Where,
  from: string,
): HtmlSource {
  const unresolved = unknown(`the result of \`${imported}()\` from \`${source}\``);
  if (++state.steps > MAX_STEPS) return unresolved;
  if (!viteAlias(state, source) && !isLocalSpecifier(source)) {
    const known = PACKAGE_CALLS.find((call) => call.name === imported && call.source.test(source));
    if (known?.effect === "trusted") return TRUSTED;
    if (known?.effect === "markdown") return rendered(state, args[0], known.label!, caller);
    if (UNTRUSTED_CALLS.has(imported)) return untrustedCall(state, imported, args);
    if (ASYNC_DATA.has(imported)) return asyncData(state, args, caller);
  }
  const file = resolveModule(state, from, source);
  const unit = file && loadUnit(state, file);
  if (unit) {
    const target = exportedBinding(state, unit, imported);
    if (target && "variable" in target)
      return callVariable(state, target.variable, args, path, caller, unit);
    if (target && "source" in target)
      return callImport(state, target.source, target.imported, args, path, caller, unit.file);
    if (target) return callFunction(state, target.node, args, path, caller, unit);
  }
  return unresolved;
}

function callGlobal(
  state: TracerState,
  name: string,
  args: AnyNode[],
  path: string[],
  where: Where,
): HtmlSource {
  if (name === "$t" && where.template && !state.props.has(name)) {
    const translation = classifyTranslation(state, args, where);
    if (translation) return translation;
  }
  if (UNTRUSTED_CALLS.has(name)) return untrustedCall(state, name, args);
  if (ASYNC_DATA.has(name)) return asyncData(state, args, where);
  if (PASS_GLOBALS.has(name)) {
    const source = classify(state, args[0], [], where);
    return name === "String" ? source : withoutEscape(source);
  }
  if (SAFE_GLOBALS.has(name)) return TRUSTED;
  const target = autoImport(state, name);
  if (target)
    return callImport(state, target.source, target.imported, args, path, where, target.from);
  return unknown(`the result of \`${name}()\`, which Doctor could not resolve`);
}

/**
 * Without a request or response override, a fixed same-app fetch has an unknown response source.
 */
function untrustedCall(state: TracerState, name: string, args: AnyNode[]): HtmlSource {
  if (APP_FETCH_CALLS.has(name) && args.length <= 2) {
    const path = literalString(args[0]);
    if (isAppPath(path) && (!args[1] || hasFixedFetchOptions(unwrap(args[1]))))
      return unknown(`the response of \`${name}("${path}")\` from the app's own API`);
  }
  return untrusted(`\`${name}()\``);
}

function asyncData(state: TracerState, args: AnyNode[], where: Where): HtmlSource {
  const handler = args.find((arg) => FUNCTION_TYPES.has(unwrap(arg)?.type));
  return handler ? returns(state, handler, [], where) : unknown("an `useAsyncData()` handler");
}

function rendered(state: TracerState, input: AnyNode, renderer: string, where: Where): HtmlSource {
  const result = input ? classify(state, input, [], where) : TRUSTED;
  return result.trust === "trusted"
    ? withoutEscape(result)
    : { ...withoutEscape(result), via: result.via ?? renderer };
}

/** The module an identifier was imported from, when the identifier is an import binding. */
function importOf(state: TracerState, node: AnyNode, where: Where) {
  const variable = where.template
    ? state.sfc && moduleVariable(state.sfc, node.name)
    : where.unit?.script.references.get(node)?.resolved;
  const definition = variable?.defs[0] as AnyNode;
  return definition?.type === "ImportBinding" ? importBinding(definition) : undefined;
}

function resolves(state: TracerState, node: AnyNode, where: Where): boolean {
  return where.template
    ? !!state.sfc && !!moduleVariable(state.sfc, node.name)
    : !!where.unit?.script.references.get(node)?.resolved;
}

function isShiki(
  state: TracerState,
  node: AnyNode,
  where: Where,
  seen = new Set<unknown>(),
): boolean {
  node = unwrap(node);
  if (node?.type === "AwaitExpression") return isShiki(state, node.argument, where, seen);
  if (node?.type === "CallExpression") {
    const factory = unwrap(node.callee);
    const origin = factory?.type === "Identifier" ? importOf(state, factory, where) : undefined;
    return (
      !!origin &&
      !viteAlias(state, origin.source) &&
      /^(?:shiki(?:\/|$)|@shikijs\/)/.test(origin.source) &&
      new Set(["createHighlighter", "createHighlighterCore", "getHighlighter"]).has(origin.imported)
    );
  }
  if (node?.type !== "Identifier") return false;
  const variable = where.template
    ? state.sfc && moduleVariable(state.sfc, node.name)
    : where.unit?.script.references.get(node)?.resolved;
  if (!variable || seen.has(variable)) return false;
  seen.add(variable);
  if (variable.references.some((reference) => !reference.init && reference.isWrite())) return false;
  const definition = variable.defs[0] as AnyNode;
  return definition?.type === "Variable" && isShiki(state, definition.node.init, where, seen);
}

function markdownMode(
  state: TracerState,
  node: AnyNode,
  where: Where,
): "safe" | "html" | "unknown" | null {
  if (node.type !== "Identifier") return null;
  const variable = where.template
    ? state.sfc && moduleVariable(state.sfc, node.name)
    : where.unit?.script.references.get(node)?.resolved;
  const definition = variable?.defs[0] as AnyNode;
  if (definition?.type !== "Variable") return null;
  const init = unwrap(definition.node.init);
  if (init?.type !== "NewExpression" && init?.type !== "CallExpression") return null;
  const factory = unwrap(init.callee);
  if (factory?.type !== "Identifier") return null;
  const unit = where.template ? state.sfc : where.unit;
  const origin = unit?.script.references.get(factory)?.resolved?.defs[0] as AnyNode;
  if (
    origin?.type !== "ImportBinding" ||
    importBinding(origin).source !== "markdown-it" ||
    viteAlias(state, "markdown-it")
  )
    return null;
  for (const reference of variable!.references) {
    if (reference.init) continue;
    const member = unit!.script.parent(reference.identifier);
    const call = unit!.script.parent(member);
    if (
      reference.isWrite() ||
      member?.type !== "MemberExpression" ||
      !MARKDOWN_IT_METHODS.has(memberName(member) ?? "") ||
      call?.type !== "CallExpression" ||
      call.callee !== member
    )
      return "unknown";
  }
  let mode: "safe" | "html" = "safe";
  for (const argument of init.arguments) {
    const arg = unwrap(argument);
    if (arg?.type === "Literal" && typeof arg.value === "string") {
      if (!["default", "zero", "commonmark"].includes(arg.value)) return "unknown";
      mode = arg.value === "commonmark" ? "html" : "safe";
    } else if (arg?.type === "ObjectExpression") {
      for (const property of arg.properties) {
        if (property.type !== "Property" || property.computed) return "unknown";
        if (propertyName(property.key) !== "html") return "unknown";
        const value = unwrap(property.value);
        if (value?.type !== "Literal" || typeof value.value !== "boolean") return "unknown";
        mode = value.value ? "html" : "safe";
      }
    } else return "unknown";
  }
  return mode;
}
