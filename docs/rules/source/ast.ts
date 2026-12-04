import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type {
  ArrayExpressionElement,
  Node,
  ObjectExpression,
  ObjectProperty,
  Program,
} from "oxc-parser";
import type { RuleExample, RuleFix, RuleSeverity } from "./types.js";

type OxcParser = typeof import("oxc-parser");
export type VisitorKeys = OxcParser["visitorKeys"];
type PropertyNode = Extract<Node, { type: "Property" }>;

const require = createRequire(import.meta.url);
const ruleFixes: readonly RuleFix[] = ["safe", "unsafe", "suggestion", "structural-review", "no"];
const ruleSeverities: readonly RuleSeverity[] = ["error", "warn", "info"];

const localScopeTypes = new Set<string>([
  "BlockStatement",
  "CatchClause",
  "ForInStatement",
  "ForOfStatement",
  "ForStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "StaticBlock",
  "SwitchCase",
  "SwitchStatement",
]);

let parser: OxcParser | undefined;

// oxc-parser loads its native binding, so it stays out of the module graph until a page is built.
export function loadParser(): OxcParser {
  return (parser ??= require("oxc-parser"));
}

export function parseModule(file: string): Program {
  return loadParser().parseSync(file, readFileSync(file, "utf8"), {
    sourceType: "module",
    lang: "ts",
  }).program;
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && "type" in value;
}

export function walk(
  node: Node,
  visitorKeys: VisitorKeys,
  visit: (node: Node, ancestors: Node[]) => void,
  ancestors: Node[] = [],
) {
  visit(node, ancestors);
  const nextAncestors = [...ancestors, node];
  for (const key of visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value]) {
      if (isNode(child)) walk(child, visitorKeys, visit, nextAncestors);
    }
  }
}

export function propertyName(property: PropertyNode): string | null {
  if (property.computed) return null;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
  return null;
}

export function findProperty(object: ObjectExpression, name: string): ObjectProperty | undefined {
  return object.properties.find(
    (property): property is ObjectProperty =>
      property.type === "Property" && propertyName(property) === name,
  );
}

export function readString(object: ObjectExpression, key: string) {
  const value = findProperty(object, key)?.value;
  return value?.type === "Literal" && typeof value.value === "string"
    ? value.value.replace(/\s+/g, " ").trim()
    : "";
}

function readText(object: ObjectExpression, key: string) {
  const value = findProperty(object, key)?.value;
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type !== "TemplateLiteral") return "";
  return value.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("");
}

export function readSeverity(object: ObjectExpression): RuleSeverity {
  const severity = readString(object, "severity");
  return ruleSeverities.find((candidate) => candidate === severity) ?? "warn";
}

export function readFixable(object: ObjectExpression): RuleFix {
  const value = findProperty(object, "fixable")?.value;
  if (value?.type !== "Literal") return "no";
  return ruleFixes.find((candidate) => candidate === value.value) ?? "no";
}

function isObjectExpression(element: ArrayExpressionElement): element is ObjectExpression {
  return element?.type === "ObjectExpression";
}

export function readExamples(object: ObjectExpression): RuleExample[] {
  const value = findProperty(object, "examples")?.value;
  if (value?.type !== "ArrayExpression") return [];
  return value.elements
    .filter(isObjectExpression)
    .map((element) => ({
      title: readString(element, "title"),
      language: readString(element, "language") || "ts",
      invalid: readText(element, "invalid"),
      valid: readText(element, "valid"),
    }))
    .filter((example) => example.invalid || example.valid);
}

export function readStringArray(object: ObjectExpression, key: string) {
  const value = findProperty(object, key)?.value;
  if (value?.type !== "ArrayExpression") return [];
  return value.elements.flatMap((element) =>
    element?.type === "Literal" && typeof element.value === "string" && element.value
      ? [element.value]
      : [],
  );
}

export function readPackName(ast: Program) {
  let packName: string | null = null;
  walk(ast, loadParser().visitorKeys, (node) => {
    if (packName || node.type !== "ObjectExpression") return;
    if (!findProperty(node, "rules")) return;
    packName = readString(node, "name") || null;
  });
  return packName;
}

export function findRuleFactoryOptions(ast: Program, visitorKeys: VisitorKeys, factory: string) {
  const options: ObjectExpression[] = [];
  walk(ast, visitorKeys, (node) => {
    if (node.type !== "CallExpression") return;
    if (node.callee.type !== "Identifier" || node.callee.name !== factory) return;
    const opts = node.arguments.at(0);
    if (opts?.type === "ObjectExpression") options.push(opts);
  });
  return options;
}

export function findMetaObjects(ast: Program, visitorKeys: VisitorKeys) {
  const constants = new Map<string, string>();
  for (const statement of ast.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const entry of declaration.declarations) {
      if (
        entry.id.type === "Identifier" &&
        entry.init?.type === "Literal" &&
        typeof entry.init.value === "string"
      )
        constants.set(entry.id.name, entry.init.value);
    }
  }
  const metas: Array<{ meta: ObjectExpression; id: string }> = [];
  walk(ast, visitorKeys, (node, ancestors) => {
    if (node.type !== "Property" || propertyName(node) !== "meta") return;
    if (node.value.type !== "ObjectExpression") return;
    let id = readString(node.value, "id");
    const value = findProperty(node.value, "id")?.value;
    if (!id && value?.type === "Identifier" && !ancestors.some(isLocalScope))
      id = constants.get(value.name) ?? "";
    if (id) metas.push({ meta: node.value, id });
  });
  return metas;
}

function isLocalScope(node: Node) {
  return localScopeTypes.has(node.type);
}
