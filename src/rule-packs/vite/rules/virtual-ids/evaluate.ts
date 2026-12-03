import { unwrapExpression, TYPE_AND_PARENS, type Node, type NodeOf } from "../../../../core/ast.js";
import type { ModuleReader, ParsedModule } from "./modules.js";

export const UNKNOWN = Symbol("unknown");
export const CLIENT_OPTIONS = Symbol("client options");
const CLIENT_ENVIRONMENT = Symbol("client environment");
const CLIENT_ENV_CONFIG = Symbol("client environment config");
type Primitive = string | number | bigint | boolean | null | undefined;
export type Value =
  | Primitive
  | RegExp
  | Value[]
  | typeof UNKNOWN
  | typeof CLIENT_OPTIONS
  | typeof CLIENT_ENVIRONMENT
  | typeof CLIENT_ENV_CONFIG;

export interface Scope {
  module: ParsedModule;
  modules: ModuleReader;
  locals: Map<string, Value>;
  depth: number;
  clientThis?: boolean;
}

export function clientMember(target: Value, key: string | undefined): Value {
  if (target === CLIENT_OPTIONS && (key === "ssr" || key === "isEntry")) return false;
  if (target === CLIENT_ENVIRONMENT && key === "name") return "client";
  if (target === CLIENT_ENVIRONMENT && key === "config") return CLIENT_ENV_CONFIG;
  if (target === CLIENT_ENV_CONFIG && key === "consumer") return "client";
  return UNKNOWN;
}

export function evaluate(input: Node | null | undefined, scope: Scope): Value {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || scope.depth > 24) return UNKNOWN;
  switch (node.type) {
    case "Literal":
      if ("regex" in node) {
        try {
          return new RegExp(node.regex.pattern, node.regex.flags);
        } catch {
          // A pattern this engine rejects has no value Doctor can test ids against.
          return UNKNOWN;
        }
      }
      return node.value;
    case "TemplateLiteral": {
      let out = "";
      for (let index = 0; index < node.quasis.length; index++) {
        const cooked = node.quasis[index].value.cooked;
        if (cooked === null) return UNKNOWN;
        out += cooked;
        if (index < node.expressions.length) {
          const value = evaluate(node.expressions[index], scope);
          if (!isPrimitive(value)) return UNKNOWN;
          out += String(value);
        }
      }
      return out;
    }
    case "Identifier":
      return identifierValue(node.name, scope);
    case "ChainExpression":
      return evaluate(node.expression, scope);
    case "MemberExpression": {
      const key = node.computed ? evaluate(node.property, scope) : node.property.name;
      if (typeof key !== "string") return UNKNOWN;
      if (scope.clientThis && node.object.type === "ThisExpression" && key === "environment")
        return CLIENT_ENVIRONMENT;
      return clientMember(evaluate(node.object, scope), key);
    }
    case "ArrayExpression": {
      const values: Value[] = [];
      for (const element of node.elements) {
        if (!element || element.type === "SpreadElement") return UNKNOWN;
        const value = evaluate(element, scope);
        if (value === UNKNOWN) return UNKNOWN;
        values.push(value);
      }
      return values;
    }
    case "UnaryExpression": {
      if (node.operator === "void") return undefined;
      const value = evaluate(node.argument, scope);
      if (value === UNKNOWN) return UNKNOWN;
      return node.operator === "!" ? !value : UNKNOWN;
    }
    case "BinaryExpression": {
      const left = evaluate(node.left, scope);
      const right = evaluate(node.right, scope);
      if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
      if (node.operator === "+" && isPrimitive(left) && isPrimitive(right))
        return typeof left === "number" && typeof right === "number"
          ? left + right
          : String(left) + String(right);
      if (!isPrimitive(left) || !isPrimitive(right)) return UNKNOWN;
      if (node.operator === "===" || node.operator === "==") return left === right;
      if (node.operator === "!==" || node.operator === "!=") return left !== right;
      return UNKNOWN;
    }
    case "LogicalExpression": {
      const left = evaluate(node.left, scope);
      if (left === UNKNOWN) return UNKNOWN;
      if (node.operator === "&&") return left ? evaluate(node.right, scope) : left;
      if (node.operator === "||") return left ? left : evaluate(node.right, scope);
      return left ?? evaluate(node.right, scope);
    }
    case "ConditionalExpression": {
      const test = evaluate(node.test, scope);
      if (test === UNKNOWN) return UNKNOWN;
      return evaluate(test ? node.consequent : node.alternate, scope);
    }
    case "CallExpression":
      return evaluateCall(node, scope);
    default:
      return UNKNOWN;
  }
}

function evaluateCall(node: NodeOf<"CallExpression">, scope: Scope): Value {
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  if (callee.type !== "MemberExpression" || node.optional) return UNKNOWN;
  const method = callee.computed ? undefined : callee.property.name;
  const target = evaluate(callee.object, scope);
  const args = node.arguments.map((argument) => evaluate(argument, scope));
  if (target === UNKNOWN || args.includes(UNKNOWN)) return UNKNOWN;
  const [first, second] = args;
  if (target instanceof RegExp && method === "test" && typeof first === "string") {
    target.lastIndex = 0;
    return target.test(first);
  }
  if (Array.isArray(target) && method === "includes") return target.includes(first);
  if (typeof target !== "string") return UNKNOWN;
  switch (method) {
    case "startsWith":
      return typeof first === "string" ? target.startsWith(first) : UNKNOWN;
    case "endsWith":
      return typeof first === "string" ? target.endsWith(first) : UNKNOWN;
    case "includes":
      return typeof first === "string" ? target.includes(first) : UNKNOWN;
    case "slice":
      return typeof first === "number" && (second === undefined || typeof second === "number")
        ? target.slice(first, second)
        : UNKNOWN;
    default:
      return UNKNOWN;
  }
}

function identifierValue(name: string, scope: Scope): Value {
  if (scope.locals.has(name)) return scope.locals.get(name);
  if (name === "undefined") return undefined;
  const declarator = scope.module.consts.get(name);
  if (declarator)
    return evaluate(declarator.init, { ...scope, locals: new Map(), depth: scope.depth + 1 });
  const imported = scope.module.imports.get(name);
  if (imported) return importedValue(scope, scope.module, imported.source, imported.imported);
  return UNKNOWN;
}

function importedValue(scope: Scope, from: ParsedModule, source: string, name: string): Value {
  if (scope.depth > 24) return UNKNOWN;
  const file = scope.modules.resolveImport(from.path, source);
  const module = file ? scope.modules.read(file) : null;
  if (!module) return UNKNOWN;
  const next: Scope = { ...scope, module, locals: new Map(), depth: scope.depth + 1 };
  const exported = module.exports.get(name);
  if (exported && "source" in exported)
    return importedValue(next, module, exported.source, exported.imported);
  if (exported) return identifierValue(exported.local, next);
  for (const star of module.starExports) {
    const value = importedValue(next, module, star, name);
    if (value !== UNKNOWN) return value;
  }
  return UNKNOWN;
}

function isPrimitive(value: Value): value is Primitive {
  return typeof value !== "symbol" && !(value instanceof RegExp) && !Array.isArray(value);
}
