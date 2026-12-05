import { createHash } from "node:crypto";
import { isFunctionNode, patternNames, walk, type FunctionNode, type Node } from "../ast.js";
import type { FileMetrics } from "../primitives.js";
import type { ScriptProgram } from "../syntax-types.js";
import { lineColumnAt } from "./line-index.js";
import { escapeRegExp } from "./utils.js";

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
  const anyAliases: string[] = [];
  const typeRefs = new Map<string, number>();
  const definitions: Array<[string, string]> = [];
  let longestFunction: FileMetrics["longestFunction"];

  walk(program, (node, parent) => {
    switch (node.type) {
      case "TSAnyKeyword":
        any++;
        break;
      case "TSTypeAliasDeclaration":
        if (node.typeAnnotation.type === "TSAnyKeyword") anyAliases.push(node.id.name);
        break;
      case "TSTypeReference":
        if (node.typeName.type === "Identifier")
          typeRefs.set(node.typeName.name, (typeRefs.get(node.typeName.name) ?? 0) + 1);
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
    const definedAs = definitionName(node, parent);
    if (definedAs) definitions.push([definedAs, bodyHash(node, definedAs, text, program)]);
  });

  return {
    ...(any && { any }),
    ...(assertions && { assertions }),
    ...(nonNull && { nonNull }),
    ...(constantCatches && { constantCatches }),
    ...(anyAliases.length && { anyAliases }),
    ...(typeRefs.size && { typeRefs: Object.fromEntries(typeRefs) }),
    ...(longestFunction && { longestFunction }),
    ...(definitions.length && { definitions }),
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

function definitionName(node: FunctionNode, parent: Node | undefined): string | undefined {
  if (node.type === "FunctionDeclaration" && node.id) return node.id.name;
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  return undefined;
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

/**
 * Hashes a function without its comments, whitespace, parameter names and own name, so a copy
 * under another name and with renamed parameters hashes the same.
 */
function bodyHash(node: FunctionNode, name: string, text: string, program: ScriptProgram): string {
  let body = "";
  let cursor = node.start;
  for (const comment of program.comments) {
    if (comment.end <= node.start || comment.start >= node.end) continue;
    body += text.slice(cursor, comment.start);
    cursor = comment.end;
  }
  body += text.slice(cursor, node.end);
  const renames = new Map(
    node.params.flatMap((param) => patternNames(param)).map((p, i) => [p, `$p${i}`]),
  );
  if (!renames.has(name)) renames.set(name, "$self");
  const names = [...renames.keys()].map(escapeRegExp).join("|");
  body = body.replace(new RegExp(`(?<![\\w$.])(${names})(?![\\w$])`, "g"), (match) =>
    String(renames.get(match)),
  );
  body = body
    .replace(/\s+/g, " ")
    .replace(/ ?([^\w$ ]) ?/g, "$1")
    .trim();
  return createHash("sha1").update(body).digest("hex").slice(0, 10);
}
