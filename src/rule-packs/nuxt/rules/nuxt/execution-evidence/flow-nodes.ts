import {
  isFunctionNode,
  type Node,
  memberName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { VALUE_WRAPPERS } from "./values.js";
import { walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { type Parents } from "./bindings.js";

/** What a template expression sits in: the parent `templateParent` gives its root expression. */
export type TemplateSlot =
  | { type: "VExpressionContainer"; expression: Node }
  | { type: "VForExpression"; right: Node };

/** A parent lookup that may leave the script AST for a template slot. */
export type ParentLookup = (node: Node) => Node | TemplateSlot | undefined;

function isScriptNode(node: Node | TemplateSlot | undefined): node is Node {
  return (
    node !== undefined && node.type !== "VExpressionContainer" && node.type !== "VForExpression"
  );
}

/** The parent of `node`, or undefined when it has none or sits in a template slot. */
export function scriptParent(parentOf: ParentLookup, node: Node): Node | undefined {
  const parent = parentOf(node);
  return isScriptNode(parent) ? parent : undefined;
}

/** The parent of `node` when `node` itself is not a template slot. */
export function parentOfLinked(
  parentOf: ParentLookup,
  node: Node | TemplateSlot | undefined,
): Node | TemplateSlot | undefined {
  return isScriptNode(node) ? parentOf(node) : undefined;
}

/** The topmost ancestor of `node`: its program for script nodes. */
export function rootOf(node: Node, parents: Parents): Node {
  let root = node;
  for (let up = parents.get(root); up; up = parents.get(root)) root = up;
  return root;
}

/** The topmost script ancestor of `node` through `parentOf`. */
export function scriptRootOf(node: Node, parentOf: ParentLookup): Node {
  let root = node;
  for (let up = scriptParent(parentOf, root); up; up = scriptParent(parentOf, root)) root = up;
  return root;
}

/** The parents of every node under `root`, as `parentOf` sees them. */
export function collectParents(root: Node, parentOf: ParentLookup): Parents {
  const boundary = parentOf(root);
  const parents: Parents =
    boundary?.type === "VExpressionContainer" || boundary?.type === "VForExpression"
      ? Object.assign(new WeakMap<Node, Node>(), { templateExpressionRoot: root })
      : new WeakMap();
  walkScriptLocal(root, (child) => {
    const parent = scriptParent(parentOf, child);
    if (parent) parents.set(child, parent);
  });
  return parents;
}

/** The nodes a scope runs: a function's body or a program's statements. */
export function scopeBody(scope: Node): Node | Node[] | null {
  return isFunctionNode(scope) || scope.type === "Program" ? scope.body : null;
}

/** `node`, climbed through every parent that only wraps it in parentheses or type syntax. */
export function outermostSameExpression(node: Node, parents: Parents): Node {
  let expression = node;
  for (
    let parent = parents.get(expression);
    parent &&
    unwrapExpression(parent, VALUE_WRAPPERS) === unwrapExpression(expression, VALUE_WRAPPERS);
    parent = parents.get(expression)
  )
    expression = parent;
  return expression;
}

/** `key` when `callee` is `<objectName>.<key>` or `<objectName>["<key>"]`. */
export function globalMethodName(callee: Node, objectName: string): string | undefined {
  if (
    callee.type !== "MemberExpression" ||
    callee.object.type !== "Identifier" ||
    callee.object.name !== objectName
  )
    return undefined;
  const key = memberName(callee);
  return typeof key === "string" ? key : undefined;
}
