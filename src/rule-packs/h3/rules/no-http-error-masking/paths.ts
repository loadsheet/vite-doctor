import type { ArrayExpression } from "oxc-parser";
import {
  isNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

export const analysisLimit = Symbol("HTTP error analysis limit");
type Outcome = number | "server-error" | "normal" | "exit" | "throw" | "break" | "continue";

type Identifier = NodeOf<"Identifier">;
/** A class or function the interpreter can invoke. */
export type Callable = FunctionNode | NodeOf<"ClassDeclaration" | "ClassExpression">;
/** What a name resolves to: its declaring identifier, or the class that declares it inside itself. */
export type Binding = Identifier | NodeOf<"ClassDeclaration" | "ClassExpression">;
/** A resolved binding. The key is `undefined` when the name did not resolve; the maps store those too. */
export type BindingKey = Binding | undefined;
/** A node the program does not contain: stands for a value the interpreter cannot know. */
export type Unknown = { type: "UnknownExpression" };
/** What the interpreter evaluates: a program node, or the stand-in for an unknown value. */
export type Subject = Node | Unknown;
/** The elements of an array literal, or of the generator an array iterator was replaced with. */
export type ElementList = readonly ArrayExpression["elements"][number][];

/** Resolves a name to its binding; `location` (default: the reference itself) picks the scope. */
export type ResolveBinding = (reference: { name: string }, location?: Node) => BindingKey;

export interface Path {
  budget: { remaining: number };
  resolveBinding: ResolveBinding;
  outcome: Outcome;
  label?: string;
  conditions: ReadonlyMap<string, boolean>;
  bindings?: Bindings;
  functions?: ReadonlyMap<BindingKey, Callable>;
  superClasses?: ReadonlyMap<Callable, Callable>;
  objects?: ReadonlyMap<BindingKey, NodeOf<"ObjectExpression">>;
  promises?: ReadonlyMap<BindingKey, Value>;
  calls?: readonly Callable[];
  value?: Value;
  errors?: ReadonlyMap<number, Outcome>;
  literals?: ReadonlyMap<BindingKey, { literal: unknown }>;
  uninitialized?: ReadonlySet<BindingKey>;
  arrayIteratorElements?: ElementList | null;
  asyncBody?: boolean;
  adoptingAsync?: boolean;
  /** Major version of the resolved h3 runtime; unset when Doctor could not resolve it. */
  h3Major?: number;
  autoImports: boolean;
}

// `httpError` marks values h3 v2 builds with `new HTTPError()`, so `instanceof HTTPError` holds.
export type ErrorValue = {
  id: number;
  status: Outcome;
  instanceofError?: boolean;
  httpError?: boolean;
};
export type Value =
  | { error: ErrorValue }
  | { literal: unknown }
  | { promise: { outcome: Outcome; value?: Value } };
export type Bindings = ReadonlyMap<BindingKey, ErrorValue>;

/** A path that completed normally and carries the value of the evaluated node. */
export type NormalPath = Path & {
  value: Value | undefined;
  bindings: Bindings;
  outcome: "normal";
  label: undefined;
};

/** The inputs every branch of evaluateOutcomes reads. */
export interface Evaluation<N extends Subject = Subject> {
  node: N;
  path: Path;
  bindings: Bindings;
  conditions: Set<string>;
  argumentValues?: readonly (Value | undefined)[];
  evaluatedArguments?: readonly Subject[];
  normal: NormalPath;
}

/**
 * A node the program does not contain, built to be evaluated as if it did. The interpreter reads
 * only the fields given here; `start` and `end` are never read on a synthetic node. `Loose` names
 * fields that hold stand-ins (`Unknown`) a real node's field type would not accept.
 */
export function synthetic<T extends Node, Loose extends object = Record<never, never>>(
  fields: Omit<T, "start" | "end" | "range" | "parent" | keyof Loose> & Loose,
): T;
export function synthetic(fields: object): Node {
  // Boundary: the fields are the whole node; it has no source position.
  return fields as Node;
}

/** `unwrapExpression` for a subject: an unknown value has nothing to unwrap. */
export function unwrapSubject(node: Subject | null | undefined): Subject | null | undefined {
  return node && node.type !== "UnknownExpression" ? unwrapExpression(node, TYPE_AND_PARENS) : node;
}

export function pathKey(value: unknown): string {
  return JSON.stringify(value, (_key, value) =>
    typeof value === "bigint" ? { bigint: String(value) } : value,
  );
}

export function conditionKey(
  node: { name: string },
  path: Path,
  location: Node | undefined = isNode(node) ? node : undefined,
): string {
  const binding = path.resolveBinding(node, location);
  return binding ? `${binding.start}:${node.name}` : node.name;
}

export function errorStatus(value: ErrorValue | undefined, path: Path): Outcome | undefined {
  return value && (path.errors?.get(value.id) ?? value.status);
}

export function compoundStatus(
  operator: string,
  previous: number,
  operand: number,
): number | undefined {
  switch (operator) {
    case "+=":
      return previous + operand;
    case "-=":
      return previous - operand;
    case "*=":
      return previous * operand;
    case "/=":
      return previous / operand;
    case "%=":
      return previous % operand;
    case "**=":
      return previous ** operand;
    case "|=":
      return previous | operand;
    case "&=":
      return previous & operand;
    case "^=":
      return previous ^ operand;
    case "<<=":
      return previous << operand;
    case ">>=":
      return previous >> operand;
    case ">>>=":
      return previous >>> operand;
  }
}
