import type { Argument } from "oxc-parser";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import {
  declaredVariables,
  isFunctionNode,
  memberName,
  propertyName,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { vueApiCall } from "../vue-api.js";
import { autoImport, exportedBinding, loadUnit, resolveModuleFile, viteAlias } from "./modules.js";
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
  collectionElementPath,
  declaratorOf,
  escapesMarkup,
  hasFixedFetchOptions,
  importBinding,
  importOfVariable,
  isAppPath,
  isLocalSpecifier,
  literalString,
  moduleVariable,
  unwrapValue,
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
  MAX_STEPS,
} from "./tables.js";
import { classifyTranslation, isI18nComposerTranslation } from "./translation.js";
import { classify, classifyAll, returns, sourceText } from "./values.js";

const SHIKI_FACTORIES = new Set(["createHighlighter", "createHighlighterCore", "getHighlighter"]);

export function classifyCall(
  state: TracerState,
  node: NodeOf<"CallExpression">,
  path: string[],
  where: Where,
): HtmlSource {
  const callee = unwrapValue(node.callee);
  const args = node.arguments;
  if (callee.type === "Identifier") return callName(state, callee, args, path, where);
  if (callee.type !== "MemberExpression")
    return unknown(`the result of \`${sourceText(state, node, where)}\``);
  const method = memberName(callee) ?? "";
  const object = unwrapValue(callee.object);
  const imported =
    object.type === "Identifier" ? importOfIdentifier(state, object, where) : undefined;
  const alias = imported && viteAlias(state, imported.source);
  if (imported && alias) {
    if (alias.path && imported.imported === "*" && where.unit)
      return callImport(state, imported.source, method, args, path, where, where.unit.file);
    return unknown(`the result of \`${sourceText(state, callee, where)}()\``);
  }
  if (method === "codeToHtml" && isShiki(state, object, where)) return TRUSTED;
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
      !resolveTracedName(state, object, where)
    )
      return TRUSTED;
  }
  if (imported?.source === "marked" && MARKED_METHODS.has(method))
    return renderedMarkup(state, args.at(0), "marked", where);
  if (MARKDOWN_IT_METHODS.has(method)) {
    const mode = markdownMode(state, object, where);
    if (mode === "safe") return TRUSTED;
    if (mode === "html") return renderedMarkup(state, args.at(0), "markdown-it", where);
    if (mode === "unknown") return unknown("a customized markdown-it renderer");
  }
  if (method === "then" && isFunctionNode(unwrapValue(args.at(0))))
    return returns(state, args.at(0), path, where);
  if (STRING_METHODS.has(method)) return stringMethod(state, method, object, args, where);
  if (ARRAY_PASSTHROUGH.has(method)) return classify(state, object, path, where);
  if ((method === "map" || method === "flatMap") && isFunctionNode(unwrapValue(args.at(0))))
    return returns(state, args.at(0), collectionElementPath(path), where);
  if (
    object.type === "Identifier" &&
    object.name === "JSON" &&
    !resolveTracedName(state, object, where)
  )
    return method === "stringify"
      ? classify(state, args.at(0), [], where)
      : unknown("`JSON.parse()`");
  const receiver = classify(state, object, [], where);
  if (receiver.trust === "untrusted") return receiver;
  return unknown(`the result of \`${sourceText(state, callee, where)}()\``);
}

/** A string method call: what its result keeps of the receiver and of its arguments. */
function stringMethod(
  state: TracerState,
  method: string,
  object: Node,
  args: Argument[],
  where: Where,
): HtmlSource {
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
      const search = unwrapValue(args.at(0));
      const replacement = unwrapValue(args.at(1));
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

function callName(
  state: TracerState,
  callee: NodeOf<"Identifier">,
  args: Argument[],
  path: string[],
  where: Where,
): HtmlSource {
  const name = callee.name;
  if (where.template?.has(name)) return unknown(`the result of \`${name}()\``);
  const unit = where.unit;
  if (!where.template && unit) {
    if (vueApiCall(unit.script, callee, UNWRAP_CALLS))
      return classify(state, args.at(0), [], where);
    if (vueApiCall(unit.script, callee, REACTIVE_CALLS))
      return classify(state, args.at(0), path, where);
  }
  const variable = resolveTracedName(state, callee, where);
  // A name resolves in a unit's scope: the SFC's for a template, else `where.unit`'s.
  if (variable && unit) return callVariable(state, variable, args, path, where, unit);
  return callGlobal(state, name, args, path, where);
}

/** A function that `function f()` declares, including overload signatures. */
function isDeclaredFunction(node: Node): node is FunctionNode {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "TSDeclareFunction" ||
    node.type === "TSEmptyBodyFunctionExpression"
  );
}

function callVariable(
  state: TracerState,
  variable: ScopeVariable,
  args: Argument[],
  path: string[],
  caller: Where,
  unit: Unit,
): HtmlSource {
  const definition = variable.defs.at(0);
  if (variable.references.some((reference) => !reference.init && reference.isWrite()))
    return unknown(`a reassigned callable \`${variable.name}\``);
  if (definition?.type === "ImportBinding") {
    const { source, imported } = importBinding(definition);
    return callImport(state, source, imported, args, path, caller, unit.file);
  }
  if (definition?.type === "FunctionName") {
    const fn = scopeNode(definition.node);
    if (isDeclaredFunction(fn)) return callFunction(state, fn, args, path, caller, unit);
  }
  if (definition?.type === "Variable") {
    const init = unwrapValue(declaratorOf(definition).init);
    if (isFunctionNode(init)) return callFunction(state, init, args, path, caller, unit);
  }
  if (isI18nComposerTranslation(variable, unit)) {
    const translation = classifyTranslation(state, args, caller);
    if (translation) return translation;
  }
  return unknown(`the result of \`${variable.name}()\``);
}

function callFunction(
  state: TracerState,
  fn: FunctionNode,
  args: Argument[],
  path: string[],
  caller: Where,
  unit: Unit,
): HtmlSource {
  if (state.active.has(fn)) return TRUSTED;
  state.active.add(fn);
  try {
    const params = new Map<ScopeVariable, (path: string[]) => HtmlSource>();
    const declared = declaredVariables(unit.script, fn);
    fn.params.forEach((param, index) => {
      const id = param.type === "AssignmentPattern" ? param.left : param;
      if (id.type !== "Identifier") return;
      const variable = declared.find((candidate) =>
        candidate.identifiers.some((identifier) => scopeNode(identifier) === id),
      );
      if (!variable) return;
      const arg = args.at(index);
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
  args: Argument[],
  path: string[],
  caller: Where,
  from: string,
): HtmlSource {
  const unresolved = unknown(`the result of \`${imported}()\` from \`${source}\``);
  if (++state.steps > MAX_STEPS) return unresolved;
  if (!viteAlias(state, source) && !isLocalSpecifier(source)) {
    const known = PACKAGE_CALLS.find((call) => call.name === imported && call.source.test(source));
    if (known?.effect === "trusted") return TRUSTED;
    if (known?.effect === "markdown") return renderedMarkup(state, args.at(0), known.label, caller);
    if (UNTRUSTED_CALLS.has(imported)) return untrustedCall(imported, args);
    if (ASYNC_DATA.has(imported)) return asyncData(state, args, caller);
  }
  const file = resolveModuleFile(state, from, source);
  const unit = file && loadUnit(state, file);
  if (unit) {
    const target = exportedBinding(unit, imported);
    if (target && "variable" in target)
      return callVariable(state, target.variable, args, path, caller, unit);
    if (target && "source" in target)
      return callImport(state, target.source, target.imported, args, path, caller, unit.file);
    // A default export that is not a function, such as an object, has no result to trace.
    if (target && isFunctionNode(target.node))
      return callFunction(state, target.node, args, path, caller, unit);
  }
  return unresolved;
}

function callGlobal(
  state: TracerState,
  name: string,
  args: Argument[],
  path: string[],
  where: Where,
): HtmlSource {
  if (name === "$t" && where.template && !state.props.has(name)) {
    const translation = classifyTranslation(state, args, where);
    if (translation) return translation;
  }
  if (UNTRUSTED_CALLS.has(name)) return untrustedCall(name, args);
  if (ASYNC_DATA.has(name)) return asyncData(state, args, where);
  if (PASS_GLOBALS.has(name)) {
    const source = classify(state, args.at(0), [], where);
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
function untrustedCall(name: string, args: Argument[]): HtmlSource {
  if (APP_FETCH_CALLS.has(name) && args.length <= 2) {
    const path = literalString(args.at(0));
    const options = args.at(1);
    if (isAppPath(path) && (!options || hasFixedFetchOptions(unwrapValue(options))))
      return unknown(`the response of \`${name}("${path}")\` from the app's own API`);
  }
  return untrusted(`\`${name}()\``);
}

function asyncData(state: TracerState, args: Argument[], where: Where): HtmlSource {
  const handler = args.find((arg) => isFunctionNode(unwrapValue(arg)));
  return handler ? returns(state, handler, [], where) : unknown("an `useAsyncData()` handler");
}

function renderedMarkup(
  state: TracerState,
  input: Node | undefined,
  renderer: string,
  where: Where,
): HtmlSource {
  const result = input ? classify(state, input, [], where) : TRUSTED;
  return result.trust === "trusted"
    ? withoutEscape(result)
    : { ...withoutEscape(result), via: result.via ?? renderer };
}

/** The variable a name resolves to: by name in the SFC for a template, else by scope. */
export function resolveTracedName(
  state: TracerState,
  node: NodeOf<"Identifier">,
  where: Where,
): ScopeVariable | undefined {
  if (where.template) return state.sfc ? moduleVariable(state.sfc, node.name) : undefined;
  return where.unit?.script.references.get(node)?.resolved ?? undefined;
}

/** The module an identifier was imported from, when the identifier is an import binding. */
function importOfIdentifier(state: TracerState, node: NodeOf<"Identifier">, where: Where) {
  return importOfVariable(resolveTracedName(state, node, where));
}

function isShiki(
  state: TracerState,
  input: Node | null | undefined,
  where: Where,
  seen = new Set<ScopeVariable>(),
): boolean {
  const node = unwrapValue(input);
  if (node?.type === "AwaitExpression") return isShiki(state, node.argument, where, seen);
  if (node?.type === "CallExpression") {
    const factory = unwrapValue(node.callee);
    const origin =
      factory.type === "Identifier" ? importOfIdentifier(state, factory, where) : undefined;
    return (
      !!origin &&
      !viteAlias(state, origin.source) &&
      /^(?:shiki(?:\/|$)|@shikijs\/)/.test(origin.source) &&
      SHIKI_FACTORIES.has(origin.imported)
    );
  }
  if (node?.type !== "Identifier") return false;
  const variable = resolveTracedName(state, node, where);
  if (!variable || seen.has(variable)) return false;
  seen.add(variable);
  if (variable.references.some((reference) => !reference.init && reference.isWrite())) return false;
  const definition = variable.defs.at(0);
  return (
    definition?.type === "Variable" && isShiki(state, declaratorOf(definition).init, where, seen)
  );
}

function markdownMode(
  state: TracerState,
  node: Node,
  where: Where,
): "safe" | "html" | "unknown" | null {
  if (node.type !== "Identifier") return null;
  const variable = resolveTracedName(state, node, where);
  const definition = variable?.defs.at(0);
  if (!variable || definition?.type !== "Variable") return null;
  const init = unwrapValue(declaratorOf(definition).init);
  if (init?.type !== "NewExpression" && init?.type !== "CallExpression") return null;
  const factory = unwrapValue(init.callee);
  if (factory.type !== "Identifier") return null;
  const unit = where.template ? state.sfc : where.unit;
  if (
    !unit ||
    importOfVariable(unit.script.references.get(factory)?.resolved)?.source !== "markdown-it" ||
    viteAlias(state, "markdown-it")
  )
    return null;
  for (const reference of variable.references) {
    if (reference.init) continue;
    const member = unit.script.parent(reference.identifier);
    const call = unit.script.parent(member);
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
    const arg = unwrapValue(argument);
    if (arg.type === "Literal" && typeof arg.value === "string") {
      if (!["default", "zero", "commonmark"].includes(arg.value)) return "unknown";
      mode = arg.value === "commonmark" ? "html" : "safe";
    } else if (arg.type === "ObjectExpression") {
      for (const property of arg.properties) {
        if (property.type !== "Property" || property.computed) return "unknown";
        if (propertyName(property) !== "html") return "unknown";
        const value = unwrapValue(property.value);
        if (value.type !== "Literal" || typeof value.value !== "boolean") return "unknown";
        mode = value.value ? "html" : "safe";
      }
    } else return "unknown";
  }
  return mode;
}
