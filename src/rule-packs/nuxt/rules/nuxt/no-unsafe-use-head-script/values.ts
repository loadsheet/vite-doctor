import type { ObjectProperty } from "oxc-parser";
import { resolveLexicalBinding } from "../../../../../core/internal/request-values.js";
import {
  isFunctionNode,
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";

/** A value no single node spells: no value, some falsy value, or one the check cannot know. */
interface MissingValue {
  type: "MissingValue";
}

interface FalsyValue {
  type: "FalsyValue";
}

interface UnknownValue {
  type: "UnknownValue";
}

/** Array entries whose order or count is unknown. */
export interface UnorderedEntries {
  type: "UnorderedEntries";
  entries: Value[];
}

/** Either value, for a write that may not have run. */
interface Alternatives {
  type: "Alternatives";
  consequent: Value;
  alternate: Value;
}

type Synthetic = MissingValue | FalsyValue | UnknownValue | UnorderedEntries | Alternatives;

/** A node the check follows, or a value it made up while replaying writes. */
export type Value = Node | Synthetic;

const SYNTHETIC_TYPES: ReadonlySet<string> = new Set([
  "MissingValue",
  "FalsyValue",
  "UnknownValue",
  "UnorderedEntries",
  "Alternatives",
]);

export type ValuePredicate = (node: Value) => boolean;

export type ResolveValue = (input: Value | null | undefined, matches: ValuePredicate) => boolean;

export interface ValueReader {
  resolve: ResolveValue;
  properties: (node: NodeOf<"ObjectExpression">, scriptEntry?: boolean) => Map<string, Value>;
  elements: (node: NodeOf<"ArrayExpression">) => Value[];
}

export const MISSING_VALUE: MissingValue = { type: "MissingValue" };

const FALSY_VALUE: FalsyValue = { type: "FalsyValue" };

export const UNKNOWN_VALUE: UnknownValue = { type: "UnknownValue" };

export const OPAQUE_ENTRIES: UnorderedEntries = { type: "UnorderedEntries", entries: [] };

type PrimitiveLiteral = Exclude<NodeOf<"Literal">, { regex: unknown }>;

export function isPrimitiveLiteral(node: Value | null | undefined): node is PrimitiveLiteral {
  return node?.type === "Literal" && !("regex" in node);
}

export function alternatives(previous: Value | undefined, value: Value): Alternatives {
  return { type: "Alternatives", consequent: previous ?? MISSING_VALUE, alternate: value };
}

type ReadPredicate = (node: Value, getterRead?: Node) => boolean;

const TRUTHY = 1;

const FALSY = 2;

const NULL = 4;

const UNDEFINED = 8;

const NULLISH = NULL | UNDEFINED;

const ANY_VALUE = TRUTHY | FALSY | NULLISH;

export function logicalFallback(operator: string): number {
  return operator === "&&" ? TRUTHY : operator === "||" ? FALSY | NULLISH : NULLISH;
}

/** Strips type syntax and parentheses; a made-up value has none. */
export function unwrapValue(value: Value | null | undefined): Value | null | undefined {
  if (!value || isSynthetic(value)) return value;
  return unwrapExpression(value, TYPE_AND_PARENS);
}

function isSynthetic(value: Value): value is Synthetic {
  return SYNTHETIC_TYPES.has(value.type);
}

export function someValue(input: Value | null | undefined, matches: ReadPredicate): boolean {
  return expressionResults(input, (node) => {
    if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression")
      return matches(node);
    const { body } = node;
    if (body && body.type !== "BlockStatement")
      return someValue(body, (value, read) => matches(value, read ?? body));
    const result = returnedValue(body, matches);
    return result.found || (!result.terminates && matches(MISSING_VALUE));
  });
}

export function expressionResults(
  input: Value | null | undefined,
  visit: (node: Value, kind: number) => boolean,
  bindings = new Set<Node>(),
): boolean {
  const node = unwrapValue(input);
  if (
    !node ||
    node === MISSING_VALUE ||
    (node.type === "UnaryExpression" && node.operator === "void") ||
    (node.type === "Identifier" && node.name === "undefined" && !resolveLexicalBinding(node))
  )
    return visit(MISSING_VALUE, UNDEFINED);
  if (node.type === "ConditionalExpression" || node.type === "Alternatives") {
    const truthiness = node.type === "Alternatives" ? null : staticTruthiness(node.test);
    return (
      (truthiness !== false && expressionResults(node.consequent, visit, bindings)) ||
      (truthiness !== true && expressionResults(node.alternate, visit, bindings))
    );
  }
  if (node.type === "LogicalExpression") {
    const fallback = logicalFallback(node.operator);
    // A number, not a flag: the callback sets it, which a boolean's narrowing would miss.
    let fallbackKinds = 0;
    const found = expressionResults(
      node.left,
      (value, kind) => {
        fallbackKinds |= kind & fallback;
        const kept = kind & ~fallback;
        if (kept === 0) return false;
        if (node.operator !== "&&" || kept === kind) return visit(value, kept);
        const present = kept & ~UNDEFINED;
        return (
          ((kept & UNDEFINED) !== 0 && visit(MISSING_VALUE, UNDEFINED)) ||
          (present !== 0 && visit(FALSY_VALUE, present))
        );
      },
      bindings,
    );
    return found || (fallbackKinds !== 0 && expressionResults(node.right, visit, bindings));
  }
  return visit(node, expressionKind(node, bindings));
}

function expressionKind(node: Value, bindings: Set<Node>): number {
  if (node.type === "Identifier") {
    const binding = resolveLexicalBinding(node);
    if (isConstant(binding) && !bindings.has(binding)) {
      bindings.add(binding);
      let kinds = 0;
      expressionResults(
        binding.init,
        (_, kind) => {
          kinds |= kind;
          return false;
        },
        bindings,
      );
      bindings.delete(binding);
      return kinds;
    }
  }
  if (
    (node.type === "UnaryExpression" && node.operator === "!") ||
    (node.type === "BinaryExpression" &&
      ["==", "!=", "===", "!==", "<", "<=", ">", ">=", "in", "instanceof"].includes(
        node.operator,
      )) ||
    (node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "Boolean" &&
      !resolveLexicalBinding(node.callee))
  )
    return TRUTHY | FALSY;
  if (node.type === "Literal" && node.value === null) return NULL;
  const truthiness = staticTruthiness(node);
  return truthiness === null ? ANY_VALUE : truthiness ? TRUTHY : FALSY;
}

interface ReturnResult {
  found: boolean;
  terminates: boolean;
}

export function returnedValue(node: Node | null | undefined, matches: ReadPredicate): ReturnResult {
  const empty = { found: false, terminates: false };
  if (!node) return empty;
  if (node.type === "ReturnStatement")
    return {
      found: someValue(node.argument, (value, read) => matches(value, read ?? node)),
      terminates: true,
    };
  if (node.type === "ThrowStatement") return { found: false, terminates: true };
  if (node.type === "BreakStatement" || node.type === "ContinueStatement")
    return { found: false, terminates: true };
  if (node.type === "BlockStatement") return statementsResult(node.body, matches);
  if (node.type === "TryStatement") {
    const finalizer = returnedValue(node.finalizer, matches);
    if (finalizer.terminates) return finalizer;
    const block = returnedValue(node.block, matches);
    const canThrow = mayThrow(node.block);
    const handler = canThrow ? returnedValue(node.handler?.body, matches) : empty;
    return {
      found: finalizer.found || block.found || handler.found,
      terminates: block.terminates && (!node.handler || !canThrow || handler.terminates),
    };
  }
  if (node.type === "IfStatement") {
    const truthiness = staticTruthiness(node.test);
    if (truthiness !== null)
      return returnedValue(truthiness ? node.consequent : node.alternate, matches);
    const consequent = returnedValue(node.consequent, matches);
    const alternate = returnedValue(node.alternate, matches);
    return {
      found: consequent.found || alternate.found,
      terminates: consequent.terminates && alternate.terminates,
    };
  }
  if (node.type === "LabeledStatement") {
    const result = returnedValue(node.body, matches);
    return result.terminates && containsBreakToLabel(node.body, node.label.name)
      ? { found: result.found, terminates: false }
      : result;
  }
  if (
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement"
  ) {
    if (
      (node.type === "ForStatement" || node.type === "WhileStatement") &&
      staticTruthiness(node.test) === false
    )
      return empty;
    return { found: returnedValue(node.body, matches).found, terminates: false };
  }
  if (node.type === "SwitchStatement") {
    let found = false;
    for (const switchCase of node.cases) {
      const result = statementsResult(switchCase.consequent, matches);
      found ||= result.found;
    }
    return { found, terminates: false };
  }
  return empty;
}

function statementsResult(statements: readonly Node[], matches: ReadPredicate): ReturnResult {
  let found = false;
  for (const statement of statements) {
    const result = returnedValue(statement, matches);
    found ||= result.found;
    if (result.terminates) return { found, terminates: true };
  }
  return { found, terminates: false };
}

/** Keys of a node that hold no child node. */
const NON_CHILD_KEYS = new Set(["type", "loc", "range", "start", "end", "parent", "raw"]);

/** The child nodes of `node`, found from its own properties rather than its visitor keys. */
function childNodes(node: Node): Node[] {
  return Object.entries(node).flatMap(([key, value]: [string, unknown]) => {
    if (NON_CHILD_KEYS.has(key)) return [];
    return (Array.isArray(value) ? value : [value]).filter(isNode);
  });
}

function containsBreakToLabel(node: Node, label: string): boolean {
  if (node.type === "BreakStatement") return node.label?.name === label;
  if (isFunctionNode(node)) return false;
  return childNodes(node).some((child) => containsBreakToLabel(child, label));
}

const ALWAYS_TRUTHY_TYPES: ReadonlySet<string> = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

export function staticTruthiness(input: Value | null | undefined): boolean | null {
  const node = unwrapValue(input);
  if (node && ALWAYS_TRUTHY_TYPES.has(node.type)) return true;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return Boolean(node.quasis[0].value.cooked);
  return node?.type === "Literal" ? Boolean(node.value) : null;
}

const THROWING_TYPES: ReadonlySet<string> = new Set([
  "Identifier",
  "ThrowStatement",
  "CallExpression",
  "NewExpression",
  "MemberExpression",
  "ChainExpression",
  "AwaitExpression",
  "YieldExpression",
  "SpreadElement",
  "BinaryExpression",
  "AssignmentExpression",
  "UpdateExpression",
]);

function mayThrow(node: Node): boolean {
  if (THROWING_TYPES.has(node.type)) return true;
  if (node.type === "Property")
    return (node.computed && mayThrow(node.key)) || mayThrow(node.value);
  if (isFunctionNode(node)) return false;
  return childNodes(node).some((child) => mayThrow(child));
}

export function objectProperties(
  node: Value | null | undefined,
  readSpread?: (node: Node, read: Node) => Value | null,
  applyWrites?: (
    node: NodeOf<"ObjectExpression">,
    properties: Map<string, Value>,
    read: Node | undefined,
  ) => void,
): Map<string, Value> {
  const seen = new Set<Node>();
  const readObject = (
    input: Value | null | undefined,
    read?: Node,
  ): { properties: Map<string, Value>; opaque: boolean } => {
    const value = unwrapValue(input);
    if (value?.type === "Identifier") {
      const binding = resolveLexicalBinding(value);
      if (isConstant(binding) && !seen.has(binding)) {
        seen.add(binding);
        const result = readObject(binding.init, read);
        seen.delete(binding);
        return result;
      }
    }
    const properties = new Map<string, Value>();
    if (value?.type !== "ObjectExpression" || seen.has(value))
      return { properties, opaque: value?.type !== "Literal" };
    seen.add(value);
    let opaque = false;
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const spread = property.argument;
        const source = readObject(readSpread ? readSpread(spread, spread) : spread, spread);
        if (source.opaque) {
          opaque = true;
          properties.clear();
        }
        for (const [key, entry] of source.properties) properties.set(key, entry);
      } else {
        const key = propertyKeyName(property);
        if (key === null) {
          opaque = true;
          properties.clear();
        } else if (property.kind !== "set") properties.set(key, property.value);
      }
    }
    applyWrites?.(value, properties, read);
    seen.delete(value);
    return { properties, opaque };
  };
  return readObject(node).properties;
}

export function isConstant(
  binding: Node | null | undefined,
): binding is NodeOf<"VariableDeclarator"> {
  if (binding?.type !== "VariableDeclarator" || binding.id.type !== "Identifier") return false;
  const declaration = parentOf(binding);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}

function propertyKeyName(property: ObjectProperty): string | null {
  const key = property.key;
  if (!property.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
}
