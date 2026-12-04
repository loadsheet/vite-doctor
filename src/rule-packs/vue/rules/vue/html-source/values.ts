import type { ObjectProperty } from "oxc-parser";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  isNode,
  memberName,
  propertyName,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
  propertyKeyOrIndex,
} from "../../../../../core/ast.js";
import { vueApiCall } from "../vue-api.js";
import { classifyCall } from "./calls.js";
import { importBindingValue } from "./modules.js";
import {
  type HtmlSource,
  type Where,
  TRUSTED,
  TEXT,
  untrusted,
  unknown,
  worst,
  withoutEscape,
  compose,
  mergeWrite,
  type TracerState,
} from "./state.js";
import {
  collectionElementPath,
  contains,
  declaratorOf,
  isDefineProps,
  isModuleLevel,
  moduleVariable,
  unwrapValue,
} from "./syntax.js";
import {
  ARRAY_CALLBACKS,
  REF_CALLS,
  WATCH,
  FORM_TARGETS,
  WINDOW_SOURCES,
  DOCUMENT_SOURCES,
  MAX_STEPS,
} from "./tables.js";

export function classify(
  state: TracerState,
  input: Node | null | undefined,
  path: string[],
  where: Where,
): HtmlSource {
  if (++state.steps > MAX_STEPS) return unknown("a value Doctor stopped tracing after many steps");
  const node = unwrapValue(input);
  if (!node) return TEXT;
  switch (node.type) {
    case "Literal":
      return !("regex" in node) && !String(node.value).includes("<") ? TEXT : TRUSTED;
    case "UnaryExpression":
    case "UpdateExpression":
      return TRUSTED;
    case "TemplateLiteral":
      return classifyAll(state, node.expressions, [], where, {
        composed: node.expressions.length > 1,
        markup: node.quasis.some((part) => part.value.cooked?.includes("<")),
      });
    case "Identifier":
      return classifyIdentifier(state, node, path, where);
    case "MemberExpression":
      return classifyMember(state, node, path, where);
    case "CallExpression":
      return classifyCall(state, node, path, where);
    case "NewExpression":
      return classifyNew(state, node, where);
    case "AwaitExpression":
      return classify(state, node.argument, path, where);
    case "ConditionalExpression":
      return worst(
        classify(state, node.consequent, path, where),
        classify(state, node.alternate, path, where),
      );
    case "LogicalExpression":
      return worst(
        classify(state, node.left, path, where),
        classify(state, node.right, path, where),
      );
    case "BinaryExpression":
      return node.operator === "+"
        ? classifyAll(state, [node.left, node.right], [], where, { composed: true })
        : TRUSTED;
    case "AssignmentExpression":
      return classify(state, node.right, path, where);
    case "SequenceExpression":
      return classify(state, node.expressions.at(-1), path, where);
    case "ObjectExpression":
      return classifyObject(state, node, path, where);
    case "ArrayExpression":
      return classifyAll(
        state,
        node.elements.map((element) =>
          element?.type === "SpreadElement" ? element.argument : element,
        ),
        collectionElementPath(path),
        where,
        { composed: true },
      );
    case "ThisExpression":
      return unknown("`this`");
    default:
      return unknown(`\`${sourceText(state, node, where)}\``);
  }
}

export function classifyAll(
  state: TracerState,
  nodes: readonly (Node | null | undefined)[],
  path: string[],
  where: Where,
  { composed = false, markup = false } = {},
): HtmlSource {
  let result = TEXT;
  for (const node of nodes) {
    const source = classify(state, node, path, where);
    result = composed ? compose(result, source) : worst(result, source);
    if (result.trust === "untrusted" && !result.escaped) break;
  }
  return markup ? withoutEscape(result) : result;
}

function classifyObject(
  state: TracerState,
  node: NodeOf<"ObjectExpression">,
  path: string[],
  where: Where,
): HtmlSource {
  const key = path.at(0);
  const values: Node[] = [];
  for (const property of node.properties) {
    if (property.type === "SpreadElement") values.push(property.argument);
    else if (key === undefined || key === "*" || propertyName(property) === key)
      values.push(property.value);
    else if (property.computed) values.push(property.value);
  }
  return classifyAll(state, values, key === undefined ? [] : path.slice(1), where);
}

function classifyIdentifier(
  state: TracerState,
  node: NodeOf<"Identifier">,
  path: string[],
  where: Where,
): HtmlSource {
  const name = node.name;
  if (name === "undefined") return TRUSTED;
  if (where.template) {
    const local = where.template.get(name);
    if (local)
      return isNode(local.list)
        ? classify(state, local.list, ["*", ...path], { unit: state.sfc, template: local.locals })
        : unknown(`the slot prop \`${name}\``);
    if (name === "$route") return untrusted("`$route`");
    if (name === "$props" || name === "$attrs") {
      const prop = path.at(0);
      return unknown(prop ? `the prop \`${prop}\`` : `\`${name}\``);
    }
    const variable = state.sfc && moduleVariable(state.sfc, name);
    if (variable) return classifyVariable(state, variable, path, { unit: state.sfc });
    if (state.props.has(name)) return unknown(`the prop \`${name}\``);
    return classifyGlobal(name, path);
  }
  const variable = where.unit?.script.references.get(node)?.resolved;
  return variable ? classifyVariable(state, variable, path, where) : classifyGlobal(name, path);
}

function classifyMember(
  state: TracerState,
  node: NodeOf<"MemberExpression">,
  path: string[],
  where: Where,
): HtmlSource {
  const object = unwrapValue(node.object);
  if (memberName(node) === "value" && FORM_TARGETS.has(memberName(object) ?? ""))
    return untrusted(`a form field's value (\`${sourceText(state, node, where)}\`)`);
  return classify(
    state,
    object,
    [propertyKeyOrIndex(node.property, node.computed) ?? "*", ...path],
    where,
  );
}

function classifyGlobal(name: string, path: string[]): HtmlSource {
  const [first = ""] = path;
  if (name === "localStorage" || name === "sessionStorage" || name === "location")
    return untrusted(`\`${name}\``);
  if (name === "window" || name === "globalThis" || name === "self") {
    if (WINDOW_SOURCES.has(first)) return untrusted(`\`window.${first}\``);
    if (first === "document") return classifyGlobal("document", path.slice(1));
  }
  if (name === "document" && DOCUMENT_SOURCES.has(first)) return untrusted(`\`document.${first}\``);
  return unknown(`\`${name}\`, which this component's script does not declare`);
}

/** Whether a write to the `written` path can change what `selected` reads. `*` matches any key. */
function pathsOverlap(written: readonly string[], selected: readonly string[]): boolean {
  return written.every((key, index) => {
    const other = selected.at(index);
    return other === undefined || key === "*" || other === "*" || key === other;
  });
}

export function classifyVariable(
  state: TracerState,
  variable: ScopeVariable,
  path: string[],
  where: Where,
): HtmlSource {
  const param = where.params?.get(variable);
  if (param) return param(path);
  const definition = variable.defs.at(0);
  const init =
    definition?.type === "Variable" ? unwrapValue(declaratorOf(definition).init) : undefined;
  const isRef =
    init?.type === "CallExpression" &&
    where.unit &&
    vueApiCall(where.unit.script, init.callee, REF_CALLS);
  const selected = [variable.name, ...(isRef && path.at(0) === "value" ? path.slice(1) : path)];
  if (
    where.unit === state.sfc &&
    isModuleLevel(variable) &&
    [...state.modelTargets].some((target) => pathsOverlap(target.split("."), selected))
  )
    return untrusted(`a \`v-model\` input in this template (\`${variable.name}\`)`);
  if (state.active.has(variable)) return TRUSTED;
  state.active.add(variable);
  try {
    switch (definition?.type) {
      case "ImportBinding":
        // A variable resolves in a unit's scope, so `where` has that unit.
        return importBindingValue(state, definition, path, where.unit!);
      case "Parameter": {
        const fn = scopeNode(definition.node);
        return isFunctionNode(fn)
          ? classifyParameter(state, variable, fn, path, where)
          : unknown(`the parameter \`${variable.name}\``);
      }
      case "Variable":
        return classifyDeclared(state, variable, declaratorOf(definition), path, where);
      default:
        return unknown(`\`${variable.name}\``);
    }
  } finally {
    state.active.delete(variable);
  }
}

function classifyDeclared(
  state: TracerState,
  variable: ScopeVariable,
  declarator: NodeOf<"VariableDeclarator">,
  path: string[],
  where: Where,
): HtmlSource {
  const init = unwrapValue(declarator.init);
  if (isDefineProps(init)) {
    const prop = path.at(0);
    return declarator.id.type === "Identifier"
      ? unknown(prop ? `the prop \`${prop}\`` : "the component's props")
      : unknown(`the prop \`${variable.name}\``);
  }
  // A declarator comes from a unit's scope, so `where` has that unit.
  const script = where.unit!.script;
  const call = init?.type === "CallExpression" ? init : undefined;
  const container = call ? vueApiCall(script, call.callee, REF_CALLS) : undefined;
  const inner = container && path.at(0) === "value" ? path.slice(1) : path;
  let result: HtmlSource;
  if (call && container === "computed") {
    const getter = unwrapValue(call.arguments.at(0));
    const get =
      getter?.type === "ObjectExpression"
        ? getter.properties.find(
            (property): property is ObjectProperty =>
              property.type === "Property" && propertyName(property) === "get",
          )?.value
        : getter;
    result = get ? returns(state, get, inner, where) : unknown("a computed() without a getter");
  } else if (call && container) {
    const value = call.arguments.at(0);
    result = value ? classify(state, value, inner, where) : TRUSTED;
  } else if (init) {
    result = classify(state, init, declarator.id.type === "Identifier" ? path : [], where);
  } else {
    const loop = script.parent(script.parent(declarator));
    result =
      loop?.type === "ForOfStatement" || loop?.type === "ForInStatement"
        ? classify(state, loop.right, [], where)
        : TRUSTED;
  }
  for (const reference of variable.references) {
    if (result.trust === "untrusted" && !result.escaped) break;
    if (reference.init) continue;
    if (reference.isWrite() && reference.writeExpr) {
      const assignment = script.parent(reference.identifier);
      result = mergeWrite(
        result,
        classify(state, scopeNode(reference.writeExpr), inner, where),
        assignment?.type === "AssignmentExpression" ? assignment.operator : undefined,
      );
      continue;
    }
    let member = script.parent(reference.identifier);
    const written: string[] = [];
    while (
      member?.type === "MemberExpression" &&
      (written.length > 0 || member.object === scopeNode(reference.identifier))
    ) {
      written.push(propertyKeyOrIndex(member.property, member.computed) ?? "*");
      const parent = script.parent(member);
      if (parent?.type !== "MemberExpression" || parent.object !== member) break;
      member = parent;
    }
    if (container && written.at(0) === "value") written.shift();
    const assignment = script.parent(member);
    if (assignment?.type !== "AssignmentExpression" || assignment.left !== member) continue;
    if (written.length) {
      if (pathsOverlap(written, inner))
        result = worst(
          result,
          assignment.operator === "="
            ? classify(state, assignment.right, inner.slice(written.length), where)
            : unknown("a mutated property"),
        );
    } else if (container) {
      result = mergeWrite(
        result,
        classify(state, assignment.right, inner, where),
        assignment.operator,
      );
    }
  }
  return result;
}

/**
 * A parameter takes its value from the call that passes it; for callbacks, from the promise,
 * array, or watch source they receive values from.
 */
function classifyParameter(
  state: TracerState,
  variable: ScopeVariable,
  fn: FunctionNode,
  path: string[],
  where: Where,
): HtmlSource {
  // A parameter comes from a unit's scope, so `where` has that unit.
  const script = where.unit!.script;
  const [identifier] = variable.identifiers;
  const index = fn.params.findIndex((param) => contains(param, scopeNode(identifier)));
  const call = script.parent(fn);
  if (index === 0 && call?.type === "CallExpression" && call.arguments.some((arg) => arg === fn)) {
    const callee = unwrapValue(call.callee);
    if (callee.type === "MemberExpression") {
      const method = memberName(callee);
      if (method === "then" && call.arguments.at(0) === fn)
        return classify(state, callee.object, path, where);
      if (method && ARRAY_CALLBACKS.has(method))
        return classify(state, callee.object, ["*", ...path], where);
    }
    if (call.arguments.at(1) === fn && vueApiCall(script, callee, WATCH))
      return watchSource(state, call.arguments.at(0), where);
  }
  return unknown(`the parameter \`${variable.name}\``);
}

function watchSource(state: TracerState, input: Node | null | undefined, where: Where): HtmlSource {
  const source = unwrapValue(input);
  if (source?.type !== "ArrayExpression")
    return isFunctionNode(source)
      ? returns(state, source, [], where)
      : classify(state, source, ["value"], where);
  let result = TRUSTED;
  for (const element of source.elements) result = worst(result, watchSource(state, element, where));
  return result;
}

/** What a function returns; a value that is not a function is classified as it is. */
export function returns(
  state: TracerState,
  input: Node | null | undefined,
  path: string[],
  where: Where,
): HtmlSource {
  const fn = unwrapValue(input);
  if (!isFunctionNode(fn)) return fn ? classify(state, fn, path, where) : TRUSTED;
  if (fn.body?.type !== "BlockStatement") return classify(state, fn.body, path, where);
  // A function comes from a unit's script, so `where` has that unit.
  const keys = where.unit!.script.visitorKeys;
  const results: Node[] = [];
  const visit = (node: unknown) => {
    if (!isNode(node)) return;
    if (node.type === "ReturnStatement") {
      if (node.argument) results.push(node.argument);
      return;
    }
    if (isFunctionNode(node)) return;
    for (const key of keys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      if (Array.isArray(value)) for (const child of value) visit(child);
      else visit(value);
    }
  };
  for (const statement of fn.body.body) visit(statement);
  return classifyAll(state, results, path, where);
}

function classifyNew(state: TracerState, node: NodeOf<"NewExpression">, where: Where): HtmlSource {
  const callee = unwrapValue(node.callee);
  if (callee.type === "Identifier" && (callee.name === "URL" || callee.name === "URLSearchParams"))
    return classifyAll(state, node.arguments, [], where);
  return unknown(`\`${sourceText(state, node, where)}\``);
}

export function sourceText(state: TracerState, node: Node, where: Where): string {
  const source = where.template || where.unit === state.sfc ? state.ctx.file.text : undefined;
  const [start, end] = node.range ?? [node.start, node.end];
  const name = "name" in node && typeof node.name === "string" ? node.name : undefined;
  const text = source?.slice(start, end) ?? name ?? node.type;
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
