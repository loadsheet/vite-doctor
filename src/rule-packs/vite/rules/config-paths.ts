import { createRule } from "../../../core/index.js";
import { diagnostics } from "../../../diagnostics.js";
import { bindsName, isFunction, isViteConfigFile, memberPath } from "./shared.js";
import {
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  memberName,
  moduleExportName,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
} from "../../../core/ast.js";

const nodeSideImports = new Set(["vite", "vite-plus", "vitest/config"]);
const nodeUrlModules = new Set(["node:url", "url"]);

export const noUrlPathnameAsFsPath = createRule({
  meta: {
    id: "vite/config/no-url-pathname-as-fs-path",
    title: "Convert import.meta.url URLs with fileURLToPath",
    category: "config",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://nodejs.org/api/url.html#urlfileurltopathurl-options",
    requires: { script: true },
    prefilter: { names: ["pathname"] },
  },
  create(ctx) {
    let inScope = isViteConfigFile(ctx.file.relativePath);
    return {
      Program(node) {
        inScope ||= node.body.some(
          (statement) =>
            statement.type === "ImportDeclaration" &&
            nodeSideImports.has(String(statement.source.value)),
        );
      },
      "MemberExpression:exit"(node) {
        if (!inScope) return;
        if (memberName(node, TYPE_AND_PARENS) !== "pathname") return;
        const object = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
        if (!isModuleFileUrl(object) && !isModuleFileUrlConst(object)) return;
        ctx.report(
          diagnostics.VITE0027({
            why: "URL.pathname keeps percent-encoding, such as %20 for spaces, and on Windows it returns /C:/... instead of a drive path, so the resolved file or alias target does not exist.",
            fix: 'Convert the URL with fileURLToPath(new URL(..., import.meta.url)) from "node:url".',
          }),
          { file: ctx.file.path, range: ctx.range(node) },
        );
      },
    };
  },
});

function isModuleFileUrl(input: Node | null | undefined): boolean {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
  if (node?.type !== "NewExpression" || node.callee.type !== "Identifier") return false;
  if (!isWhatwgUrl(node, node.callee.name)) return false;
  const base = node.arguments.at(node.arguments.length === 1 ? 0 : 1);
  return node.arguments.length <= 2 && memberPath(base) === "import.meta.url";
}

// The global URL, or URL imported from node:url under any local name.
function isWhatwgUrl(node: Node, name: string): boolean {
  const binding = findBinding(node, name);
  if (!binding) return name === "URL";
  return (
    binding.type === "ImportDeclaration" &&
    nodeUrlModules.has(binding.source.value) &&
    binding.specifiers.some(
      (specifier) =>
        specifier.local.name === name &&
        specifier.type === "ImportSpecifier" &&
        moduleExportName(specifier.imported) === "URL",
    )
  );
}

function isModuleFileUrlConst(node: Node): boolean {
  if (node.type !== "Identifier") return false;
  const binding = findBinding(node, node.name);
  const declaration = binding && parentOf(binding);
  return (
    binding?.type === "VariableDeclarator" &&
    declaration?.type === "VariableDeclaration" &&
    declaration.kind === "const" &&
    binding.id.type === "Identifier" &&
    isModuleFileUrl(binding.init)
  );
}

// The nearest declaration of `name` visible from `from`, or null for a global.
function findBinding(from: Node, name: string): Node | null {
  for (let current = parentOf(from); current; current = parentOf(current)) {
    if (isFunction(current)) {
      if (current.params.some((param) => bindsName(param, name))) return current;
      if (current.type === "FunctionExpression" && current.id?.name === name) return current;
      const hoisted = findVarBinding(current, name);
      if (hoisted) return hoisted;
    }
    if (current.type === "CatchClause" && bindsName(current.param, name)) return current;
    for (const statement of scopeStatements(current)) {
      const declaration =
        statement?.type === "ExportNamedDeclaration" ||
        statement?.type === "ExportDefaultDeclaration"
          ? statement.declaration
          : statement;
      if (declaration?.type === "VariableDeclaration") {
        const declarator = declaration.declarations.find((item) => bindsName(item.id, name));
        if (declarator) return declarator;
      }
      if (
        (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") &&
        declaration.id?.name === name
      )
        return declaration;
      if (
        declaration?.type === "ImportDeclaration" &&
        declaration.specifiers.some((specifier) => specifier.local.name === name)
      )
        return declaration;
    }
  }
  return null;
}

// `var` declarations are scoped to the containing function, even when nested
// inside a conditional, loop, or try statement. Do not descend into nested
// functions, which introduce a separate var scope.
function findVarBinding(fn: FunctionNode, name: string): Node | null {
  const visit = (node: Node): Node | null => {
    if (node !== fn && isFunction(node)) return null;
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") return null;
    if (node.type === "VariableDeclaration" && node.kind === "var") {
      const declarator = node.declarations.find((item) => bindsName(item.id, name));
      if (declarator) return declarator;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "__doctorParent" || key === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        const found = isNode(child) ? visit(child) : null;
        if (found) return found;
      }
    }
    return null;
  };
  return fn.body ? visit(fn.body) : null;
}

function scopeStatements(node: Node): ReadonlyArray<Node | null> {
  if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock")
    return node.body;
  if (node.type === "SwitchStatement") return node.cases.flatMap((item) => item.consequent);
  if (node.type === "ForStatement") return [node.init];
  if (node.type === "ForInStatement" || node.type === "ForOfStatement") return [node.left];
  return [];
}
