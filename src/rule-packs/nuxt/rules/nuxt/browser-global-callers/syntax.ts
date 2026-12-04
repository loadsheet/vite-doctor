import type { Program } from "oxc-parser";
import { createLocalEvidence } from "../../../../typescript/rules/local-evidence.js";
import { nearestFunctionOrProgram } from "../../../../../core/rule-authoring.js";
import {
  moduleExportName,
  parentOf,
  propertyName,
  walk,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { type Owner } from "./sources.js";

export function outermostFunction(node: Node): FunctionNode | null {
  let fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return null;
  for (
    let outer = nearestFunctionOrProgram(parentOf(fn));
    outer && outer.type !== "Program";
    outer = nearestFunctionOrProgram(parentOf(outer))
  )
    fn = outer;
  return fn;
}

export function pluginProperty(object: NodeOf<"ObjectExpression">, name: string): Node | null {
  for (const property of [...object.properties].reverse()) {
    const key = propertyName(property);
    if (key === undefined) return null;
    // A named property is a `Property`; the check only narrows the type.
    if (key === name)
      return property.type === "Property" && property.kind === "init" ? property.value : null;
  }
  return null;
}

/** The outermost object literal a function sits in as a property value, or the function. */
export function objectHolding<T extends Node>(fn: T): T | NodeOf<"ObjectExpression"> {
  let holder: T | NodeOf<"ObjectExpression"> = fn;
  for (;;) {
    const property = parentOf<Node>(holder);
    if (property?.type !== "Property" || property.value !== holder) return holder;
    const object: Node | undefined = parentOf(property);
    if (object?.type !== "ObjectExpression") return holder;
    holder = object;
  }
}

export function functionOwner(fn: Node): Owner | null {
  let declaration: Node | undefined = fn;
  let target: NodeOf<"Identifier"> | null | undefined;
  if (fn.type === "FunctionDeclaration") target = fn.id;
  else if (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") {
    const declarator = parentOf(fn);
    if (declarator?.type !== "VariableDeclarator" || declarator.id.type !== "Identifier")
      return null;
    declaration = parentOf(declarator);
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
    target = declarator.id;
  }
  if (!target?.name) return null;
  const name = target.name;
  const parent = parentOf(declaration);
  const program = parentOf(parent);
  if (parent?.type === "ExportNamedDeclaration" && program?.type === "Program")
    return { name, target, exports: [name, ...exportNames(program, name)] };
  if (parent?.type === "ExportDefaultDeclaration") return { name, target, exports: ["default"] };
  return { name, target, exports: parent?.type === "Program" ? exportNames(parent, name) : [] };
}

/** `export { name as alias }` and `export default name`. */
function exportNames(program: Program, name: string): string[] {
  const names: string[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source)
      for (const specifier of statement.specifiers)
        if (specifier.local.type !== "Literal" && specifier.local.name === name)
          names.push(moduleExportName(specifier.exported));
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration.type === "Identifier" &&
      statement.declaration.name === name
    )
      names.push("default");
  }
  return names;
}

export function isComposableName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

/** What each top-level statement declares: import locals, declarator ids and declaration ids. */
export function topLevelDeclarations(program: Program): (Node | null | undefined)[] {
  return program.body.flatMap((statement): (Node | null | undefined)[] => {
    const declaration =
      (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : null) ?? statement;
    if (declaration.type === "ImportDeclaration")
      return declaration.specifiers.map((item) => item.local);
    if (declaration.type === "VariableDeclaration")
      return declaration.declarations.map((item) => item.id);
    return ["id" in declaration ? declaration.id : undefined];
  });
}

/** The top-level declaration of the identifier `name`. */
export function topLevelBinding(program: Program, name: string): NodeOf<"Identifier"> | undefined {
  for (const node of topLevelDeclarations(program))
    if (node?.type === "Identifier" && node.name === name) return node;
  return undefined;
}

const evidenceByProgram = new WeakMap<Node, ReturnType<typeof createLocalEvidence>>();

export function localEvidence(program: Node) {
  let evidence = evidenceByProgram.get(program);
  if (!evidence) evidenceByProgram.set(program, (evidence = createLocalEvidence(program)));
  return evidence;
}

export function isReference(node: Node): boolean {
  const parent = parentOf(node);
  switch (parent?.type) {
    case "MemberExpression":
      return parent.object === node || parent.computed;
    case "Property":
      return parent.value === node || (parent.computed && parent.key === node);
    case "VariableDeclarator":
      return parent.init === node;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return parent.body === node;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
    case "MethodDefinition":
    case "PropertyDefinition":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    default:
      return !parent?.type.startsWith("TS");
  }
}

/** The local a `{ key }` or `{ key: local }` pattern binds, or `null`. */
export function destructured(
  pattern: Node | null | undefined,
  key: string | undefined,
): NodeOf<"Identifier"> | null {
  if (pattern?.type !== "ObjectPattern" || !key) return null;
  for (const property of pattern.properties) {
    if (property.type !== "Property" || property.computed || propertyName(property) !== key)
      continue;
    const value =
      property.value.type === "AssignmentPattern" ? property.value.left : property.value;
    return value.type === "Identifier" ? value : null;
  }
  return null;
}

export function declares(program: Node, name: string): boolean {
  let found = false;
  walk(program, (node) => {
    if (!found && declaredName(node) === name) found = true;
  });
  return found;
}

function declaredName(node: Node): string | undefined {
  switch (node.type) {
    case "VariableDeclarator":
      return node.id.type === "Identifier" ? node.id.name : undefined;
    case "FunctionDeclaration":
      return node.id?.name;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return node.local.name;
    default:
      return undefined;
  }
}

export function declaredAtTopLevel(target: Node): boolean {
  for (let node = parentOf(target); node; node = parentOf(node)) {
    if (node.type === "Program") return true;
    if (/Function/.test(node.type) && ("id" in node ? node.id : undefined) !== target) return false;
  }
  return false;
}

export function nearestProgram(node: Node): Program | null {
  let current = node;
  for (let parent = parentOf(current); parent; parent = parentOf(current)) current = parent;
  return current.type === "Program" ? current : null;
}
