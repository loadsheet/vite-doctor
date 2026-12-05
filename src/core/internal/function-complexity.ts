import { isNode, type Node } from "../ast.js";
import { getNodeVisitorKeys } from "./visitor-keys.js";

export interface FunctionComplexity {
  name: string;
  start: number;
  end: number;
  /** One, plus every branch in the function that is not in a function nested inside it. */
  complexity: number;
}

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const BRANCH_NODE_TYPES = new Set([
  "IfStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
  "CatchClause",
  "ConditionalExpression",
  "LogicalExpression",
  "SwitchCase",
]);

/**
 * The cyclomatic complexity of every function in a program. A nested function counts on its own,
 * so a long file of small functions scores low and one function with many branches scores high.
 */
export function functionComplexities(root: unknown): FunctionComplexity[] {
  const found: FunctionComplexity[] = [];
  const visit = (
    node: unknown,
    name: string | undefined,
    current: FunctionComplexity | undefined,
  ) => {
    if (!isNode(node)) return;
    let owner = current;
    if (FUNCTION_TYPES.has(node.type)) {
      owner = {
        name: declaredName(node) ?? name ?? "anonymous function",
        start: node.start,
        end: node.end,
        complexity: 1,
      };
      found.push(owner);
    } else if (owner && BRANCH_NODE_TYPES.has(node.type)) {
      owner.complexity++;
    }
    for (const key of getNodeVisitorKeys(node)) {
      const value: unknown = Reflect.get(node, key);
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) visit(child, nameGiven(node, child), owner);
    }
  };
  visit(root, undefined, undefined);
  return found;
}

function declaredName(node: Node): string | undefined {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression"
    ? node.id?.name
    : undefined;
}

/** The name a function takes from the binding or key it is assigned to, when `child` is that function. */
function nameGiven(node: Node, child: unknown): string | undefined {
  if (node.type === "VariableDeclarator" && child === node.init && node.id.type === "Identifier")
    return node.id.name;
  if (
    (node.type === "MethodDefinition" ||
      node.type === "Property" ||
      node.type === "PropertyDefinition") &&
    child === node.value &&
    !node.computed &&
    node.key.type === "Identifier"
  )
    return node.key.name;
  return undefined;
}
