import { isAbsolute as isNativeAbsolute } from "node:path";
import { dirname, resolve } from "pathe";
import picomatch from "picomatch";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { propertyName, type AnyNode } from "../shared.js";
import type { BrowserImport } from "./browser-imports.js";
import {
  CLIENT_OPTIONS,
  clientMember,
  evaluate,
  UNKNOWN,
  type Scope,
  type Value,
} from "./evaluate.js";
import { within, type ModuleReader } from "./modules.js";
import { filterProperty, staticObject, type ResolveIdHook } from "./plugins.js";

export function couldResolveBuiltin(imported: BrowserImport, modules: ModuleReader) {
  const specifier = imported.specifier;
  if (/^(?:\.|\/|[\w-]+:)/.test(specifier) && !specifier.startsWith("virtual:")) return true;
  if (!specifier.startsWith("#")) return false;
  const { fs, project } = modules.ctx;
  for (let dir = dirname(imported.file); within(project.root, dir); dir = dirname(dir)) {
    const path = resolve(dir, "package.json");
    if (fs.stat(path)?.isFile()) {
      const manifest = fs.readJson(path) as { imports?: unknown } | undefined;
      return !manifest || Boolean(manifest.imports);
    }
    if (dir === project.root) break;
  }
  return false;
}

interface ResolvedValue {
  value: string;
  node: AnyNode;
  wrapped: boolean;
}

export function resolveSpecifier(
  hook: ResolveIdHook,
  imported: BrowserImport,
  modules: ModuleReader,
): ResolvedValue | null | typeof UNKNOWN {
  if (hook.filter) {
    if (!staticObject(hook.filter)) return UNKNOWN;
    const filter = filterProperty(hook.filter, "id");
    if (filter) {
      const passes = filterPasses(filter, imported.specifier, hook.scope);
      if (passes === UNKNOWN) return UNKNOWN;
      if (!passes) return null;
    }
  }
  const scope: Scope = {
    ...hook.scope,
    modules,
    locals: new Map(hook.scope.locals),
    clientThis: hook.fn.type !== "ArrowFunctionExpression",
  };
  const args: Value[] = [imported.specifier, imported.importerId, CLIENT_OPTIONS];
  for (const [index, param] of hook.fn.params.entries()) {
    if (param.type === "Identifier") scope.locals.set(param.name, args[index]);
    else if (param.type === "ObjectPattern" && index === 2) {
      bindUnknown(param, scope.locals);
      for (const prop of param.properties) {
        if (prop.type !== "Property" || prop.computed || prop.value.type !== "Identifier") continue;
        scope.locals.set(prop.value.name, clientMember(CLIENT_OPTIONS, propertyName(prop.key)));
      }
    } else bindUnknown(param, scope.locals);
  }
  const body = hook.fn.body;
  let hasVar = false;
  walk(body, (node) => {
    if (node.type === "VariableDeclaration" && node.kind === "var") hasVar = true;
  });
  if (hasVar) return UNKNOWN;
  const result =
    body.type === "BlockStatement" ? execute(body.body, scope) : resolvedValue(body, scope);
  return result === FALLS ? null : result === BREAKS ? UNKNOWN : result;
}

function filterPasses(filter: AnyNode, specifier: string, scope: Scope): boolean | typeof UNKNOWN {
  const id = specifier.replaceAll("\\", "/");
  const matches = (pattern: Value): boolean | typeof UNKNOWN => {
    if (pattern instanceof RegExp) {
      pattern.lastIndex = 0;
      return pattern.test(id);
    }
    if (typeof pattern === "string") {
      if (!pattern.startsWith("**") && !isNativeAbsolute(pattern))
        return isNativeAbsolute(id) ? UNKNOWN : false;
      return picomatch(pattern.replaceAll("\\", "/"), { dot: true })(id);
    }
    return UNKNOWN;
  };
  const list = (node: AnyNode, empty: boolean): boolean | typeof UNKNOWN => {
    if (!node) return empty;
    const value = evaluate(node, scope);
    if (!Array.isArray(value)) return matches(value);
    if (!value.length) return empty;
    const results = value.map(matches);
    return results.includes(true) ? true : results.includes(UNKNOWN) ? UNKNOWN : false;
  };
  if (filter.type === "ObjectExpression") {
    if (!staticObject(filter)) return UNKNOWN;
    const excluded = list(filterProperty(filter, "exclude"), false);
    const included = list(filterProperty(filter, "include"), true);
    if (excluded === true || included === false) return false;
    return excluded === UNKNOWN ? UNKNOWN : included;
  }
  return list(filter, true);
}

const FALLS = Symbol("fallthrough");
const BREAKS = Symbol("break");
type ExecutionResult = ResolvedValue | null | typeof UNKNOWN | typeof FALLS | typeof BREAKS;

function bindUnknown(pattern: AnyNode, locals: Map<string, Value>): void {
  switch (pattern?.type) {
    case "Identifier":
      locals.set(pattern.name, UNKNOWN);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties)
        bindUnknown(prop.type === "RestElement" ? prop.argument : prop.value, locals);
      break;
    case "ArrayPattern":
      for (const item of pattern.elements) bindUnknown(item, locals);
      break;
    case "AssignmentPattern":
      bindUnknown(pattern.left, locals);
      break;
    case "RestElement":
      bindUnknown(pattern.argument, locals);
      break;
  }
}

function execute(statements: AnyNode[], parent: Scope, declarations = statements): ExecutionResult {
  const locals = new Map(parent.locals);
  const scope = { ...parent, locals };
  for (const statement of declarations) {
    if (statement.type === "VariableDeclaration")
      for (const item of statement.declarations) bindUnknown(item.id, locals);
    if (["FunctionDeclaration", "ClassDeclaration"].includes(statement.type))
      bindUnknown(statement.id, locals);
  }
  for (const statement of statements) {
    const result = executeStatement(statement, scope);
    if (result !== FALLS) return result;
  }
  return FALLS;
}

function executeStatement(statement: AnyNode, scope: Scope): ExecutionResult {
  switch (statement?.type) {
    case "BlockStatement":
      return execute(statement.body, scope);
    case "ReturnStatement":
      return resolvedValue(statement.argument, scope);
    case "BreakStatement":
      return statement.label ? UNKNOWN : BREAKS;
    case "EmptyStatement":
    case "FunctionDeclaration":
    case undefined:
      return FALLS;
    case "VariableDeclaration":
      if (statement.kind === "var") return UNKNOWN;
      for (const item of statement.declarations) {
        if (item.id.type === "Identifier" && statement.kind === "const")
          scope.locals.set(item.id.name, evaluate(item.init, scope));
      }
      return FALLS;
    case "IfStatement": {
      const condition = evaluate(statement.test, scope);
      return condition === UNKNOWN
        ? UNKNOWN
        : executeStatement(condition ? statement.consequent : statement.alternate, scope);
    }
    case "SwitchStatement": {
      const discriminant = evaluate(statement.discriminant, scope);
      if (discriminant === UNKNOWN) return UNKNOWN;
      const declarations = statement.cases.flatMap((item: AnyNode) => item.consequent);
      const caseScope = { ...scope, locals: new Map(scope.locals) };
      for (const declaration of declarations) {
        if (declaration.type === "VariableDeclaration")
          for (const item of declaration.declarations) bindUnknown(item.id, caseScope.locals);
        if (["FunctionDeclaration", "ClassDeclaration"].includes(declaration.type))
          bindUnknown(declaration.id, caseScope.locals);
      }
      let start = -1;
      let fallback = -1;
      for (const [index, item] of statement.cases.entries()) {
        if (!item.test) {
          fallback = index;
          continue;
        }
        const value = evaluate(item.test, caseScope);
        if (value === UNKNOWN) return UNKNOWN;
        if (value === discriminant) {
          start = index;
          break;
        }
      }
      if (start < 0) start = fallback;
      if (start < 0) return FALLS;
      const result = execute(
        statement.cases.slice(start).flatMap((item: AnyNode) => item.consequent),
        caseScope,
        declarations,
      );
      return result === BREAKS ? FALLS : result;
    }
    default:
      return UNKNOWN;
  }
}

function resolvedValue(input: AnyNode, scope: Scope): ResolvedValue | null | typeof UNKNOWN {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node) return null;
  if (node.type === "AwaitExpression") return resolvedValue(node.argument, scope);
  if (node.type === "ConditionalExpression") {
    const test = evaluate(node.test, scope);
    return test === UNKNOWN
      ? UNKNOWN
      : resolvedValue(test ? node.consequent : node.alternate, scope);
  }
  if (node.type === "LogicalExpression") {
    const left = evaluate(node.left, scope);
    if (left === UNKNOWN) return UNKNOWN;
    const takesRight =
      node.operator === "&&" ? left : node.operator === "||" ? !left : left == null;
    return resolvedValue(takesRight ? node.right : node.left, scope);
  }
  if (node.type === "ObjectExpression") {
    const id = filterProperty(node, "id");
    return staticObject(node) && id ? (resolvedValue(id, scope) ?? UNKNOWN) : UNKNOWN;
  }
  const value = evaluate(node, scope);
  if (value === null || value === undefined || value === false) return null;
  if (typeof value !== "string") return UNKNOWN;
  const declarator =
    node.type === "Identifier" && !scope.locals.has(node.name)
      ? scope.module.consts.get(node.name)
      : undefined;
  return { value, node: declarator ?? node, wrapped: !/^(?:[./]|[a-z]+:\/\/|data:)/.test(value) };
}

function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type === "string") visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "__doctorParent" || key === "parent") continue;
    if (value && typeof value === "object") walk(value, visit);
  }
}
