import {
  staticString,
  unwrapExpression,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";
import { HANDLER_WRAPPERS } from "./syntax.js";

// What a value is, as far as the handler's effects go. `data` is request input or a value the
// handler built; methods on it change nothing outside the request. Storage, database and file
// system handles are where writes happen. `pure` is a schema or helper library without effects.
type OriginKind =
  | "data"
  | "event"
  | "global"
  | "pure"
  | "record"
  | "storage"
  | "db"
  | "db-query"
  | "statement"
  | "fs";
type StatementKind = "read" | "write" | "unknown";

export interface Origin {
  kind: OriginKind | "unknown";
  label?: string;
  properties?: Map<string, Origin>;
  statement?: StatementKind;
}

export interface Effect {
  effect: "read" | "write" | "unknown";
  origin: Origin;
  label?: string;
  /** The same-file function a call runs, which the walk follows. */
  callee?: FunctionNode;
}

export const DATA: Origin = { kind: "data" };
export const UNKNOWN_ORIGIN: Origin = { kind: "unknown" };
export const UNKNOWN_EFFECT: Effect = { effect: "unknown", origin: UNKNOWN_ORIGIN };
export const READ: Effect = { effect: "read", origin: DATA };

const WRITE_SQL =
  /^\s*(?:insert\s+(?:or\s+\w+\s+)?into|update\s+\S+\s+set|delete\s+from|replace\s+into|truncate\s|(?:create|drop|alter)\s+(?:table|index|view|trigger))\b/i;
const READ_SQL = /^\s*select\b/i;

/** The origin of a value that is one of two others: unknown unless both have the same kind. */
export function combine(first: Origin, second: Origin, selection?: "conditional"): Origin {
  if (first.kind !== second.kind) return UNKNOWN_ORIGIN;
  if (first.kind === "statement") {
    const statement =
      first.statement === second.statement
        ? first.statement
        : selection === "conditional" &&
            (first.statement === "write" || second.statement === "write")
          ? "write"
          : "unknown";
    return { ...first, statement };
  }
  return first;
}

export function sqlEffect(kind: StatementKind | undefined, label: string): Effect {
  if (kind === "write") return { effect: "write", origin: DATA, label };
  return kind === "read" ? READ : UNKNOWN_EFFECT;
}

/** Whether the SQL a statement runs only reads, writes, or cannot be read. */
export function sqlKind(node: Node | null | undefined): StatementKind {
  const text = sqlText(node);
  if (text !== undefined) {
    if (WRITE_SQL.test(text)) return "write";
    if (READ_SQL.test(text) && !text.trim().replace(/;$/, "").includes(";")) return "read";
  }
  return "unknown";
}

function sqlText(input: Node | null | undefined): string | undefined {
  const node = unwrapExpression(input, HANDLER_WRAPPERS);
  if (node?.type === "TemplateLiteral")
    return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("?");
  return staticString(node, HANDLER_WRAPPERS);
}
