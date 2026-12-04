import { findAncestor } from "../../../../../core/rule-authoring.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import {
  type FunctionNode,
  isFunctionNode,
  isUndefined,
  type Node,
  type NodeOf,
  memberName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { containingFunction, type Parents, resolveLocalBinding } from "./bindings.js";
import { unshadowedIn, resolveLocalValue, VALUE_WRAPPERS } from "./values.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import { patternPath } from "./projection.js";
import { parameterContributesToReturn, returnIsOverridden } from "./callbacks.js";
import {
  collectParents,
  globalMethodName,
  outermostSameExpression,
  type ParentLookup,
  parentOfLinked,
  rootOf,
  scopeBody,
  scriptParent,
  scriptRootOf,
} from "./flow-nodes.js";
import { isOneOf } from "../../../../../core/internal/utils.js";

type CallNode = NodeOf<"CallExpression">;
type YieldNode = NodeOf<"YieldExpression">;

const LOOP_STATEMENTS: ReadonlySet<string> = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

// Wrappers that pass a promise through unchanged.
const TRANSPARENT_PARENTS: ReadonlySet<string> = new Set([
  "ParenthesizedExpression",
  "SequenceExpression",
  "TSSatisfiesExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

export function resultAliases(node: Node, parents: Parents, seen = new Set<Node>()): Node[] {
  if (seen.has(node)) return [];
  seen.add(node);
  const results = [node];
  const array = parents.get(node);
  if (array?.type === "ArrayExpression" && array.elements.some((element) => element === node)) {
    const root = rootOf(array, parents);
    scriptNodesOfType(root, "CallExpression").forEach((aggregate) => {
      if (
        aggregate.start > array.end &&
        isOneOf(globalMethodName(aggregate.callee, "Promise"), [
          "all",
          "race",
          "any",
          "allSettled",
        ]) &&
        !resolveLocalBinding(aggregate, "Promise", parents) &&
        containingFunction(aggregate, parents) === containingFunction(array, parents) &&
        resolveLocalValue(aggregate.arguments.at(0), parents) === array
      )
        results.push(...resultAliases(aggregate, parents, seen));
    });
  }
  const expression = outermostSameExpression(node, parents);
  const stored = parents.get(expression);
  let binding: Node | null;
  if (
    stored?.type === "VariableDeclarator" &&
    stored.id.type === "Identifier" &&
    stored.init === expression
  )
    binding = stored;
  else if (
    stored?.type === "AssignmentExpression" &&
    stored.left.type === "Identifier" &&
    stored.operator === "=" &&
    stored.right === expression
  )
    binding = resolveLocalBinding(stored, stored.left.name, parents);
  else return results;
  if (!binding) return results;
  const scope = containingFunction(binding, parents) ?? rootOf(binding, parents);
  scriptNodesOfType(scopeBody(scope), "Identifier").forEach((reference) => {
    if (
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
  node: Node,
  owner: Node | null | undefined,
  parents: Parents,
): boolean {
  for (
    let current: Node | undefined = node;
    current && current !== owner;
    current = parents.get(current)
  ) {
    if (expressionBranchIsInactive(parents.get(current), current)) return true;
  }
  return false;
}

// The yields of `fn` that run in `fn` itself, on a branch that is not inactive.
function activeYields(fn: FunctionNode, parents: Parents): YieldNode[] {
  return scriptNodesOfType(fn.body, "YieldExpression").filter(
    (node) => containingFunction(node, parents) === fn && !isInactivePath(node, fn, parents),
  );
}

export function generatorSlotIncludes(
  source: Node,
  fn: FunctionNode,
  variable: NodeOf<"VariableDeclarator" | "AssignmentExpression">,
  reference: NodeOf<"Identifier">,
  parents: Parents,
): boolean {
  const pattern = variable.type === "VariableDeclarator" ? variable.id : variable.left;
  if (pattern.type !== "ArrayPattern") return true;
  const path = patternPath(pattern, reference.name);
  if (!path?.length) return true;
  const yields = activeYields(fn, parents);
  if (
    yields.some((node) => {
      const statement = parents.get(node);
      return (
        node.delegate ||
        statement?.type !== "ExpressionStatement" ||
        parents.get(statement) !== fn.body
      );
    })
  )
    return yields.some(
      (yielded) =>
        contributesToReturn(source, fn, parents, new Set(), yielded.argument ?? undefined) &&
        yields.reduce(
          (count, prior) =>
            count +
            (prior.end <= yielded.start && writeDominatesReference(prior, yielded, fn, parents)
              ? yieldCount(prior, parents)[0]
              : 0),
          0,
        ) <= Number(path[0]) &&
        (findAncestor(yielded, (node) => LOOP_STATEMENTS.has(node.type)) !== null ||
          yields.reduce(
            (count, prior) =>
              count +
              (prior.end <= yielded.start
                ? findAncestor(prior, (node) => LOOP_STATEMENTS.has(node.type)) !== null
                  ? Infinity
                  : yieldCount(prior, parents)[1]
                : 0),
            0,
          ) >= Number(path[0])),
    );
  yields.sort((a, b) => a.start - b.start);
  const yielded = yields.at(Number(path[0]));
  return Boolean(
    yielded && contributesToReturn(source, fn, parents, new Set(), yielded.argument ?? undefined),
  );
}

function yieldCount(
  node: Node | null | undefined,
  parents: Parents,
  seen = new Set<Node>(),
): [number, number] {
  if (!node) return [0, 0];
  if (node.type === "YieldExpression") {
    if (!node.delegate) return [1, 1];
    const argument = unwrapExpression(node.argument, VALUE_WRAPPERS);
    if (argument?.type === "ArrayExpression")
      return [
        argument.elements.filter((element) => element?.type !== "SpreadElement").length,
        argument.elements.some((element) => element?.type === "SpreadElement")
          ? Infinity
          : argument.elements.length,
      ];
    const fn =
      argument?.type === "CallExpression" ? resolveLocalValue(argument.callee, parents) : null;
    if (!fn || !isFunctionNode(fn) || !fn.generator || seen.has(fn)) return [0, Infinity];
    return yieldCount(fn.body, parents, new Set([...seen, fn]));
  }
  if (node.type === "ExpressionStatement") return yieldCount(node.expression, parents, seen);
  if (node.type === "IfStatement") {
    const test = unwrapExpression(node.test, VALUE_WRAPPERS);
    if (test.type === "Literal")
      return yieldCount(test.value ? node.consequent : node.alternate, parents, seen);
    const left = yieldCount(node.consequent, parents, new Set(seen));
    const right = yieldCount(node.alternate, parents, new Set(seen));
    return [Math.min(left[0], right[0]), Math.max(left[1], right[1])];
  }
  if (node.type === "BlockStatement") {
    const total: [number, number] = [0, 0];
    for (const statement of node.body) {
      if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement") break;
      const count = yieldCount(statement, parents, new Set(seen));
      total[0] += count[0];
      total[1] += count[1];
      if (scriptNodesOfType(statement, "ReturnStatement", "ThrowStatement").length > 0)
        return [total[0], Infinity];
    }
    return total;
  }
  return [0, scriptNodesOfType(node, "YieldExpression").length > 0 ? Infinity : 0];
}

export function reachesFirstYield(source: Node, fn: FunctionNode, parents: Parents): boolean {
  const yields = activeYields(fn, parents);
  return yields.some(
    (yielded) =>
      contributesToReturn(source, fn, parents, new Set(), yielded.argument ?? undefined) &&
      !yields.some(
        (prior) =>
          yieldCount(prior, parents)[0] > 0 &&
          prior.end <= yielded.start &&
          writeDominatesReference(prior, yielded, fn, parents),
      ),
  );
}

export function expressionBranchIsInactive(parent: Node | undefined, current: Node): boolean {
  if (parent?.type === "ConditionalExpression" || parent?.type === "IfStatement") {
    const selector = unwrapExpression(parent.test, VALUE_WRAPPERS);
    if (selector.type !== "Literal") return false;
    return current === (selector.value ? parent.alternate : parent.consequent);
  }
  if (parent?.type !== "LogicalExpression") return false;
  const selector = unwrapExpression(parent.left, VALUE_WRAPPERS);
  return (
    selector.type === "Literal" &&
    current === parent.right &&
    ((parent.operator === "&&" && !selector.value) ||
      (parent.operator === "||" && Boolean(selector.value)) ||
      (parent.operator === "??" && selector.value != null))
  );
}

// Whether the callback of a `.then(callback)` link hands its first parameter's value back.
function thenCallbackKeepsResult(
  chain: CallNode,
  handler: Node,
  root: Node,
  callbackParents: Parents,
): boolean {
  let callback: Node | null | undefined = unwrapExpression(handler, VALUE_WRAPPERS);
  const bindings = new Set<Node>();
  while (callback?.type === "Identifier") {
    const binding = resolveLocalBinding(callback, callback.name, callbackParents);
    if (!binding || bindings.has(binding)) return false;
    bindings.add(binding);
    const scope = containingFunction(chain, callbackParents) ?? root;
    if (hasPriorAliasWrite(chain, binding, scope, callbackParents)) return false;
    callback = unwrapExpression(
      binding.type === "VariableDeclarator" ? binding.init : binding,
      VALUE_WRAPPERS,
    );
  }
  if (!isFunctionNode(callback)) return false;
  return parameterContributesToReturn(callback, 0, callbackParents);
}

export function asyncResultIsConsumed(
  node: Node,
  parentOf: ParentLookup,
  hasNativePromise: (node: Node) => boolean,
  effectOnly = false,
): boolean {
  let awaited = false;
  for (let current: Node | undefined = node; current; current = scriptParent(parentOf, current)) {
    const parent = parentOf(current);
    if (!parent) return awaited;
    if (parent.type === "SequenceExpression" && parent.expressions.at(-1) !== current) return false;
    if (parent.type === "UnaryExpression" && parent.operator === "void") return false;
    if (!awaited) {
      if (parent.type === "MemberExpression" && parent.object === current) {
        const chain = parentOf(parent);
        const method = memberName(parent);
        if (
          chain?.type !== "CallExpression" ||
          chain.callee !== parent ||
          !isOneOf(method, ["then", "catch", "finally"])
        )
          return false;
        const handler = chain.arguments.at(0);
        if (!effectOnly && method === "then" && handler && handler.type !== "Literal") {
          const root = scriptRootOf(chain, parentOf);
          const callbackParents = collectParents(root, parentOf);
          if (
            !isUndefined(
              unwrapExpression(handler, VALUE_WRAPPERS),
              unshadowedIn(callbackParents),
            ) &&
            !thenCallbackKeepsResult(chain, handler, root, callbackParents)
          )
            return false;
        }
        current = parent;
        continue;
      }
      if (parent.type === "AwaitExpression") awaited = true;
      else if (parent.type === "ReturnStatement" || parent.type === "ArrowFunctionExpression") {
        let owner: Node | undefined = parent;
        while (owner && !isFunctionNode(owner)) owner = scriptParent(parentOf, owner);
        return owner !== undefined && owner.async && !returnIsOverridden(parent, parentOf);
      } else if (!TRANSPARENT_PARENTS.has(parent.type)) {
        if (
          parent.type === "CallExpression" &&
          parent.arguments.at(0) === current &&
          globalMethodName(parent.callee, "Promise") === "resolve" &&
          hasNativePromise(parent)
        )
          continue;
        if (parent.type !== "ArrayExpression") return false;
        const isAggregate = (aggregate: Node | undefined): aggregate is CallNode =>
          aggregate?.type === "CallExpression" &&
          isOneOf(
            globalMethodName(aggregate.callee, "Promise"),
            effectOnly ? ["all", "allSettled"] : ["all", "race", "any", "allSettled"],
          ) &&
          hasNativePromise(aggregate);
        const aggregate = parentOf(parent);
        const direct =
          aggregate?.type === "CallExpression" &&
          aggregate.arguments.at(0) === parent &&
          isAggregate(aggregate);
        if (!direct) {
          const root = scriptRootOf(parent, parentOf);
          const parents = collectParents(root, parentOf);
          const collected = scriptNodesOfType(root, "CallExpression").some(
            (candidate) =>
              isAggregate(candidate) &&
              candidate.start > parent.end &&
              containingFunction(candidate, parents) === containingFunction(parent, parents) &&
              resolveLocalValue(candidate.arguments.at(0), parents) === parent &&
              asyncResultIsConsumed(candidate, parentOf, hasNativePromise, effectOnly),
          );
          if (!collected) return false;
        }
        current = parent;
      }
    } else if (parent.type === "AssignmentExpression" && parent.right === current) {
      return true;
    } else if (
      parent.type === "VariableDeclarator" ||
      parent.type === "ReturnStatement" ||
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "VExpressionContainer"
    ) {
      return true;
    } else if (parent.type === "ExpressionStatement") return effectOnly;
  }
  return awaited;
}

export function isConsumedIterator(
  node: Node,
  parentOf: ParentLookup,
  hasNativeArray: (node: Node) => boolean,
  reachesFirst: () => boolean,
): boolean {
  const parent = parentOf(node);
  const nextCall = parentOfLinked(parentOf, parent);
  const value = parentOfLinked(parentOf, nextCall);
  if (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    memberName(parent) === "next" &&
    nextCall?.type === "CallExpression" &&
    nextCall.callee === parent &&
    value?.type === "MemberExpression" &&
    value.object === nextCall &&
    memberName(value) === "value"
  )
    return reachesFirst();
  return (
    (parent?.type === "VariableDeclarator" &&
      parent.init === node &&
      parent.id.type === "ArrayPattern" &&
      parent.id.elements.length > 0) ||
    (parent?.type === "AssignmentExpression" &&
      parent.right === node &&
      parent.left.type === "ArrayPattern" &&
      parent.left.elements.length > 0) ||
    (parent?.type === "YieldExpression" && parent.delegate && parent.argument === node) ||
    (parent?.type === "SpreadElement" &&
      isOneOf(parentOf(parent)?.type, ["ArrayExpression", "CallExpression", "NewExpression"])) ||
    ((parent?.type === "ForOfStatement" || parent?.type === "VForExpression") &&
      parent.right === node) ||
    (parent?.type === "CallExpression" &&
      parent.arguments.at(0) === node &&
      globalMethodName(parent.callee, "Array") === "from" &&
      hasNativeArray(parent))
  );
}
