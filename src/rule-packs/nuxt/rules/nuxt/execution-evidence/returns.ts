import { type AnyNode, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { memoizeAnalysis, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { expressionBranchIsInactive } from "./async-results.js";
import { resolveLocalValue, unwrapExpression } from "./values.js";
import {
  alwaysReplacesCompletion,
  invocationMethod,
  parameterContributesToReturn,
  returnIsOverridden,
} from "./callbacks.js";
import { containingFunction, patternBinds, resolveLocalBinding } from "./bindings.js";
import { projectionIncludes } from "./projection.js";

const returnContributions = new WeakMap<object, Map<unknown, unknown>>();

export function contributesToReturn(
  node: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen = new Set<AnyNode>(),
  sink?: AnyNode,
): boolean {
  if (seen.size) return computeContributesToReturn(node, owner, parents, seen, sink);
  return memoizeAnalysis(returnContributions, parents, [node, owner, sink], () =>
    computeContributesToReturn(node, owner, parents, seen, sink),
  );
}

function computeContributesToReturn(
  node: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  seen: Set<AnyNode>,
  sink?: AnyNode,
): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  for (let current = node; current && current !== owner; current = parents.get(current)) {
    if (current === sink) return true;
    const parent = parents.get(current);
    if (
      parent?.type === "ExpressionStatement" ||
      (parent?.type === "UnaryExpression" && parent.operator === "void")
    )
      return false;
    if (parent?.type === "SequenceExpression" && parent.expressions.at(-1) !== current)
      return false;
    if (expressionBranchIsInactive(parent, current)) return false;
    if (parent?.type === "CallExpression" && parent.arguments.includes(current)) {
      const fn = resolveLocalValue(parent.callee, parents);
      if (
        ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
          fn?.type,
        ) &&
        !parameterContributesToReturn(fn, parent.arguments.indexOf(current), parents, seen, [
          node,
          current,
        ])
      )
        return false;
    }

    if (
      (parent?.type === "VariableDeclarator" && parent.init === current) ||
      (parent?.type === "AssignmentPattern" && parent.right === current) ||
      (parent?.type === "AssignmentExpression" && parent.right === current)
    ) {
      let identifier = parent.id ?? parent.left;
      while (identifier?.type === "MemberExpression")
        identifier = unwrapExpression(identifier.object);
      let returned = false;
      scriptNodesOfType(owner.body, "Identifier").forEach((reference) => {
        if (
          reference.type !== "Identifier" ||
          reference.start <= parent.start ||
          !patternBinds(identifier, reference.name) ||
          !projectionIncludes(node, parent, reference, parents)
        )
          return;
        const binding = ["AssignmentExpression", "AssignmentPattern"].includes(parent.type)
          ? resolveLocalBinding(parent, reference.name, parents)
          : parent;
        if (
          binding &&
          resolveLocalBinding(reference, reference.name, parents) === binding &&
          !hasPriorAliasWrite(reference, binding, owner, parents, parent) &&
          contributesToReturn(reference, owner, parents, seen, sink)
        )
          returned = true;
      });
      return returned;
    }
    if (parent?.type === "MemberExpression" && parent.property === current && !parent.computed)
      return false;
    if (parent?.type === "Property" && parent.key === current && !parent.computed) return false;
    if (
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
        parent?.type,
      ) &&
      parent !== owner
    )
      return false;
    if (
      (parent?.type === "IfStatement" && parent.test === current) ||
      (parent?.type === "SwitchStatement" && parent.discriminant === current) ||
      (parent?.type === "SwitchCase" && parent.test === current)
    ) {
      let selectsReturn = false;
      const branch = parent.type === "SwitchCase" ? parents.get(parent) : parent;
      scriptNodesOfType(branch, "ReturnStatement").forEach((statement) => {
        if (
          statement.type === "ReturnStatement" &&
          containingFunction(statement, parents) === owner
        )
          selectsReturn = true;
      });
      if (selectsReturn) return !returnsSameLiteral(owner, parents);
    }
    if (parent?.type === "YieldExpression" && owner.generator) return !sink;
    if (parent?.type === "ReturnStatement") {
      let scope = parent;
      while (
        scope &&
        !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
          scope.type,
        )
      )
        scope = parents.get(scope);
      return (
        scope === owner &&
        !owner.generator &&
        !returnIsOverridden(parent, (node) => parents.get(node))
      );
    }
    if (parent === owner)
      return (
        owner.type === "ArrowFunctionExpression" &&
        owner.body === current &&
        current.type !== "BlockStatement"
      );
  }
  return false;
}

function isInertExpression(node: AnyNode): boolean {
  if (!node) return true;
  if (node.type === "Literal") return true;
  if (node.type === "UnaryExpression" && node.operator !== "delete")
    return isInertExpression(node.argument);
  if (["BinaryExpression", "LogicalExpression"].includes(node.type))
    return isInertExpression(node.left) && isInertExpression(node.right);
  if (node.type === "ConditionalExpression")
    return [node.test, node.consequent, node.alternate].every(isInertExpression);
  if (node.type === "SequenceExpression") return node.expressions.every(isInertExpression);
  return false;
}

function returnsSameLiteral(owner: AnyNode, parents: WeakMap<AnyNode, AnyNode>): boolean {
  const alwaysReturns = (statement: AnyNode): boolean => {
    if (statement?.type === "ReturnStatement") return true;
    if (statement?.type === "BlockStatement") return alwaysReturns(statement.body.at(-1));
    return (
      statement?.type === "IfStatement" &&
      alwaysReturns(statement.consequent) &&
      alwaysReturns(statement.alternate)
    );
  };
  if (!alwaysReturns(owner.body)) return false;
  const inertLocalAssignment = (node: AnyNode): boolean => {
    if (
      node?.type !== "AssignmentExpression" ||
      node.operator !== "=" ||
      node.left?.type !== "Identifier" ||
      !isInertExpression(node.right)
    )
      return false;
    const binding = resolveLocalBinding(node, node.left.name, parents);
    return binding?.type === "VariableDeclarator" && containingFunction(binding, parents) === owner;
  };
  let first: AnyNode;
  let same = true;
  walkScriptLocal(owner.body, (statement) => {
    if (containingFunction(statement, parents) !== owner) return;
    if (
      (statement.type === "ExpressionStatement" &&
        !isInertExpression(statement.expression) &&
        !inertLocalAssignment(statement.expression)) ||
      (statement.type === "VariableDeclarator" &&
        statement.init &&
        !isInertExpression(statement.init)) ||
      (["AssignmentExpression", "UpdateExpression", "ThrowStatement"].includes(statement.type) &&
        !inertLocalAssignment(statement))
    )
      same = false;
    if (statement.type !== "ReturnStatement") return;
    const argument = statement.argument;
    const value =
      !argument ||
      (argument.type === "Identifier" &&
        argument.name === "undefined" &&
        !resolveLocalBinding(argument, "undefined", parents))
        ? { type: "Literal", value: undefined }
        : argument;
    if (value?.type !== "Literal" || value.regex) {
      same = false;
      return;
    }
    if (first && !Object.is(first.value, value.value)) same = false;
    first = value;
  });
  return same && !!first;
}

const priorAliasWrites = new WeakMap<object, Map<unknown, unknown>>();

export function hasPriorAliasWrite(
  reference: AnyNode,
  binding: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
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
  reference: AnyNode,
  binding: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  source: AnyNode,
  requireDominance: boolean,
): boolean {
  const name = reference.name ?? binding.id?.name ?? binding.left?.name;
  const storedPath: string[] = [];
  if (source.type === "AssignmentExpression") {
    let target = source.left;
    while (target?.type === "MemberExpression") {
      const key = target.computed ? target.property?.value : target.property?.name;
      if (key === undefined) break;
      storedPath.unshift(String(key));
      target = unwrapExpression(target.object);
    }
  }
  let reassigned = false;
  scriptNodesOfType(
    owner.body,
    "AssignmentExpression",
    "UpdateExpression",
    "ForInStatement",
    "ForOfStatement",
  ).forEach((write) => {
    const target =
      write.type === "AssignmentExpression"
        ? write.left
        : write.type === "UpdateExpression"
          ? write.argument
          : ["ForInStatement", "ForOfStatement"].includes(write.type)
            ? write.left
            : null;
    const rebinds =
      patternBinds(target, name) && resolveLocalBinding(write, name, parents) === binding;
    const memberWrite =
      storedPath.length > 0 && write.type === "AssignmentExpression" && write.operator === "=";
    // Writes to other bindings cannot reassign this one, so skip their invocation scans.
    if (!rebinds && !(memberWrite && target?.type === "MemberExpression")) return;
    const nested = containingFunction(write, parents);
    let effectiveWrite = write;
    if (nested !== (owner.type === "Program" ? null : owner)) {
      if (
        !nested ||
        nested.async ||
        nested.generator ||
        containingFunction(nested, parents) !== (owner.type === "Program" ? null : owner) ||
        parents.get(write)?.type !== "ExpressionStatement" ||
        parents.get(parents.get(write)) !== nested.body ||
        nested.body.body.some(
          (statement: AnyNode) =>
            statement.start < write.start && alwaysReplacesCompletion(statement),
        )
      )
        return;
      let invocation: AnyNode;
      ownedCalls(owner, parents).forEach((candidate) => {
        const method = invocationMethod(candidate.callee);
        const callee = method ? candidate.callee.object : candidate.callee;
        if (
          candidate.start > source.start &&
          candidate.start < reference.start &&
          nested.start < candidate.start &&
          resolveLocalValue(callee, parents) === nested &&
          writeDominatesReference(candidate, reference, owner, parents)
        )
          invocation = candidate;
      });
      if (!invocation || !writeDominatesReference(write, { start: Infinity }, nested, parents))
        return;
      effectiveWrite = invocation;
    }
    if (effectiveWrite.start >= reference.start || effectiveWrite.start <= source.start) return;
    let replacesMember = false;
    if (memberWrite) {
      const writtenPath: string[] = [];
      let root = target;
      while (root?.type === "MemberExpression") {
        const key = root.computed ? root.property?.value : root.property?.name;
        if (key === undefined) break;
        writtenPath.unshift(String(key));
        root = unwrapExpression(root.object);
      }
      const aliases = new Set<AnyNode>();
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
        root = unwrapExpression(alias.init);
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

function ownedCalls(owner: AnyNode, parents: WeakMap<AnyNode, AnyNode>): AnyNode[] {
  return memoizeAnalysis(ownedCallLists, parents, [owner], () =>
    scriptNodesOfType(owner.body, "CallExpression").filter(
      (call) => containingFunction(call, parents) === (owner.type === "Program" ? null : owner),
    ),
  );
}

export function writeDominatesReference(
  write: AnyNode,
  reference: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
  invocation?: AnyNode,
): boolean {
  const referenceAncestors = new Set<AnyNode>();
  for (let node = reference; node && node !== owner; node = parents.get(node))
    referenceAncestors.add(node);
  for (let node = write; node && node !== owner; node = parents.get(node)) {
    const parent = parents.get(node);
    if (referenceAncestors.has(node)) return true;
    if (parent?.type === "IfStatement" || parent?.type === "ConditionalExpression") {
      if (node !== parent.test && !referenceAncestors.has(node)) {
        let test = unwrapExpression(parent.test);
        if (invocation && test?.type === "Identifier") {
          const index = owner.params?.findIndex(
            (parameter: AnyNode) => parameter === resolveLocalBinding(test, test.name, parents),
          );
          if (index >= 0) test = unwrapExpression(invocation.arguments[index]);
        }
        if (
          test?.type !== "Literal" ||
          node !== (test.value ? parent.consequent : parent.alternate)
        )
          return false;
      }
    }
    if (
      [
        "SwitchCase",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "WhileStatement",
        "DoWhileStatement",
        "CatchClause",
        "TryStatement",
      ].includes(parent?.type)
    )
      return false;
    if (parent?.type === "LogicalExpression" && parent.right === node) return false;
  }
  return true;
}
