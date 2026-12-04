import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
  memberName,
  coercedPropertyKey,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { parameterContributesToReturn, resultCallbackCall } from "./callbacks.js";
import { resolveLocalValue, VALUE_WRAPPERS } from "./values.js";
import { type Parents, patternBinds, resolveLocalBinding } from "./bindings.js";
import { constructorWrite } from "./render-flow.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { contributesToReturn } from "./returns.js";
import { templateParent } from "./template.js";
import { type PathKey, pathKey } from "./path-key.js";

export function projectionIncludes(
  node: Node,
  variable: Node,
  reference: Node,
  parents: Parents,
  returnedSource?: [Node, Node],
  sourcePath: (PathKey | null)[] = [],
  bindingPrefix: string[] = [],
): boolean {
  const path = [...sourcePath];
  const ranges: [Node, Node][] = returnedSource
    ? [returnedSource, [node, variable]]
    : [[node, variable]];
  for (const [start, end] of ranges) {
    for (
      let current: Node | undefined = start;
      current && current !== end;
      current = parents.get(current)
    ) {
      const parent = parents.get(current);
      if (current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") {
        const call = resultCallbackCall(current, parents);
        if (call?.callee.type === "MemberExpression") {
          const method = memberName(call.callee);
          if (method === "map" || method === "from") path.unshift(null);
        }
      }
      if (
        parent?.type === "MemberExpression" &&
        parent.object === current &&
        memberName(parent) === "then"
      ) {
        const chain = parents.get(parent);
        if (chain?.type === "CallExpression") {
          const callback = resolveLocalValue(chain.arguments.at(0), parents);
          const parameter = isFunctionNode(callback) ? callback.params.at(0) : undefined;
          if (isFunctionNode(callback) && parameter)
            return thenCallbackIncludes(
              chain,
              callback,
              parameter,
              path,
              variable,
              reference,
              parents,
            );
        }
      }
      if (parent?.type === "CallExpression") {
        const args: readonly Node[] = parent.arguments;
        if (args.includes(current)) {
          const fn = resolveLocalValue(parent.callee, parents);
          if (
            isFunctionNode(fn) &&
            !parameterContributesToReturn(
              fn,
              args.indexOf(current),
              parents,
              new Set(),
              [current, current],
              path,
            )
          )
            return false;
        }
      }
      if (parent?.type === "ArrayExpression") {
        const elements: readonly (Node | null)[] = parent.elements;
        const index = elements.indexOf(current);
        if (elements.slice(0, index + 1).some((element) => element?.type === "SpreadElement"))
          return true;
        const aggregate = parents.get(parent);
        if (
          aggregate?.type === "CallExpression" &&
          aggregate.arguments.at(0) === parent &&
          aggregate.callee.type === "MemberExpression" &&
          aggregate.callee.object.type === "Identifier" &&
          aggregate.callee.object.name === "Promise" &&
          memberName(aggregate.callee) === "allSettled" &&
          !resolveLocalBinding(aggregate, "Promise", parents)
        )
          path.unshift("value");
        path.unshift(String(index));
      }
      if (
        returnedSource &&
        end === returnedSource[1] &&
        parent?.type === "AssignmentExpression" &&
        parent === constructorWrite(start, end, parents)
      ) {
        let target: Node = parent.left;
        const instancePath: (PathKey | null)[] = [];
        while (target.type === "MemberExpression") {
          const key = pathKey(target.property, target.computed, parents);
          instancePath.unshift(key === undefined ? null : key);
          target = unwrapExpression(target.object, VALUE_WRAPPERS);
        }
        path.unshift(...instancePath);
      }
      if (
        parent?.type === "Property" &&
        parent.value === current &&
        parents.get(parent)?.type === "ObjectExpression"
      ) {
        const key = coercedPropertyKey(parent.key, parent.computed);
        if (key === undefined) return true;
        path.unshift(key);
      }
    }
  }
  path.unshift(...bindingPrefix);
  return bindingProjectionIncludes(path, variable, reference, parents);
}

// Whether a value the `.then(callback)` callback returns reaches `reference` through `variable`.
function thenCallbackIncludes(
  chain: NodeOf<"CallExpression">,
  callback: FunctionNode,
  parameter: Node,
  path: (PathKey | null)[],
  variable: Node,
  reference: Node,
  parents: Parents,
): boolean {
  let included = false;
  scriptNodesOfType(callback.body, "Identifier").forEach((value) => {
    if (
      patternBinds(parameter, value.name) &&
      resolveLocalBinding(value, value.name, parents) === parameter &&
      contributesToReturn(value, callback, parents)
    ) {
      const remainingPath = [...path];
      const bindingPath = patternPath(parameter, value.name);
      if (!bindingPath) return;
      for (const key of bindingPath) {
        if (!remainingPath.length) break;
        const projected = remainingPath.shift();
        if (projected !== null && projected !== key) return;
      }
      let selected: Node = value;
      while (remainingPath.length) {
        const member = parents.get(selected);
        if (member?.type !== "MemberExpression" || member.object !== selected) break;
        const key = pathKey(member.property, member.computed, parents);
        if (key === undefined) break;
        const projected = remainingPath.shift();
        if (projected !== null && projected !== key) return;
        selected = member;
      }
      if (
        projectionIncludes(chain, variable, reference, parents, [selected, callback], remainingPath)
      )
        included = true;
    }
  });
  return included;
}

// Whether the projected `path` that `variable` stores is the one `reference` reads.
function bindingProjectionIncludes(
  path: (PathKey | null)[],
  variable: Node,
  reference: Node,
  parents: Parents,
): boolean {
  // A call reference only reaches here with a function `variable`, which reads no binding name.
  const name = reference.type === "Identifier" ? reference.name : "";
  let bindingPath: string[] | null = [];
  if (variable.type === "AssignmentExpression") {
    let target: Node = variable.left;
    const storedPath: PathKey[] = [];
    while (target.type === "MemberExpression") {
      const key = pathKey(target.property, target.computed, parents);
      if (key === undefined) return false;
      storedPath.unshift(key);
      target = unwrapExpression(target.object, VALUE_WRAPPERS);
    }
    path.unshift(...storedPath);
    bindingPath = patternPath(target, name);
  } else if (variable.type === "VariableDeclarator") {
    bindingPath = patternPath(variable.id, name);
  } else if (variable.type === "AssignmentPattern") {
    bindingPath = patternPath(variable.left, name);
  }
  if (!bindingPath) return false;
  for (const key of bindingPath) {
    if (!path.length) break;
    const projected = path.shift();
    if (projected !== null && projected !== key) return false;
  }
  let current: Node = reference;
  for (const key of path) {
    const member: ReturnType<typeof templateParent> =
      parents.get(current) ?? templateParent(current);
    if (member?.type !== "MemberExpression" || member.object !== current) return true;
    const accessed = pathKey(member.property, member.computed, parents);
    if (accessed === undefined) return true;
    if (key === null && accessed === "length") return false;
    if (key !== null && accessed !== key) return false;
    current = member;
  }
  return true;
}

export function patternPath(pattern: Node, name: string): string[] | null {
  if (pattern.type === "Identifier") return pattern.name === name ? [] : null;
  if (pattern.type === "AssignmentPattern") return patternPath(pattern.left, name);
  const entries: [string | undefined, Node | null][] = [];
  if (pattern.type === "ArrayPattern")
    pattern.elements.forEach((element, index) => entries.push([String(index), element]));
  else if (pattern.type === "ObjectPattern")
    for (const property of pattern.properties)
      if (property.type === "Property")
        entries.push([coercedPropertyKey(property.key, property.computed), property.value]);
  for (const [key, value] of entries) {
    const path = value && patternPath(value, name);
    if (path && key !== undefined) return [key, ...path];
  }
  return null;
}
