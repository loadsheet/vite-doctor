import { type Node, type NodeOf } from "../../../../core/ast.js";
import { createLocalEvidence } from "../local-evidence.js";

type Evidence = ReturnType<typeof createLocalEvidence>;

// `record`: a string index signature filled by someone else, so every key is a lookup into caller data.
// `literal`: an object literal written in this file, a lookup table whose keys are in the source.
export type RecordKind = "record" | "literal";

export type KeyKind = "safe" | "unknown" | "broad";

export type Lookup = {
  node: Node;
  kind: "in" | "read";
  record: Node;
  key: Node;
  text: Text;
};

type Text = { record: string; key: string };

/** What the rule learns about one file before it reports. */
export type InheritedKeyState = {
  evidence: Evidence;
  /** Type aliases and interfaces declared at the top level, by name. */
  types: Map<string, NodeOf<"TSTypeAliasDeclaration" | "TSInterfaceDeclaration">[]>;
  lookups: Lookup[];
  /** The Vue SFC template, whose expressions are outside the script AST. */
  template: { content?: string; src?: string } | null | undefined;
};

export const ITERATION_METHODS = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flatMap",
  "forEach",
  "map",
  "some",
]);

export const OWN_KEY_SOURCES = new Set(["keys", "entries", "getOwnPropertyNames"]);

export const SAFE_TYPEOF = new Set(["string", "number", "boolean", "bigint", "symbol"]);

export const PICK_METHODS = new Set(["at", "find", "findLast"]);

export const KEY_LIST_METHODS = new Set([
  "filter",
  "sort",
  "toSorted",
  "slice",
  "reverse",
  "toReversed",
]);

export const STRING_KEY_METHODS = new Set([
  "toLowerCase",
  "toUpperCase",
  "trim",
  "toLocaleLowerCase",
]);

// Date formatting always yields digits, spaces or "Invalid Date", never a bare identifier.
export const DATE_TEXT_METHODS = new Set([
  "toDateString",
  "toISOString",
  "toLocaleDateString",
  "toLocaleTimeString",
  "toTimeString",
  "toUTCString",
]);

export const REF_FACTORIES = new Set(["ref", "shallowRef", "computed", "useState"]);

export const FUNCTIONS = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"];

export const PROTOTYPE_NAMES = Object.getOwnPropertyNames(Object.prototype);

// Properties an inherited Object.prototype function has. Reading any other property off it gives
// undefined, the same as a missing entry.
export const FUNCTION_MEMBERS = new Set([
  ...PROTOTYPE_NAMES,
  ...Object.getOwnPropertyNames(Function.prototype),
  "prototype",
]);

export const PROTOTYPE_KEYS = PROTOTYPE_NAMES.map((key) => key.toLowerCase());
