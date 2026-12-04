import { walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { memoizeAnalysis, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { type PathKey, pathKey } from "./path-key.js";
import { expressionBranchIsInactive } from "./async-results.js";
import { resolveLocalValue, VALUE_WRAPPERS } from "./values.js";
import {
  alwaysReplacesCompletion,
  invocationMethod,
  parameterContributesToReturn,
  returnIsOverridden,
} from "./callbacks.js";
import {
  containingFunction,
  type Parents,
  patternBinds,
  resolveLocalBinding,
  UNBOUNDED_REFERENCE,
} from "./bindings.js";
import { projectionIncludes } from "./projection.js";

/** A node, or the unbounded position that sits after every write. */
type Reference = Node | typeof UNBOUNDED_REFERENCE;

/** What a function or the program runs: its body. */
function bodyOf(owner: Node): Node | Node[] | null | undefined {
  return isFunctionNode(owner) || owner.type === "Program" ? owner.body : undefined;
}

/** The function an owner is, or null for the program. */
function functionOf(owner: Node): FunctionNode | null {
  return isFunctionNode(owner) ? owner : null;
}

const returnContributions = new WeakMap<object, Map<unknown, unknown>>();

export function contributesToReturn(
  node: Node,
  owner: FunctionNode,
  parents: Parents,
  seen = new Set<Node>(),
  sink?: Node,
): boolean {
  if (seen.size) return computeContributesToReturn(node, owner, parents, seen, sink);
  return memoizeAnalysis(returnContributions, parents, [node, owner, sink], () =>
    computeContributesToReturn(node, owner, parents, seen, sink),
  );
}

function computeContributesToReturn(
  node: Node,
  owner: FunctionNode,
  parents: Parents,
  seen: Set<Node>,
  sink?: Node,
): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  for (
    let current: Node | undefined = node;
    current && current !== owner;
    current = parents.get(current)
  ) {
    if (current === sink) return true;
    const parent = parents.get(current);
    if (
      parent?.type === "ExpressionStatement" ||
      (parent?.type === "UnaryExpression" && parent.operator === "void")
    )
      return false;
    if (parent?.type === "SequenceExpression" && parent.expressions.at(-1) !== current)
      return false;
    if (parent && expressionBranchIsInactive(parent, current)) return false;
    if (parent?.type === "CallExpression") {
      const args: readonly Node[] = parent.arguments;
      if (args.includes(current)) {
        const fn = resolveLocalValue(parent.callee, parents);
        if (
          isFunctionNode(fn) &&
          !parameterContributesToReturn(fn, args.indexOf(current), parents, seen, [node, current])
        )
          return false;
      }
    }

    if (
      (parent?.type === "VariableDeclarator" && parent.init === current) ||
      (parent?.type === "AssignmentPattern" && parent.right === current) ||
      (parent?.type === "AssignmentExpression" && parent.right === current)
    ) {
      let identifier: Node = parent.type === "VariableDeclarator" ? parent.id : parent.left;
      while (identifier.type === "MemberExpression")
        identifier = unwrapExpression(identifier.object, VALUE_WRAPPERS);
      let returned = false;
      for (const reference of scriptNodesOfType(owner.body, "Identifier")) {
        if (
          reference.start <= parent.start ||
          !patternBinds(identifier, reference.name) ||
          !projectionIncludes(node, parent, reference, parents)
        )
          continue;
        const binding =
          parent.type === "VariableDeclarator"
            ? parent
            : resolveLocalBinding(parent, reference.name, parents);
        if (
          binding &&
          resolveLocalBinding(reference, reference.name, parents) === binding &&
          !hasPriorAliasWrite(reference, binding, owner, parents, parent) &&
          contributesToReturn(reference, owner, parents, seen, sink)
        )
          returned = true;
      }
      return returned;
    }
    if (parent?.type === "MemberExpression" && parent.property === current && !parent.computed)
      return false;
    if (parent?.type === "Property" && parent.key === current && !parent.computed) return false;
    if (isFunctionNode(parent) && parent !== owner) return false;
    if (
      (parent?.type === "IfStatement" && parent.test === current) ||
      (parent?.type === "SwitchStatement" && parent.discriminant === current) ||
      (parent?.type === "SwitchCase" && parent.test === current)
    ) {
      const branch = parent.type === "SwitchCase" ? parents.get(parent) : parent;
      const selectsReturn = scriptNodesOfType(branch, "ReturnStatement").some(
        (statement) => containingFunction(statement, parents) === owner,
      );
      if (selectsReturn) return !returnsSameLiteral(owner, parents);
    }
    if (parent?.type === "YieldExpression" && owner.generator) return !sink;
    if (parent?.type === "ReturnStatement")
      return (
        containingFunction(parent, parents) === owner &&
        !owner.generator &&
        !returnIsOverridden(parent, (node) => parents.get(node))
      );
    if (parent === owner)
      return (
        owner.type === "ArrowFunctionExpression" &&
        owner.body === current &&
        current.type !== "BlockStatement"
      );
  }
  return false;
}

function isInertExpression(node: Node): boolean {
  if (node.type === "Literal") return true;
  if (node.type === "UnaryExpression" && node.operator !== "delete")
    return isInertExpression(node.argument);
  if (node.type === "BinaryExpression" || node.type === "LogicalExpression")
    return isInertExpression(node.left) && isInertExpression(node.right);
  if (node.type === "ConditionalExpression")
    return [node.test, node.consequent, node.alternate].every((part) => isInertExpression(part));
  if (node.type === "SequenceExpression")
    return node.expressions.every((part) => isInertExpression(part));
  return false;
}

function returnsSameLiteral(owner: FunctionNode, parents: Parents): boolean {
  const alwaysReturns = (statement: Node | null | undefined): boolean => {
    if (statement?.type === "ReturnStatement") return true;
    if (statement?.type === "BlockStatement") return alwaysReturns(statement.body.at(-1));
    return (
      statement?.type === "IfStatement" &&
      alwaysReturns(statement.consequent) &&
      alwaysReturns(statement.alternate)
    );
  };
  if (!alwaysReturns(owner.body)) return false;
  const inertLocalAssignment = (node: Node): boolean => {
    if (
      node.type !== "AssignmentExpression" ||
      node.operator !== "=" ||
      node.left.type !== "Identifier" ||
      !isInertExpression(node.right)
    )
      return false;
    const binding = resolveLocalBinding(node, node.left.name, parents);
    return binding?.type === "VariableDeclarator" && containingFunction(binding, parents) === owner;
  };
  const statements: Node[] = [];
  walkScriptLocal(owner.body, (statement) => statements.push(statement));
  let seenReturn = false;
  let firstValue: unknown;
  let same = true;
  for (const statement of statements) {
    if (containingFunction(statement, parents) !== owner) continue;
    if (
      (statement.type === "ExpressionStatement" &&
        !isInertExpression(statement.expression) &&
        !inertLocalAssignment(statement.expression)) ||
      (statement.type === "VariableDeclarator" &&
        statement.init &&
        !isInertExpression(statement.init)) ||
      ((statement.type === "AssignmentExpression" ||
        statement.type === "UpdateExpression" ||
        statement.type === "ThrowStatement") &&
        !inertLocalAssignment(statement))
    )
      same = false;
    if (statement.type !== "ReturnStatement") continue;
    const argument = statement.argument;
    let value: unknown;
    if (
      !argument ||
      (argument.type === "Identifier" &&
        argument.name === "undefined" &&
        !resolveLocalBinding(argument, "undefined", parents))
    )
      value = undefined;
    else if (argument.type === "Literal" && !("regex" in argument)) value = argument.value;
    else {
      same = false;
      continue;
    }
    if (seenReturn && !Object.is(firstValue, value)) same = false;
    seenReturn = true;
    firstValue = value;
  }
  return same && seenReturn;
}

const priorAliasWrites = new WeakMap<object, Map<unknown, unknown>>();

/** The name `reference` spells, else the one `binding` declares or assigns. */
function aliasName(reference: Reference, binding: Node): string | undefined {
  if ("type" in reference && reference.type === "Identifier") return reference.name;
  if ("id" in binding && binding.id?.type === "Identifier") return binding.id.name;
  if ("left" in binding && binding.left.type === "Identifier") return binding.left.name;
  return undefined;
}

export function hasPriorAliasWrite(
  reference: Reference,
  binding: Node,
  owner: Node,
  parents: Parents,
  source = binding,
  requireDominance = true,
): boolean {
  return memoizeAnalysis(
    priorAliasWrites,
    parents,
    [reference, binding, owner, source, requireDominance],
    () => computePriorAliasWrite(reference, binding, owner, parents, source, requireDominance),
  );
}

function computePriorAliasWrite(
  reference: Reference,
  binding: Node,
  owner: Node,
  parents: Parents,
  source: Node,
  requireDominance: boolean,
): boolean {
  const name = aliasName(reference, binding);
  const ownerFunction = functionOf(owner);
  const storedPath: PathKey[] = [];
  if (source.type === "AssignmentExpression") {
    let target: Node = source.left;
    while (target.type === "MemberExpression") {
      const key = pathKey(target.property, target.computed, parents);
      if (key === undefined) break;
      storedPath.unshift(key);
      target = unwrapExpression(target.object, VALUE_WRAPPERS);
    }
  }
  let reassigned = false;
  scriptNodesOfType(
    bodyOf(owner),
    "AssignmentExpression",
    "UpdateExpression",
    "ForInStatement",
    "ForOfStatement",
  ).forEach((write) => {
    const target = write.type === "UpdateExpression" ? write.argument : write.left;
    const rebinds =
      name !== undefined &&
      patternBinds(target, name) &&
      resolveLocalBinding(write, name, parents) === binding;
    const memberWrite =
      storedPath.length > 0 && write.type === "AssignmentExpression" && write.operator === "=";
    // Writes to other bindings cannot reassign this one, so skip their invocation scans.
    if (!rebinds && !(memberWrite && target.type === "MemberExpression")) return;
    const nested = containingFunction(write, parents);
    let effectiveWrite: Node = write;
    if (nested !== ownerFunction) {
      const statement = parents.get(write);
      const nestedBody = nested?.body;
      if (
        !nested ||
        nested.async ||
        nested.generator ||
        containingFunction(nested, parents) !== ownerFunction ||
        statement?.type !== "ExpressionStatement" ||
        nestedBody?.type !== "BlockStatement" ||
        parents.get(statement) !== nestedBody ||
        nestedBody.body.some((item) => item.start < write.start && alwaysReplacesCompletion(item))
      )
        return;
      let invocation: Node | undefined;
      for (const candidate of ownedCalls(owner, parents)) {
        const method = invocationMethod(candidate.callee);
        const callee =
          method && candidate.callee.type === "MemberExpression"
            ? candidate.callee.object
            : candidate.callee;
        if (
          candidate.start > source.start &&
          candidate.start < reference.start &&
          nested.start < candidate.start &&
          resolveLocalValue(callee, parents) === nested &&
          writeDominatesReference(candidate, reference, owner, parents)
        )
          invocation = candidate;
      }
      if (!invocation || !writeDominatesReference(write, UNBOUNDED_REFERENCE, nested, parents))
        return;
      effectiveWrite = invocation;
    }
    if (effectiveWrite.start >= reference.start || effectiveWrite.start <= source.start) return;
    let replacesMember = false;
    if (memberWrite) {
      const writtenPath: PathKey[] = [];
      let object: Node = target;
      while (object.type === "MemberExpression") {
        const key = pathKey(object.property, object.computed, parents);
        if (key === undefined) break;
        writtenPath.unshift(key);
        object = unwrapExpression(object.object, VALUE_WRAPPERS);
      }
      let root: Node | null = object;
      const aliases = new Set<Node>();
      while (root?.type === "Identifier") {
        const alias = resolveLocalBinding(root, root.name, parents);
        if (alias === binding) {
          if (hasPriorAliasWrite(write, binding, owner, parents, root)) return;
          break;
        }
        if (
          alias?.type !== "VariableDeclarator" ||
          alias.id.type !== "Identifier" ||
          aliases.has(alias) ||
          alias.start >= write.start ||
          !writeDominatesReference(alias, write, owner, parents) ||
          hasPriorAliasWrite(root, alias, owner, parents, alias, false)
        )
          return;
        aliases.add(alias);
        root = unwrapExpression(alias.init, VALUE_WRAPPERS);
      }
      replacesMember =
        root?.type === "Identifier" &&
        resolveLocalBinding(root, root.name, parents) === binding &&
        writtenPath.length > 0 &&
        writtenPath.every((key, index) => storedPath[index] === key);
    }
    if (
      (rebinds || replacesMember) &&
      (!requireDominance || writeDominatesReference(effectiveWrite, reference, owner, parents))
    )
      reassigned = true;
  });
  return reassigned;
}

const ownedCallLists = new WeakMap<object, Map<unknown, unknown>>();

function ownedCalls(owner: Node, parents: Parents) {
  return memoizeAnalysis(ownedCallLists, parents, [owner], () =>
    scriptNodesOfType(bodyOf(owner), "CallExpression").filter(
      (call) => containingFunction(call, parents) === functionOf(owner),
    ),
  );
}

const DOMINANCE_BARRIERS: ReadonlySet<string> = new Set([
  "SwitchCase",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "CatchClause",
  "TryStatement",
]);

export function writeDominatesReference(
  write: Node,
  reference: Reference,
  owner: Node,
  parents: Parents,
  invocation?: NodeOf<"CallExpression">,
): boolean {
  const referenceAncestors = new Set<Reference>();
  for (
    let node: Reference | undefined = reference;
    node && node !== owner;
    node = "type" in node ? parents.get(node) : undefined
  )
    referenceAncestors.add(node);
  for (let node: Node | undefined = write; node && node !== owner; node = parents.get(node)) {
    const parent = parents.get(node);
    if (referenceAncestors.has(node)) return true;
    if (parent?.type === "IfStatement" || parent?.type === "ConditionalExpression") {
      if (node !== parent.test && !referenceAncestors.has(node)) {
        let test: Node | null | undefined = unwrapExpression(parent.test, VALUE_WRAPPERS);
        if (invocation && test.type === "Identifier") {
          const parameterName = test;
          const index = isFunctionNode(owner)
            ? owner.params.findIndex(
                (parameter) =>
                  parameter === resolveLocalBinding(parameterName, parameterName.name, parents),
              )
            : -1;
          if (index >= 0) test = unwrapExpression(invocation.arguments.at(index), VALUE_WRAPPERS);
        }
        if (
          test?.type !== "Literal" ||
          node !== (test.value ? parent.consequent : parent.alternate)
        )
          return false;
      }
    }
    if (parent && DOMINANCE_BARRIERS.has(parent.type)) return false;
    if (parent?.type === "LogicalExpression" && parent.right === node) return false;
  }
  return true;
}
