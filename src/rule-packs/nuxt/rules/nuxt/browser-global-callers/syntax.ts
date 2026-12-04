import { createLocalEvidence } from "../../../../typescript/rules/local-evidence.js";
import { getNodeVisitorKeys } from "../../../../../core/internal/visitor-keys.js";
import { nearestFunctionOrProgram, type AnyNode } from "../../../../../core/rule-authoring.js";
import { parentOf } from "../../../../../core/ast.js";
import { type Owner } from "./sources.js";

export function outermostFunction(node: AnyNode): AnyNode {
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

export function pluginPropertyName(property: AnyNode): string | null {
  return property.type === "Property" && (!property.computed || property.key?.type === "Literal")
    ? propertyName(property.key)
    : null;
}

export function pluginProperty(object: AnyNode, name: string): AnyNode {
  for (const property of [...object.properties].reverse()) {
    const key = pluginPropertyName(property);
    if (key === null) return null;
    if (key === name) return property.kind === "init" ? property.value : null;
  }
  return null;
}

/** The outermost object literal a function sits in as a property value, or the function. */
export function objectHolding(fn: AnyNode): AnyNode {
  let holder = fn;
  for (
    let property = parentOf(holder);
    property?.type === "Property" &&
    property.value === holder &&
    parentOf(property)?.type === "ObjectExpression";
    property = parentOf(holder)
  )
    holder = parentOf(property);
  return holder;
}

export function functionOwner(fn: AnyNode): Owner | null {
  let declaration = fn;
  let target: AnyNode;
  if (fn.type === "FunctionDeclaration") target = fn.id;
  else if (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") {
    const declarator = parentOf(fn);
    if (declarator?.type !== "VariableDeclarator" || declarator.id?.type !== "Identifier")
      return null;
    declaration = parentOf(declarator);
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
    target = declarator.id;
  }
  if (!target?.name) return null;
  const name = target.name;
  const parent = parentOf(declaration);
  if (parent?.type === "ExportNamedDeclaration" && parentOf(parent)?.type === "Program")
    return { name, target, exports: [name, ...exportNames(parentOf(parent), name)] };
  if (parent?.type === "ExportDefaultDeclaration") return { name, target, exports: ["default"] };
  return { name, target, exports: parent?.type === "Program" ? exportNames(parent, name) : [] };
}

/** `export { name as alias }` and `export default name`. */
function exportNames(program: AnyNode, name: string): string[] {
  const names: string[] = [];
  for (const statement of program.body ?? []) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source)
      for (const specifier of statement.specifiers ?? [])
        if (specifier.local?.name === name)
          names.push(specifier.exported?.name ?? specifier.exported?.value ?? name);
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "Identifier" &&
      statement.declaration.name === name
    )
      names.push("default");
  }
  return names;
}

export function isComposableName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

export function topLevelDeclarations(program: AnyNode): AnyNode[] {
  return (program.body ?? []).flatMap((statement: AnyNode) => {
    const declaration = statement.declaration ?? statement;
    if (declaration.type === "ImportDeclaration")
      return declaration.specifiers.map((item: AnyNode) => item.local);
    if (declaration.type === "VariableDeclaration")
      return declaration.declarations.map((item: AnyNode) => item.id);
    return [declaration.id];
  });
}

const evidenceByProgram = new WeakMap<AnyNode, ReturnType<typeof createLocalEvidence>>();

export function localEvidence(program: AnyNode) {
  let evidence = evidenceByProgram.get(program);
  if (!evidence) evidenceByProgram.set(program, (evidence = createLocalEvidence(program)));
  return evidence;
}

export function isReference(node: AnyNode): boolean {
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
      return !parent?.type?.startsWith("TS");
  }
}

export function propertyName(node: AnyNode): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

export function staticMemberName(node: AnyNode): string | null {
  return !node.computed || node.property?.type === "Literal" ? propertyName(node.property) : null;
}

/** The local a `{ key }` or `{ key: local }` pattern binds, or `null`. */
export function destructured(pattern: AnyNode, key: string | undefined): AnyNode {
  if (pattern?.type !== "ObjectPattern" || !key) return null;
  for (const property of pattern.properties ?? []) {
    if (property.type !== "Property" || property.computed || propertyName(property.key) !== key)
      continue;
    const value =
      property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
    return value?.type === "Identifier" ? value : null;
  }
  return null;
}

export function calleeName(call: AnyNode): string | null {
  const callee = call.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name ?? null;
  return null;
}

export function declares(program: AnyNode, name: string): boolean {
  let found = false;
  walk(program, (node) => {
    if (found) return;
    if (
      (node.type === "VariableDeclarator" ||
        node.type === "FunctionDeclaration" ||
        node.type === "ImportSpecifier" ||
        node.type === "ImportDefaultSpecifier" ||
        node.type === "ImportNamespaceSpecifier") &&
      (node.id ?? node.local)?.name === name
    )
      found = true;
  });
  return found;
}

export function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
  }
}

export function walkWithParent(
  node: AnyNode,
  parent: AnyNode,
  visit: (node: AnyNode, parent: AnyNode) => void,
) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walkWithParent(child, node, visit);
  }
}

export function declaredAtTopLevel(target: AnyNode): boolean {
  for (let node = parentOf(target); node; node = parentOf(node)) {
    if (node.type === "Program") return true;
    if (/Function/.test(node.type) && node.id !== target) return false;
  }
  return false;
}

export function nearestProgram(node: AnyNode): AnyNode {
  let current = node;
  while (parentOf(current)) current = parentOf(current);
  return current?.type === "Program" ? current : null;
}
