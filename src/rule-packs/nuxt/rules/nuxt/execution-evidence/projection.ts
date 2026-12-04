import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { parameterContributesToReturn, resultCallbackCall } from "./callbacks.js";
import { resolveLocalValue, unwrapExpression } from "./values.js";
import { patternBinds, resolveLocalBinding } from "./bindings.js";
import { constructorWrite } from "./render-flow.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { contributesToReturn } from "./returns.js";
import { templateParent } from "./template.js";

export function projectionIncludes(
  node: AnyNode,
  variable: AnyNode,
  reference: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  returnedSource?: [AnyNode, AnyNode],
  sourcePath: (string | null)[] = [],
  bindingPrefix: string[] = [],
): boolean {
  const path = [...sourcePath];
  for (const [start, end] of [...(returnedSource ? [returnedSource] : []), [node, variable]]) {
    for (let current = start; current && current !== end; current = parents.get(current)) {
      const parent = parents.get(current);
      if (["FunctionExpression", "ArrowFunctionExpression"].includes(current.type)) {
        const call = resultCallbackCall(current, parents);
        if (
          call &&
          ["map", "from"].includes(
            call.callee.computed ? call.callee.property?.value : call.callee.property?.name,
          )
        )
          path.unshift(null);
      }
      if (
        parent?.type === "MemberExpression" &&
        parent.object === current &&
        (parent.computed ? parent.property?.value : parent.property?.name) === "then"
      ) {
        const chain = parents.get(parent);
        const callback =
          chain?.type === "CallExpression" ? resolveLocalValue(chain.arguments[0], parents) : null;
        if (callback?.params?.[0]) {
          return thenCallbackIncludes(chain, callback, path, variable, reference, parents);
        }
      }
      if (parent?.type === "CallExpression" && parent.arguments.includes(current)) {
        const fn = resolveLocalValue(parent.callee, parents);
        if (
          ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
            fn?.type,
          ) &&
          !parameterContributesToReturn(
            fn,
            parent.arguments.indexOf(current),
            parents,
            new Set(),
            [current, current],
            path,
          )
        )
          return false;
      }
      if (parent?.type === "ArrayExpression") {
        const index = parent.elements.indexOf(current);
        if (
          parent.elements
            .slice(0, index + 1)
            .some((element: AnyNode) => element?.type === "SpreadElement")
        )
          return true;
        const aggregate = parents.get(parent);
        if (
          aggregate?.type === "CallExpression" &&
          aggregate.arguments[0] === parent &&
          aggregate.callee?.type === "MemberExpression" &&
          aggregate.callee.object?.name === "Promise" &&
          (aggregate.callee.computed
            ? aggregate.callee.property?.value
            : aggregate.callee.property?.name) === "allSettled" &&
          !resolveLocalBinding(aggregate, "Promise", parents)
        )
          path.unshift("value");
        path.unshift(String(index));
      }
      if (
        returnedSource &&
        end === returnedSource[1] &&
        parent === constructorWrite(start, end, parents)
      ) {
        let target = parent.left;
        const instancePath: (string | null)[] = [];
        while (target?.type === "MemberExpression") {
          const key = target.computed ? target.property?.value : target.property?.name;
          instancePath.unshift(key === undefined ? null : String(key));
          target = unwrapExpression(target.object);
        }
        path.unshift(...instancePath);
      }
      if (
        parent?.type === "Property" &&
        parent.value === current &&
        parents.get(parent)?.type === "ObjectExpression"
      ) {
        const key = parent.computed ? parent.key?.value : (parent.key?.name ?? parent.key?.value);
        if (key === undefined) return true;
        path.unshift(String(key));
      }
    }
  }
  path.unshift(...bindingPrefix);
  return bindingProjectionIncludes(path, variable, reference, parents);
}

// Whether a value the `.then(callback)` callback returns reaches `reference` through `variable`.
function thenCallbackIncludes(
  chain: AnyNode,
  callback: AnyNode,
  path: (string | null)[],
  variable: AnyNode,
  reference: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  let included = false;
  scriptNodesOfType(callback.body, "Identifier").forEach((value) => {
    if (
      value.type === "Identifier" &&
      patternBinds(callback.params[0], value.name) &&
      resolveLocalBinding(value, value.name, parents) === callback.params[0] &&
      contributesToReturn(value, callback, parents)
    ) {
      const remainingPath = [...path];
      const bindingPath = patternPath(callback.params[0], value.name);
      if (!bindingPath) return;
      for (const key of bindingPath) {
        if (!remainingPath.length) break;
        const projected = remainingPath.shift();
        if (projected !== null && projected !== key) return;
      }
      let selected = value;
      while (remainingPath.length) {
        const member = parents.get(selected);
        if (member?.type !== "MemberExpression" || member.object !== selected) break;
        const key = member.computed ? member.property?.value : member.property?.name;
        if (key === undefined) break;
        const projected = remainingPath.shift();
        if (projected !== null && projected !== String(key)) return;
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
  path: (string | null)[],
  variable: AnyNode,
  reference: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  let target = variable.id ?? variable.left;
  if (variable.type === "AssignmentExpression") {
    const storedPath: string[] = [];
    while (target?.type === "MemberExpression") {
      const key = target.computed ? target.property?.value : target.property?.name;
      if (key === undefined) return false;
      storedPath.unshift(String(key));
      target = unwrapExpression(target.object);
    }
    path.unshift(...storedPath);
  }
  const bindingPath = ["VariableDeclarator", "AssignmentExpression", "AssignmentPattern"].includes(
    variable.type,
  )
    ? patternPath(target, reference.name)
    : [];
  if (!bindingPath) return false;
  for (const key of bindingPath) {
    if (!path.length) break;
    const projected = path.shift();
    if (projected !== null && projected !== key) return false;
  }
  let current = reference;
  for (const key of path) {
    const member = parents.get(current) ?? templateParent(current);
    if (member?.type !== "MemberExpression" || member.object !== current) return true;
    const accessed = member.computed ? member.property?.value : member.property?.name;
    if (accessed === undefined) return true;
    if (key === null && accessed === "length") return false;
    if (key !== null && String(accessed) !== key) return false;
    current = member;
  }
  return true;
}

export function patternPath(pattern: AnyNode, name: string): string[] | null {
  if (!pattern) return null;
  if (pattern.type === "Identifier") return pattern.name === name ? [] : null;
  if (pattern.type === "AssignmentPattern") return patternPath(pattern.left, name);
  const entries =
    pattern.type === "ArrayPattern"
      ? pattern.elements.map((element: AnyNode, index: number) => [String(index), element])
      : pattern.type === "ObjectPattern"
        ? pattern.properties.map((property: AnyNode) => [
            property.computed ? property.key?.value : (property.key?.name ?? property.key?.value),
            property.value,
          ])
        : [];
  for (const [key, value] of entries) {
    const path = patternPath(value, name);
    if (path && key !== undefined) return [String(key), ...path];
  }
  return null;
}
