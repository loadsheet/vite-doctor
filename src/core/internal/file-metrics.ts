import { isFunctionNode, isNode, walk, type FunctionNode, type Node } from "../ast.js";
import type { FileMetrics } from "../primitives.js";
import type { ScriptProgram } from "../syntax-types.js";
import { lineColumnAt } from "./line-index.js";
import { sha256 } from "./utils.js";

/**
 * Counts one file's script. `any` counts every `any` type keyword, assertions count `as` and
 * angle-bracket casts but not `as const`, and a constant catch holds a `return` of a literal,
 * `undefined`, an empty array or an empty object.
 */
export function collectFileMetrics(program: ScriptProgram, text: string): FileMetrics {
  let any = 0;
  let assertions = 0;
  let nonNull = 0;
  let constantCatches = 0;
  const bodyHashes: string[] = [];
  let longestFunction: FileMetrics["longestFunction"];

  walk(program, (node, parent) => {
    switch (node.type) {
      case "TSAnyKeyword":
        any++;
        break;
      case "TSAsExpression":
        if (
          !(
            node.typeAnnotation.type === "TSTypeReference" &&
            node.typeAnnotation.typeName.type === "Identifier" &&
            node.typeAnnotation.typeName.name === "const"
          )
        )
          assertions++;
        break;
      case "TSTypeAssertion":
        assertions++;
        break;
      case "TSNonNullExpression":
        nonNull++;
        break;
      case "CatchClause":
        if (returnsConstant(node.body)) constantCatches++;
        break;
    }
    if (!isFunctionNode(node) || !node.body) return;
    const anchor =
      parent?.type === "MethodDefinition" ||
      (parent?.type === "Property" && (parent.method || parent.kind !== "init"))
        ? parent
        : node;
    const startLine = lineColumnAt(text, anchor.start).line;
    const lines = lineColumnAt(text, node.end).line - startLine + 1;
    if (!longestFunction || lines > longestFunction.lines)
      longestFunction = { lines, line: startLine, name: functionName(node, parent) };
    if (isNamedDefinition(node, parent)) bodyHashes.push(bodyHash(node.body));
  });

  return {
    ...(any && { any }),
    ...(assertions && { assertions }),
    ...(nonNull && { nonNull }),
    ...(constantCatches && { constantCatches }),
    ...(longestFunction && { longestFunction }),
    ...(bodyHashes.length && { bodyHashes }),
  };
}

function returnsConstant(block: Node): boolean {
  let found = false;
  walk(block, (node) => {
    if (found || isFunctionNode(node)) return false;
    if (node.type === "ReturnStatement" && node.argument && isConstant(node.argument)) found = true;
  });
  return found;
}

function isConstant(node: Node): boolean {
  switch (node.type) {
    case "Literal":
      return true;
    case "Identifier":
      return node.name === "undefined";
    case "TemplateLiteral":
      return node.expressions.length === 0;
    case "ArrayExpression":
      return node.elements.length === 0;
    case "ObjectExpression":
      return node.properties.length === 0;
    case "UnaryExpression":
      return (node.operator === "-" || node.operator === "+") && node.argument.type === "Literal";
    default:
      return false;
  }
}

function isNamedDefinition(node: FunctionNode, parent: Node | undefined): boolean {
  return (
    (node.type === "FunctionDeclaration" && node.id !== null) ||
    (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
  );
}

function functionName(node: FunctionNode, parent: Node | undefined): string {
  if (node.type !== "ArrowFunctionExpression" && node.id) return node.id.name;
  switch (parent?.type) {
    case "VariableDeclarator":
      return parent.id.type === "Identifier" ? parent.id.name : "<anonymous>";
    case "MethodDefinition":
    case "PropertyDefinition":
    case "Property":
      return keyName(parent.key);
    case "AssignmentExpression":
      return parent.left.type === "MemberExpression"
        ? keyName(parent.left.property)
        : "<anonymous>";
    default:
      return "<anonymous>";
  }
}

function keyName(key: Node): string {
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal") return String(key.value);
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  return "<computed>";
}

function bodyHash(body: Node): string {
  const parts: string[] = [];
  const pending: unknown[] = [body];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      parts.push(`array:${value.length};`);
      for (let index = value.length - 1; index >= 0; index--) pending.push(value[index]);
    } else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      const fields = isNode(value)
        ? entries.filter(
            ([key]) => key !== "start" && key !== "end" && key !== "loc" && key !== "range",
          )
        : entries;
      parts.push(`object:${fields.length};`);
      for (let index = fields.length - 1; index >= 0; index--) {
        const [key, child] = fields[index];
        pending.push(child, key);
      }
    } else {
      const literal = typeof value === "bigint" ? String(value) : value;
      parts.push(
        typeof value,
        ":",
        literal === undefined ? "undefined" : JSON.stringify(literal),
        ";",
      );
    }
  }
  return sha256(parts.join(""));
}
