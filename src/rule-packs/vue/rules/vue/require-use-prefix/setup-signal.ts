import type { CallExpression } from "oxc-parser";
import {
  isFunctionNode,
  isNode,
  scopeNode,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type FunctionNode,
  type Node,
} from "../../../../../core/ast.js";
import {
  CONTEXT_GUARDS,
  INJECTION_APIS,
  isContextAccessor,
  isUseName,
  isVueSource,
  LIFECYCLE_HOOKS,
  NON_COMPOSABLE_SOURCES,
} from "./apis.js";
import { callIdentity, offset, type ApiIdentity, type Bindings } from "./bindings.js";

interface SetupSignal {
  name: string;
}

function guardName(node: Node, bindings: Bindings): string | null {
  const target = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (target.type === "Identifier") {
    const variable = bindings.get(offset(target));
    if (
      !variable ||
      variable.references.some((reference) => reference.isWrite() && !reference.init)
    )
      return null;
    const definition = variable.defs.at(0);
    if (definition?.type !== "Variable" || definition.parent.kind !== "const") return null;
    const init = unwrapExpression(scopeNode(definition.node.init), TYPE_PARENS_CHAIN);
    if (init?.type !== "CallExpression") return null;
    return guardName(init, bindings);
  }
  if (target.type !== "CallExpression") return null;
  const api = callIdentity(target, bindings);
  return api && CONTEXT_GUARDS.has(api.name) && isVueSource(api.source) ? api.name : null;
}

function guaranteesContext(test: Node | null, truth: boolean, bindings: Bindings): boolean {
  const node = unwrapExpression(test, TYPE_PARENS_CHAIN);
  if (!node) return false;
  if (node.type === "UnaryExpression" && node.operator === "!")
    return guaranteesContext(node.argument, !truth, bindings);
  if (node.type === "LogicalExpression" && ["&&", "||"].includes(node.operator)) {
    const left = guaranteesContext(node.left, truth, bindings);
    const right = guaranteesContext(node.right, truth, bindings);
    return (node.operator === "&&") === truth ? left || right : left && right;
  }
  if (node.type === "BinaryExpression" && ["==", "!=", "===", "!=="].includes(node.operator)) {
    const literal = node.left.type === "Literal" ? node.left : node.right;
    const value = literal === node.left ? node.right : node.left;
    const name = guardName(value, bindings);
    if (!name || literal.type !== "Literal") return false;
    const equal = node.operator === "==" || node.operator === "===";
    if (
      literal.value === null &&
      name !== "hasInjectionContext" &&
      (node.operator.length === 2 || name === "getCurrentInstance")
    )
      return truth !== equal;
    if (typeof literal.value === "boolean" && name === "hasInjectionContext")
      return truth === (equal === literal.value);
  }
  return truth && guardName(node, bindings) !== null;
}

const SKIPPED_KEYS = new Set([
  "__doctorParent",
  "typeAnnotation",
  "returnType",
  "typeArguments",
  "typeParameters",
]);
const EXITING_STATEMENTS = new Set([
  "ReturnStatement",
  "ThrowStatement",
  "BreakStatement",
  "ContinueStatement",
]);
const TYPE_SYNTAX_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

function isTypeOnlyNode(node: Node) {
  return node.type.startsWith("TS") && !TYPE_SYNTAX_WRAPPERS.has(node.type);
}

/**
 * The first call in `fn` that only works during component setup, outside every guard that proves
 * a context exists. `composable` says whether a `use*` call needs Vue's setup context.
 */
export function setupContextSignal(
  fn: FunctionNode,
  bindings: Bindings,
  isNuxt: boolean,
  composable: (api: ApiIdentity, call: CallExpression) => boolean,
): SetupSignal | null {
  let signal: SetupSignal | null = null;
  const detect = (node: Node) => {
    if (
      node.type === "MemberExpression" &&
      !node.optional &&
      guardName(node.object, bindings) === "getCurrentInstance"
    )
      signal = { name: "getCurrentInstance" };
    if (node.type !== "CallExpression") return;
    const api = callIdentity(node, bindings);
    if (!api) return;
    const { name, source } = api;
    if ((LIFECYCLE_HOOKS.has(name) || INJECTION_APIS.has(name)) && isVueSource(source))
      signal = { name };
    if (
      isUseName(name) &&
      !isContextAccessor(name, source, isNuxt) &&
      !(source && NON_COMPOSABLE_SOURCES.test(source)) &&
      composable(api, node)
    )
      signal = { name };
  };
  // null means the path exits; only facts shared by all surviving paths carry on.
  function scan(value: unknown, guarded: boolean): boolean | null {
    if (Array.isArray(value)) {
      const children: unknown[] = value;
      let state: boolean | null = guarded;
      for (const child of children) {
        if (state === null) break;
        state = scan(child, state);
      }
      return state;
    }
    if (!isNode(value)) return guarded;
    const node = value;
    if (isTypeOnlyNode(node) || isFunctionNode(node) || node.type === "ClassBody") return guarded;
    if (node.type === "BlockStatement") return scan(node.body, guarded);
    if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
      scan(node.test, guarded);
      const positive = scan(
        node.consequent,
        guarded || guaranteesContext(node.test, true, bindings),
      );
      const negative = scan(
        node.alternate,
        guarded || guaranteesContext(node.test, false, bindings),
      );
      return positive === null ? negative : negative === null ? positive : positive && negative;
    }
    if (node.type === "WhileStatement" || node.type === "ForStatement") {
      if (node.type === "ForStatement") scan(node.init, guarded);
      scan(node.test, guarded);
      const inLoop = guarded || guaranteesContext(node.test, true, bindings);
      scan(node.body, inLoop);
      if (node.type === "ForStatement") scan(node.update, inLoop);
      return guarded;
    }
    if (node.type === "LogicalExpression") {
      scan(node.left, guarded);
      scan(
        node.right,
        guarded ||
          (node.operator !== "??" &&
            guaranteesContext(node.left, node.operator === "&&", bindings)),
      );
      return guarded;
    }
    if (!guarded && !signal) detect(node);
    const entries: [string, unknown][] = Object.entries(node);
    for (const [key, child] of entries) if (!SKIPPED_KEYS.has(key)) scan(child, guarded);
    return EXITING_STATEMENTS.has(node.type) ? null : guarded;
  }
  scan(fn.body, false);
  return signal;
}
