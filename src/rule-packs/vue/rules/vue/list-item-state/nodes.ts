import type { Program } from "oxc-parser";
import {
  isNode,
  isNodeOf,
  unwrapExpression,
  type Node,
  type WrapperSet,
} from "../../../../../core/ast.js";
import type { SfcHandle } from "../../../../../core/index.js";

// Narrower than vue-api's `unwrapTs` and core's TYPE_WRAPPERS: this one crosses neither
// `<T>x` (TSTypeAssertion) nor `x<T>` (TSInstantiationExpression).
const TS_VALUE_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

export function unwrapTs<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, TS_VALUE_WRAPPERS);
}

/** The statement itself, or what `export` declares when it is an export. */
export function declarationOf(statement: Node): Node | null {
  return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}

/** The program of the SFC's `<script>` and `<script setup>` blocks together. */
export function mergedProgram(sfc: SfcHandle | undefined): Program | undefined {
  const ast = sfc?.getScriptAst("merged");
  return isNodeOf(ast, "Program") ? ast : undefined;
}

/**
 * Visits `root` and every node below it, following every own property but `parent` and keys that
 * start with `_`, and entering only objects with a string `type`. Kept apart from shared
 * `walkScriptLocal` (it follows `parent` and untyped objects) and core `walk` (visitor keys).
 */
export function walkNodes(root: Node, visit: (node: Node) => void): void {
  const walkValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) walkValue(child);
      return;
    }
    if (!isNode(value)) return;
    visit(value);
    for (const [key, child] of Object.entries(value)) {
      if (key === "parent" || key.startsWith("_")) continue;
      walkValue(child);
    }
  };
  walkValue(root);
}
