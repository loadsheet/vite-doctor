import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { memberName, propertyName, vueApiCall } from "../vue-api.js";
import { scopeNode } from "../../../../../core/ast.js";
import { classifyCall } from "./calls.js";
import { importedValue } from "./modules.js";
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
  isDefineProps,
  moduleVariable,
  isModuleLevel,
  memberKey,
  contains,
  unwrap,
  collectionElementPath,
} from "./syntax.js";
import {
  ARRAY_CALLBACKS,
  REF_CALLS,
  WATCH,
  FORM_TARGETS,
  WINDOW_SOURCES,
  DOCUMENT_SOURCES,
  FUNCTION_TYPES,
  MAX_STEPS,
} from "./tables.js";

export function classify(
  state: TracerState,
  node: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  if (++state.steps > MAX_STEPS) return unknown("a value Doctor stopped tracing after many steps");
  node = unwrap(node);
  if (!node) return TEXT;
  switch (node.type) {
    case "Literal":
      return !node.regex && !String(node.value).includes("<") ? TEXT : TRUSTED;
    case "UnaryExpression":
    case "UpdateExpression":
      return TRUSTED;
    case "TemplateLiteral":
      return classifyAll(state, node.expressions, [], where, {
        composed: node.expressions.length > 1,
        markup: node.quasis.some((part: AnyNode) => part.value.cooked?.includes("<")),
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
        node.elements.map((element: AnyNode) =>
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
  nodes: AnyNode[],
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
  node: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const [key, ...rest] = path;
  const values: AnyNode[] = [];
  for (const property of node.properties) {
    if (property.type === "SpreadElement") values.push(property.argument);
    else if (key === undefined || key === "*" || propertyName(property.key) === key)
      values.push(property.value);
    else if (property.computed) values.push(property.value);
  }
  return classifyAll(state, values, key === undefined ? [] : rest, where);
}

function classifyIdentifier(
  state: TracerState,
  node: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const name: string = node.name;
  if (name === "undefined") return TRUSTED;
  if (where.template) {
    const local = where.template.get(name);
    if (local)
      return local.list
        ? classify(state, local.list, ["*", ...path], { unit: state.sfc, template: local.locals })
        : unknown(`the slot prop \`${name}\``);
    if (name === "$route") return untrusted("`$route`");
    if (name === "$props" || name === "$attrs")
      return unknown(path[0] ? `the prop \`${path[0]}\`` : `\`${name}\``);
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
  node: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const object = unwrap(node.object);
  if (memberName(node) === "value" && FORM_TARGETS.has(memberName(object) ?? ""))
    return untrusted(`a form field's value (\`${sourceText(state, node, where)}\`)`);
  return classify(state, object, [memberKey(node), ...path], where);
}

function classifyGlobal(name: string, path: string[]): HtmlSource {
  if (name === "localStorage" || name === "sessionStorage" || name === "location")
    return untrusted(`\`${name}\``);
  if (name === "window" || name === "globalThis" || name === "self") {
    if (WINDOW_SOURCES.has(path[0] ?? "")) return untrusted(`\`window.${path[0]}\``);
    if (path[0] === "document") return classifyGlobal("document", path.slice(1));
  }
  if (name === "document" && DOCUMENT_SOURCES.has(path[0] ?? ""))
    return untrusted(`\`document.${path[0]}\``);
  return unknown(`\`${name}\`, which this component's script does not declare`);
}

export function classifyVariable(
  state: TracerState,
  variable: ScopeVariable,
  path: string[],
  where: Where,
): HtmlSource {
  if (where.params?.has(variable)) return where.params.get(variable)!(path);
  const definition = variable.defs[0] as AnyNode;
  const init = unwrap(definition?.node?.init);
  const isRef =
    init?.type === "CallExpression" &&
    where.unit &&
    vueApiCall(where.unit.script, init.callee, REF_CALLS);
  const selected = [variable.name, ...(isRef && path[0] === "value" ? path.slice(1) : path)];
  if (
    where.unit === state.sfc &&
    isModuleLevel(variable) &&
    [...state.modelTargets].some((target) => {
      const written = target.split(".");
      return written.every(
        (key, index) =>
          selected[index] === undefined ||
          key === "*" ||
          selected[index] === "*" ||
          key === selected[index],
      );
    })
  )
    return untrusted(`a \`v-model\` input in this template (\`${variable.name}\`)`);
  if (state.active.has(variable)) return TRUSTED;
  state.active.add(variable);
  try {
    switch (definition?.type) {
      case "ImportBinding":
        return importedValue(state, definition, path, where.unit!);
      case "Parameter":
        return classifyParameter(state, variable, definition.node, path, where);
      case "Variable":
        return classifyDeclared(state, variable, definition.node, path, where);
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
  declarator: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const init = unwrap(declarator.init);
  if (isDefineProps(init))
    return declarator.id.type === "Identifier"
      ? unknown(path[0] ? `the prop \`${path[0]}\`` : "the component's props")
      : unknown(`the prop \`${variable.name}\``);
  const script = where.unit!.script;
  const container =
    init?.type === "CallExpression" ? vueApiCall(script, init.callee, REF_CALLS) : undefined;
  const inner = container && path[0] === "value" ? path.slice(1) : path;
  let result: HtmlSource;
  if (container === "computed") {
    const getter = unwrap(init.arguments[0]);
    const get =
      getter?.type === "ObjectExpression"
        ? getter.properties.find((property: AnyNode) => propertyName(property.key) === "get")?.value
        : getter;
    result = get ? returns(state, get, inner, where) : unknown("a computed() without a getter");
  } else if (container) {
    result = init.arguments[0] ? classify(state, init.arguments[0], inner, where) : TRUSTED;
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
        classify(state, reference.writeExpr, inner, where),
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
      written.push(memberKey(member));
      const parent = script.parent(member);
      if (parent?.type !== "MemberExpression" || parent.object !== member) break;
      member = parent;
    }
    if (container && written[0] === "value") written.shift();
    const assignment = script.parent(member);
    if (
      written.length &&
      assignment?.type === "AssignmentExpression" &&
      assignment.left === member
    ) {
      const overlap = written.every(
        (key, index) =>
          inner[index] === undefined || key === "*" || inner[index] === "*" || key === inner[index],
      );
      if (overlap)
        result = worst(
          result,
          assignment.operator === "="
            ? classify(state, assignment.right, inner.slice(written.length), where)
            : unknown("a mutated property"),
        );
    } else if (
      container &&
      !written.length &&
      assignment?.type === "AssignmentExpression" &&
      assignment.left === member
    ) {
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
  fn: AnyNode,
  path: string[],
  where: Where,
): HtmlSource {
  const script = where.unit!.script;
  const identifier = variable.identifiers[0] as AnyNode;
  const index = fn.params.findIndex((param: AnyNode) => contains(param, identifier));
  const call = script.parent(fn);
  if (index === 0 && call?.type === "CallExpression" && call.arguments.includes(fn)) {
    const callee = unwrap(call.callee);
    const method = memberName(callee);
    if (method === "then" && call.arguments[0] === fn)
      return classify(state, callee.object, path, where);
    if (method && ARRAY_CALLBACKS.has(method))
      return classify(state, callee.object, ["*", ...path], where);
    if (call.arguments[1] === fn && vueApiCall(script, callee, WATCH))
      return watchSource(state, call.arguments[0], where);
  }
  return unknown(`the parameter \`${variable.name}\``);
}

function watchSource(state: TracerState, source: AnyNode, where: Where): HtmlSource {
  source = unwrap(source);
  if (source?.type !== "ArrayExpression")
    return FUNCTION_TYPES.has(source?.type)
      ? returns(state, source, [], where)
      : classify(state, source, ["value"], where);
  let result = TRUSTED;
  for (const element of source.elements) result = worst(result, watchSource(state, element, where));
  return result;
}

export function returns(state: TracerState, fn: AnyNode, path: string[], where: Where): HtmlSource {
  fn = unwrap(fn);
  if (!FUNCTION_TYPES.has(fn?.type)) return fn ? classify(state, fn, path, where) : TRUSTED;
  if (fn.body.type !== "BlockStatement") return classify(state, fn.body, path, where);
  const keys = where.unit!.script.visitorKeys;
  const results: AnyNode[] = [];
  const visit = (node: AnyNode) => {
    if (!node?.type) return;
    if (node.type === "ReturnStatement") {
      if (node.argument) results.push(node.argument);
      return;
    }
    if (FUNCTION_TYPES.has(node.type)) return;
    for (const key of keys[node.type] ?? []) {
      const value = node[key];
      if (Array.isArray(value)) for (const child of value) visit(child);
      else visit(value);
    }
  };
  for (const statement of fn.body.body) visit(statement);
  return classifyAll(state, results, path, where);
}

function classifyNew(state: TracerState, node: AnyNode, where: Where): HtmlSource {
  const callee = unwrap(node.callee);
  if (callee.type === "Identifier" && (callee.name === "URL" || callee.name === "URLSearchParams"))
    return classifyAll(state, node.arguments, [], where);
  return unknown(`\`${sourceText(state, node, where)}\``);
}

export function sourceText(state: TracerState, node: AnyNode, where: Where): string {
  const source = where.template || where.unit === state.sfc ? state.ctx.file.text : undefined;
  const [start, end] = node.range ?? [node.start, node.end];
  const text = source?.slice(start, end) ?? node.name ?? node.type;
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}
