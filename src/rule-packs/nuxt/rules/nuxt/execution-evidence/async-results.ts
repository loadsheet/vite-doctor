import { type AnyNode, findAncestor, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { containingFunction, resolveLocalBinding } from "./bindings.js";
import { isUndefinedValue, resolveLocalValue, unwrapExpression } from "./values.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import { patternPath } from "./projection.js";
import { parameterContributesToReturn, returnIsOverridden } from "./callbacks.js";

export function resultAliases(
  node: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
): AnyNode[] {
  if (seen.has(node)) return [];
  seen.add(node);
  const results = [node];
  const array = parents.get(node);
  if (array?.type === "ArrayExpression" && array.elements.includes(node)) {
    let scope = array;
    while (parents.get(scope)) scope = parents.get(scope);
    scriptNodesOfType(scope, "CallExpression").forEach((aggregate) => {
      if (
        aggregate.type === "CallExpression" &&
        aggregate.start > array.end &&
        aggregate.callee?.type === "MemberExpression" &&
        aggregate.callee.object?.name === "Promise" &&
        ["all", "race", "any", "allSettled"].includes(
          aggregate.callee.computed
            ? aggregate.callee.property?.value
            : aggregate.callee.property?.name,
        ) &&
        !resolveLocalBinding(aggregate, "Promise", parents) &&
        containingFunction(aggregate, parents) === containingFunction(array, parents) &&
        resolveLocalValue(aggregate.arguments[0], parents) === array
      )
        results.push(...resultAliases(aggregate, parents, seen));
    });
  }
  let expression = node;
  while (
    parents.get(expression) &&
    unwrapExpression(parents.get(expression)) === unwrapExpression(expression)
  )
    expression = parents.get(expression);
  const stored = parents.get(expression);
  const target = stored?.type === "VariableDeclarator" ? stored.id : stored?.left;
  if (
    target?.type !== "Identifier" ||
    !(
      (stored.type === "VariableDeclarator" && stored.init === expression) ||
      (stored.type === "AssignmentExpression" &&
        stored.operator === "=" &&
        stored.right === expression)
    )
  )
    return results;
  const binding =
    stored.type === "VariableDeclarator"
      ? stored
      : resolveLocalBinding(stored, target.name, parents);
  if (!binding) return results;
  let scope = containingFunction(binding, parents);
  if (!scope) {
    scope = binding;
    while (parents.get(scope)) scope = parents.get(scope);
  }
  scriptNodesOfType(scope.body, "Identifier").forEach((reference) => {
    if (
      reference.type === "Identifier" &&
      reference.start > stored.start &&
      resolveLocalBinding(reference, reference.name, parents) === binding &&
      (stored === binding || writeDominatesReference(stored, reference, scope, parents)) &&
      !hasPriorAliasWrite(reference, binding, scope, parents, stored, false)
    ) {
      results.push(...resultAliases(reference, parents, seen));
    }
  });
  return results;
}

export function isInactivePath(
  node: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  for (let current = node; current && current !== owner; current = parents.get(current)) {
    if (expressionBranchIsInactive(parents.get(current), current)) return true;
  }
  return false;
}

export function generatorSlotIncludes(
  source: AnyNode,
  fn: AnyNode,
  variable: AnyNode,
  reference: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  const pattern = variable.id ?? variable.left;
  if (pattern?.type !== "ArrayPattern") return true;
  const path = patternPath(pattern, reference.name);
  if (!path?.length) return true;
  const yields: AnyNode[] = [];
  scriptNodesOfType(fn.body, "YieldExpression").forEach((node) => {
    if (
      node.type === "YieldExpression" &&
      containingFunction(node, parents) === fn &&
      !isInactivePath(node, fn, parents)
    )
      yields.push(node);
  });
  if (
    yields.some(
      (node) =>
        node.delegate ||
        parents.get(node)?.type !== "ExpressionStatement" ||
        parents.get(parents.get(node)) !== fn.body,
    )
  )
    return yields.some(
      (yielded) =>
        contributesToReturn(source, fn, parents, new Set(), yielded.argument) &&
        yields.reduce(
          (count, prior) =>
            count +
            (prior.end <= yielded.start && writeDominatesReference(prior, yielded, fn, parents)
              ? yieldCount(prior, parents)[0]
              : 0),
          0,
        ) <= Number(path[0]) &&
        (findAncestor(yielded, (node) =>
          [
            "ForStatement",
            "ForOfStatement",
            "ForInStatement",
            "WhileStatement",
            "DoWhileStatement",
          ].includes(node.type),
        ) ||
          yields.reduce(
            (count, prior) =>
              count +
              (prior.end <= yielded.start
                ? findAncestor(prior, (node) =>
                    [
                      "ForStatement",
                      "ForOfStatement",
                      "ForInStatement",
                      "WhileStatement",
                      "DoWhileStatement",
                    ].includes(node.type),
                  )
                  ? Infinity
                  : yieldCount(prior, parents)[1]
                : 0),
            0,
          ) >= Number(path[0])),
    );
  yields.sort((a, b) => a.start - b.start);
  const yielded = yields[Number(path[0])];
  return Boolean(yielded && contributesToReturn(source, fn, parents, new Set(), yielded.argument));
}

function yieldCount(
  node: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
): [number, number] {
  if (!node) return [0, 0];
  if (node.type === "YieldExpression") {
    if (!node.delegate) return [1, 1];
    const argument = unwrapExpression(node.argument);
    if (argument?.type === "ArrayExpression")
      return [
        argument.elements.filter((element: AnyNode) => element?.type !== "SpreadElement").length,
        argument.elements.some((element: AnyNode) => element?.type === "SpreadElement")
          ? Infinity
          : argument.elements.length,
      ];
    const fn =
      argument?.type === "CallExpression" ? resolveLocalValue(argument.callee, parents) : null;
    if (!fn?.generator || seen.has(fn)) return [0, Infinity];
    return yieldCount(fn.body, parents, new Set([...seen, fn]));
  }
  if (node.type === "ExpressionStatement") return yieldCount(node.expression, parents, seen);
  if (node.type === "IfStatement") {
    const test = unwrapExpression(node.test);
    if (test?.type === "Literal")
      return yieldCount(test.value ? node.consequent : node.alternate, parents, seen);
    const left = yieldCount(node.consequent, parents, new Set(seen));
    const right = yieldCount(node.alternate, parents, new Set(seen));
    return [Math.min(left[0], right[0]), Math.max(left[1], right[1])];
  }
  if (node.type === "BlockStatement") {
    const total: [number, number] = [0, 0];
    for (const statement of node.body) {
      if (["ReturnStatement", "ThrowStatement"].includes(statement.type)) break;
      const count = yieldCount(statement, parents, new Set(seen));
      total[0] += count[0];
      total[1] += count[1];
      let exits = false;
      walkScriptLocal(statement, (child) => {
        if (["ReturnStatement", "ThrowStatement"].includes(child.type)) exits = true;
      });
      if (exits) return [total[0], Infinity];
    }
    return total;
  }
  let produces = false;
  walkScriptLocal(node, (child) => {
    if (child.type === "YieldExpression") produces = true;
  });
  return [0, produces ? Infinity : 0];
}

export function reachesFirstYield(
  source: AnyNode,
  fn: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  const yields: AnyNode[] = [];
  scriptNodesOfType(fn.body, "YieldExpression").forEach((node) => {
    if (
      node.type === "YieldExpression" &&
      containingFunction(node, parents) === fn &&
      !isInactivePath(node, fn, parents)
    )
      yields.push(node);
  });
  return yields.some(
    (yielded) =>
      contributesToReturn(source, fn, parents, new Set(), yielded.argument) &&
      !yields.some(
        (prior) =>
          yieldCount(prior, parents)[0] > 0 &&
          prior.end <= yielded.start &&
          writeDominatesReference(prior, yielded, fn, parents),
      ),
  );
}

export function expressionBranchIsInactive(parent: AnyNode, current: AnyNode): boolean {
  const selector = unwrapExpression(
    ["ConditionalExpression", "IfStatement"].includes(parent?.type) ? parent.test : parent?.left,
  );
  if (selector?.type !== "Literal") return false;
  if (["ConditionalExpression", "IfStatement"].includes(parent.type))
    return current === (selector.value ? parent.alternate : parent.consequent);
  return (
    parent.type === "LogicalExpression" &&
    current === parent.right &&
    ((parent.operator === "&&" && !selector.value) ||
      (parent.operator === "||" && Boolean(selector.value)) ||
      (parent.operator === "??" && selector.value != null))
  );
}

export function asyncResultIsConsumed(
  node: AnyNode,
  parentOf: (node: AnyNode) => AnyNode,
  hasNativePromise: (node: AnyNode) => boolean,
  effectOnly = false,
): boolean {
  let awaited = false;
  for (let current = node; current; current = parentOf(current)) {
    const parent = parentOf(current);
    if (!parent) return awaited;
    if (parent.type === "SequenceExpression" && parent.expressions.at(-1) !== current) return false;
    if (parent.type === "UnaryExpression" && parent.operator === "void") return false;
    if (!awaited) {
      if (parent.type === "MemberExpression" && parent.object === current) {
        const chain = parentOf(parent);
        const method = parent.computed ? parent.property?.value : parent.property?.name;
        if (
          chain?.type !== "CallExpression" ||
          chain.callee !== parent ||
          !["then", "catch", "finally"].includes(method)
        )
          return false;
        if (
          !effectOnly &&
          method === "then" &&
          chain.arguments[0] &&
          chain.arguments[0].type !== "Literal"
        ) {
          const callbackParents = new WeakMap<AnyNode, AnyNode>();
          let root = chain;
          while (parentOf(root)) root = parentOf(root);
          walkScriptLocal(root, (child) => callbackParents.set(child, parentOf(child)));
          if (isUndefinedValue(unwrapExpression(chain.arguments[0]), callbackParents)) {
            current = parent;
            continue;
          }
          let callback = unwrapExpression(chain.arguments[0]);
          const bindings = new Set<AnyNode>();
          while (callback?.type === "Identifier") {
            const binding = resolveLocalBinding(callback, callback.name, callbackParents);
            if (!binding || bindings.has(binding)) return false;
            bindings.add(binding);
            const scope = containingFunction(chain, callbackParents) ?? root;
            if (hasPriorAliasWrite(chain, binding, scope, callbackParents)) return false;
            callback = unwrapExpression(
              binding.type === "VariableDeclarator" ? binding.init : binding,
            );
          }
          if (
            !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(
              callback?.type,
            )
          )
            return false;
          if (!parameterContributesToReturn(callback, 0, callbackParents)) return false;
        }
        current = parent;
        continue;
      }
      if (parent.type === "AwaitExpression") awaited = true;
      else if (parent.type === "ReturnStatement" || parent.type === "ArrowFunctionExpression") {
        let owner = parent;
        while (
          owner &&
          !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
            owner.type,
          )
        )
          owner = parentOf(owner);
        return Boolean(owner?.async) && !returnIsOverridden(parent, parentOf);
      } else if (
        ![
          "ParenthesizedExpression",
          "SequenceExpression",
          "TSSatisfiesExpression",
          "TSAsExpression",
          "TSNonNullExpression",
          "TSTypeAssertion",
          "TSInstantiationExpression",
        ].includes(parent.type)
      ) {
        if (
          parent.type === "CallExpression" &&
          parent.arguments[0] === current &&
          parent.callee?.type === "MemberExpression" &&
          parent.callee.object?.name === "Promise" &&
          (parent.callee.computed
            ? parent.callee.property?.value
            : parent.callee.property?.name) === "resolve" &&
          hasNativePromise(parent)
        )
          continue;
        if (parent.type !== "ArrayExpression") return false;
        const isAggregate = (aggregate: AnyNode): boolean =>
          aggregate?.type === "CallExpression" &&
          aggregate.callee?.type === "MemberExpression" &&
          aggregate.callee.object?.type === "Identifier" &&
          aggregate.callee.object.name === "Promise" &&
          (effectOnly ? ["all", "allSettled"] : ["all", "race", "any", "allSettled"]).includes(
            aggregate.callee.computed
              ? aggregate.callee.property?.value
              : aggregate.callee.property?.name,
          ) &&
          hasNativePromise(aggregate);
        const aggregate = parentOf(parent);
        if (aggregate?.arguments?.[0] !== parent || !isAggregate(aggregate)) {
          let root = parent;
          while (parentOf(root)) root = parentOf(root);
          const parents = new WeakMap<AnyNode, AnyNode>();
          walkScriptLocal(root, (child) => parents.set(child, parentOf(child)));
          let collected = false;
          walkScriptLocal(root, (candidate) => {
            if (
              isAggregate(candidate) &&
              candidate.start > parent.end &&
              containingFunction(candidate, parents) === containingFunction(parent, parents) &&
              resolveLocalValue(candidate.arguments[0], parents) === parent &&
              asyncResultIsConsumed(candidate, parentOf, hasNativePromise, effectOnly)
            )
              collected = true;
          });
          if (!collected) return false;
        }
        current = parent;
      }
    } else if (parent.type === "AssignmentExpression" && parent.right === current) {
      return true;
    } else if (
      [
        "VariableDeclarator",
        "ReturnStatement",
        "ArrowFunctionExpression",
        "VExpressionContainer",
      ].includes(parent.type)
    ) {
      return true;
    } else if (parent.type === "ExpressionStatement") return effectOnly;
  }
  return awaited;
}

export function isConsumedIterator(
  node: AnyNode,
  parentOf: (node: AnyNode) => AnyNode,
  hasNativeArray: (node: AnyNode) => boolean,
  reachesFirst: () => boolean,
): boolean {
  const parent = parentOf(node);
  const nextCall = parent && parentOf(parent);
  const value = nextCall && parentOf(nextCall);
  if (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    (parent.computed ? parent.property?.value : parent.property?.name) === "next" &&
    nextCall?.type === "CallExpression" &&
    nextCall.callee === parent &&
    value?.type === "MemberExpression" &&
    value.object === nextCall &&
    (value.computed ? value.property?.value : value.property?.name) === "value"
  )
    return reachesFirst();
  return (
    (parent?.type === "VariableDeclarator" &&
      parent.init === node &&
      parent.id?.type === "ArrayPattern" &&
      parent.id.elements.length > 0) ||
    (parent?.type === "AssignmentExpression" &&
      parent.right === node &&
      parent.left?.type === "ArrayPattern" &&
      parent.left.elements.length > 0) ||
    (parent?.type === "YieldExpression" && parent.delegate && parent.argument === node) ||
    (parent?.type === "SpreadElement" &&
      ["ArrayExpression", "CallExpression", "NewExpression"].includes(parentOf(parent)?.type)) ||
    (["ForOfStatement", "VForExpression"].includes(parent?.type) && parent.right === node) ||
    (parent?.type === "CallExpression" &&
      parent.arguments[0] === node &&
      parent.callee?.type === "MemberExpression" &&
      parent.callee.object?.name === "Array" &&
      (parent.callee.computed ? parent.callee.property?.value : parent.callee.property?.name) ===
        "from" &&
      hasNativeArray(parent))
  );
}
