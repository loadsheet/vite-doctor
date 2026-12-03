import { createRule } from "../../../core/index.js";
import { isTypeScriptSource, report } from "./shared.js";
import {
  createLocalEvidence,
  expression,
  isMemberExpression,
  type LocalEvidence,
} from "./local-evidence.js";
import type { Node, NodeOf } from "../../../core/ast.js";

const ruleId = "typescript/evidence/no-known-value-widening";

export const noKnownValueWidening = createRule({
  meta: {
    id: "typescript/evidence/no-known-value-widening",
    title: "Preserve known values in local declarations",
    description: "Detect local annotations that discard known values or object keys.",
    why: "Broad annotations can discard useful evidence from an initializer. This rule checks local variable annotations with direct syntax evidence and open Record annotations on object literals with named properties. It skips empty and spread-only object literals, finite-key Records, exported or `let` bindings, property writes or deletes, and reads with a runtime or undeclared key at the top level. It does not infer imported types, calls, or generic aliases.",
    recommendedReplacement:
      "Use `satisfies` to keep contextual typing and preserve more of the initializer's type. Run TypeScript to check that each use accepts the narrower type.",
    examples: [
      {
        title: "Preserve known values in local declarations",
        language: "ts",
        invalid: "const handlers: Record<string, Handler> = { start: startHandler }",
        valid: "const handlers = { start: startHandler } satisfies Record<string, Handler>",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "structural-review",
    docsUrl:
      "https://github.com/dmmulroy/anti-slop/tree/c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b#rules",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    let evidence: LocalEvidence;
    // Boundary: core types the SFC descriptor loosely.
    const template =
      ((ctx.sfc ?? ctx.file.sfc)?.descriptor as { template?: { content?: string } } | undefined)
        ?.template?.content ?? "";
    // A binding that is exported, written, or indexed by a runtime or undeclared key relies on
    // its declared type: `satisfies` would reject `table[key]` and `table.extra = …`. Template
    // expressions are outside the script AST, so a binding the template names is not checked.
    function usedAsInferred(id: NodeOf<"Identifier">, initial: Node): boolean {
      if (evidence.memberWritten(id)) return false;
      const name = id.name.replaceAll("$", "\\$");
      if (new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(template)) return false;
      const keys = declaredKeys(initial);
      return evidence.references(id).every((reference) => {
        let value: Node = reference;
        let parent = evidence.parent(value);
        while (parent && expression(parent) === reference) {
          value = parent;
          parent = evidence.parent(value);
        }
        if (
          (parent?.type === "VariableDeclarator" &&
            parent.init === value &&
            parent.id.type !== "Identifier") ||
          (parent?.type === "AssignmentExpression" &&
            parent.right === value &&
            ["ObjectPattern", "ArrayPattern"].includes(parent.left.type)) ||
          (parent?.type === "AssignmentPattern" && parent.right === value)
        )
          return false;
        if (parent?.type === "ExportSpecifier" || parent?.type === "ExportDefaultDeclaration")
          return false;
        if (!isMemberExpression(parent)) return true;
        if (parent.object !== value) return true;
        const key = parent.computed
          ? parent.property.type === "Literal" &&
            ["string", "number"].includes(typeof parent.property.value)
            ? String(parent.property.value)
            : undefined
          : parent.property.name;
        return key !== undefined && !!keys?.has(key);
      });
    }
    return {
      Program(node) {
        evidence = createLocalEvidence(node);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init) return;
        const annotation = node.id.typeAnnotation?.typeAnnotation;
        if (!annotation) return;
        const declaration = evidence.parent(node);
        if (
          declaration?.type !== "VariableDeclaration" ||
          declaration.kind !== "const" ||
          evidence.parent(declaration)?.type === "ExportNamedDeclaration"
        )
          return;
        const initial = expression(node.init, true);
        const keyType =
          annotation.type === "TSTypeReference"
            ? annotation.typeArguments?.params[0]?.type
            : undefined;
        const losesKeys =
          evidence.globalType(annotation, "Record") &&
          (keyType === "TSStringKeyword" ||
            keyType === "TSNumberKeyword" ||
            keyType === "TSSymbolKeyword") &&
          initial.type === "ObjectExpression" &&
          initial.properties.some((property) => property.type === "Property" && !property.computed);
        if (!losesKeys && !(evidence.broadType(annotation) && evidence.known(initial))) return;
        if (!usedAsInferred(node.id, initial)) return;
        report(
          ctx,
          annotation,
          ruleId,
          "This annotation discards known value or property evidence from the initializer.",
          "Move the annotation after the initializer as `satisfies` to keep contextual typing, then run TypeScript to check the narrower type at each use.",
        );
      },
    };
  },
});

function declaredKeys(initial: Node): Set<string> | undefined {
  if (initial.type !== "ObjectExpression") return;
  const keys = new Set<string>();
  for (const property of initial.properties) {
    if (property.type !== "Property" || property.computed) return;
    if (property.key.type === "Identifier") keys.add(property.key.name);
    else if (property.key.type === "Literal") keys.add(String(property.key.value));
    else return;
  }
  return keys;
}
