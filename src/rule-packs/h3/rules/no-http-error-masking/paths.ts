import type { AnyNode } from "../shared.js";

export const analysisLimit = Symbol("HTTP error analysis limit");
type Outcome = number | "server-error" | "normal" | "exit" | "throw" | "break" | "continue";

export interface Path {
  budget: { remaining: number };
  resolveBinding: (node: AnyNode, location?: AnyNode) => AnyNode;
  outcome: Outcome;
  label?: string;
  conditions: ReadonlyMap<string, boolean>;
  bindings?: Bindings;
  functions?: ReadonlyMap<AnyNode, AnyNode>;
  superClasses?: ReadonlyMap<AnyNode, AnyNode>;
  objects?: ReadonlyMap<AnyNode, AnyNode>;
  promises?: ReadonlyMap<AnyNode, Value>;
  calls?: readonly AnyNode[];
  value?: Value;
  errors?: ReadonlyMap<number, Outcome>;
  literals?: ReadonlyMap<AnyNode, { literal: unknown }>;
  uninitialized?: ReadonlySet<AnyNode>;
  arrayIteratorElements?: AnyNode[] | null;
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
export type Bindings = ReadonlyMap<AnyNode, ErrorValue>;

/** A path that completed normally and carries the value of the evaluated node. */
export type NormalPath = Path & {
  value: Value | undefined;
  bindings: Bindings;
  outcome: "normal";
  label: undefined;
};

/** The inputs every branch of evaluateOutcomes reads. */
export interface Evaluation {
  node: AnyNode;
  path: Path;
  bindings: Bindings;
  conditions: Set<string>;
  argumentValues?: readonly (Value | undefined)[];
  evaluatedArguments?: AnyNode[];
  normal: NormalPath;
}

export function pathKey(value: unknown): string {
  return JSON.stringify(value, (_key, value) =>
    typeof value === "bigint" ? { bigint: String(value) } : value,
  );
}

export function conditionKey(node: AnyNode, path: Path, location = node): string {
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
