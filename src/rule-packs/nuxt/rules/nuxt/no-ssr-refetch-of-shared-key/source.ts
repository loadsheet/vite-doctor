import { type Program } from "oxc-parser";
import { type TemplateChildNode, type TemplateRootNode } from "../../../../../core/index.js";
import {
  type FunctionNode,
  type Node,
  calleeIdentifierName,
  isFunctionNode,
  moduleExportName,
  patternNames,
  propertyName,
  setParent,
  TYPE_PARENS_CHAIN_AWAIT,
  type WrapperSet,
  unwrapExpression,
  walk,
} from "../../../../../core/ast.js";
import { parseScriptResult } from "../../../../../core/internal/script.js";
import { parseSfcFile, parseVueScripts } from "../../../../../core/internal/sfc.js";
import { type Role, type SourceFile } from "./model.js";

export const SHARED_KEY_WRAPPERS: WrapperSet = new Set([
  ...TYPE_PARENS_CHAIN_AWAIT,
  "TSInstantiationExpression",
]);

export function isConstant(
  node: Node | null | undefined,
  file: SourceFile,
  locals: Set<string>,
): boolean {
  const value = unwrapExpression(node, SHARED_KEY_WRAPPERS);
  if (!value) return false;
  switch (value.type) {
    case "Literal":
      return true;
    case "TemplateLiteral":
      return value.expressions.every((item) => isConstant(item, file, locals));
    case "BinaryExpression":
      return isConstant(value.left, file, locals) && isConstant(value.right, file, locals);
    case "MemberExpression":
      return (
        isConstant(value.object, file, locals) &&
        (!value.computed || isConstant(value.property, file, locals))
      );
    case "Identifier": {
      if (locals.has(value.name)) return false;
      if (file.imports.has(value.name)) return true;
      const binding = file.moduleBindings.get(value.name);
      if (!binding) return !file.shadowed.has(value.name);
      const init = unwrapExpression(binding.init, SHARED_KEY_WRAPPERS);
      return (
        binding.constant &&
        init !== null &&
        ["Literal", "TemplateLiteral", "ObjectExpression", "ArrayExpression"].includes(init.type)
      );
    }
    case "ObjectExpression":
      return value.properties.every(
        (item) =>
          item.type === "Property" && !item.computed && isConstant(item.value, file, locals),
      );
    default:
      return false;
  }
}

export function functionLocals(fn: FunctionNode): Set<string> {
  const names = new Set<string>();
  walk(fn, (node) => {
    if (isFunctionNode(node))
      for (const param of node.params) for (const name of patternNames(param)) names.add(name);
    if (node.type === "VariableDeclarator")
      for (const name of patternNames(node.id)) names.add(name);
  });
  return names;
}

/** The value of the last `name` property in an object literal; a getter or setter gives itself. */
export function property(object: Node | null | undefined, name: string): Node | null {
  if (object?.type !== "ObjectExpression") return null;
  let found: Node | null = null;
  for (const item of object.properties) {
    if (item.type !== "Property") continue;
    if (propertyName(item, SHARED_KEY_WRAPPERS) === name)
      found = item.kind === "init" ? item.value : item;
  }
  return found;
}

export function withoutExtension(path: string) {
  return path.replace(/\.[^./]+$/, "");
}

export function insideClientOnly(file: SourceFile, offset: number) {
  return file.clientOnlyRanges.some(([start, end]) => offset >= start && offset < end);
}

/** The statements of an SFC's `<script setup>` block. */
export function setupStatements(file: SourceFile): Program["body"] {
  const { setup } = file;
  if (!setup) return [];
  return file.program.body.filter(
    (statement) => statement.start >= setup.start && statement.end <= setup.end,
  );
}

/** The body of the default-exported route middleware or plugin setup function. */
export function defaultExportBody(file: SourceFile, role: Role): Node | null {
  if (role !== "middleware" && role !== "plugin") return null;
  for (const statement of file.program.body) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    let value: Node | null | undefined = unwrapExpression(
      statement.declaration,
      SHARED_KEY_WRAPPERS,
    );
    if (value.type === "Identifier")
      value = unwrapExpression(file.moduleBindings.get(value.name)?.init, SHARED_KEY_WRAPPERS);
    const define = role === "middleware" ? "defineNuxtRouteMiddleware" : "defineNuxtPlugin";
    if (
      value?.type === "CallExpression" &&
      calleeIdentifierName(value, SHARED_KEY_WRAPPERS) === define
    )
      value = unwrapExpression(value.arguments.at(0), SHARED_KEY_WRAPPERS);
    if (role === "plugin" && value?.type === "ObjectExpression")
      value = unwrapExpression(property(value, "setup"), SHARED_KEY_WRAPPERS);
    return isFunctionNode(value) ? value.body : null;
  }
  return null;
}

/** The body of an Options API `setup()` in an SFC's default export. */
export function optionsSetup(file: SourceFile): Node | null {
  for (const statement of file.program.body) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    if (file.setup && statement.start >= file.setup.start) continue;
    let value: Node | null | undefined = unwrapExpression(
      statement.declaration,
      SHARED_KEY_WRAPPERS,
    );
    if (
      value.type === "CallExpression" &&
      calleeIdentifierName(value, SHARED_KEY_WRAPPERS) === "defineComponent"
    )
      value = unwrapExpression(value.arguments.at(0), SHARED_KEY_WRAPPERS);
    const setup = unwrapExpression(property(value, "setup"), SHARED_KEY_WRAPPERS);
    return isFunctionNode(setup) ? setup.body : null;
  }
  return null;
}

export function parseTs(path: string, text: string): SourceFile | null {
  const program = parseScriptResult(path, text).ast;
  return program ? describe(path, text, program, false) : null;
}

const EMPTY_PROGRAM: Program = {
  type: "Program",
  start: 0,
  end: 0,
  body: [],
  sourceType: "module",
  hashbang: null,
};

export async function parseVue(path: string, text: string): Promise<SourceFile> {
  const sfc = await parseSfcFile(path, text);
  const { descriptor } = sfc;
  const program = parseVueScripts(path, descriptor, text) ?? EMPTY_PROGRAM;
  const file = describe(path, text, program, true);
  const setup = descriptor.scriptSetup?.loc;
  if (setup) file.setup = { start: setup.start.offset, end: setup.end.offset };
  const visit = (node: TemplateRootNode | TemplateChildNode) => {
    if (node.type === 1 && /^(?:ClientOnly|client-only)$/.test(node.tag))
      file.clientOnlyRanges.push([node.loc.start.offset, node.loc.end.offset]);
    // Conditional template edges do not prove co-rendering; exclude their descendants too.
    if (
      node.type === 1 &&
      node.props.some((prop) => prop.type === 7 && ["if", "else-if", "else"].includes(prop.name))
    )
      file.conditionalRanges.push([node.loc.start.offset, node.loc.end.offset]);
    if (node.type === 0 || node.type === 1) for (const child of node.children) visit(child);
  };
  const template = sfc.getTemplateAst();
  if (template) visit(template);
  return file;
}

function describe(path: string, text: string, program: Program, vue: boolean): SourceFile {
  const imports = new Map<string, { source: string; imported: string }>();
  const moduleBindings = new Map<string, { init: Node | null; constant: boolean }>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        const imported =
          specifier.type === "ImportSpecifier"
            ? moduleExportName(specifier.imported)
            : specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : "*";
        imports.set(specifier.local.name, { source: statement.source.value, imported });
      }
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id)
      moduleBindings.set(declaration.id.name, { init: declaration, constant: true });
    if (declaration?.type === "ClassDeclaration" && declaration.id)
      moduleBindings.set(declaration.id.name, { init: null, constant: true });
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = declarator.id.type === "Identifier" ? declarator.init : null;
        for (const name of patternNames(declarator.id))
          moduleBindings.set(name, { init, constant: declaration.kind === "const" });
      }
    }
  }
  const shadowed = new Set<string>();
  walk(program, (node, parent) => {
    if (parent) setParent(node, parent);
    if (isFunctionNode(node)) {
      if (node.id) shadowed.add(node.id.name);
      for (const param of node.params) for (const name of patternNames(param)) shadowed.add(name);
    }
    if (node.type === "VariableDeclarator")
      for (const name of patternNames(node.id)) shadowed.add(name);
    if (node.type === "CatchClause")
      for (const name of patternNames(node.param)) shadowed.add(name);
  });
  return {
    path,
    displayPath: path,
    text,
    program,
    vue,
    clientOnlyRanges: [],
    conditionalRanges: [],
    imports,
    moduleBindings,
    shadowed,
  };
}
