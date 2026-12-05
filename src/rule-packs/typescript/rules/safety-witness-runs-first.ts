import {
  TYPE_AND_PARENS,
  isFunctionNode,
  parentOf,
  unwrapExpression,
  walk,
} from "../../../core/ast.js";
import type { Node, NodeOf } from "../../../core/ast.js";
import { createRule } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import { safetyNoteOf } from "./safety-comment.js";

const ruleId = "typescript/evidence/safety-witness-runs-first";

// A note that points down or back to a later step is not claiming the check ran first.
const laterWord = /\b(?:after|afterwards|below|later|next|following)\b/i;
const witnessName = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[A-Za-z_$][\w$]*(?=\()/g;

type Assertion = NodeOf<"TSAsExpression" | "TSTypeAssertion">;

function witnessNames(text: string): Set<string> {
  return new Set(text.match(witnessName));
}

function compact(source: string, node: Node): string {
  return source.slice(node.start, node.end).replace(/\s+/g, "");
}

function isReference(node: Node): boolean {
  if (node.type === "Identifier" || node.type === "ThisExpression") return true;
  return (
    node.type === "MemberExpression" &&
    !node.optional &&
    (node.computed ? node.property.type === "Literal" : true) &&
    isReference(unwrapExpression(node.object, TYPE_AND_PARENS))
  );
}

function enclosingScope(node: Node): Node {
  let current = node;
  for (let parent = parentOf(current); parent; parent = parentOf(parent)) {
    current = parent;
    if (isFunctionNode(parent)) break;
  }
  return current;
}

function inLoop(node: Node, scope: Node): boolean {
  for (let current = parentOf(node); current && current !== scope; current = parentOf(current)) {
    switch (current.type) {
      case "DoWhileStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "ForStatement":
      case "WhileStatement":
        return true;
      default:
    }
  }
  return false;
}

/** The calls in the assertion's own function that pass the asserted value to a named check. */
function checksOf(
  source: string,
  scope: Node,
  names: Set<string>,
  operand: string,
): NodeOf<"CallExpression">[] {
  const found: NodeOf<"CallExpression">[] = [];
  walk(scope, (node) => {
    if (node !== scope && isFunctionNode(node)) return false;
    if (node.type !== "CallExpression" || !names.has(compact(source, node.callee))) return;
    const passes = node.arguments.some(
      (argument) => compact(source, unwrapExpression(argument, TYPE_AND_PARENS)) === operand,
    );
    if (passes) found.push(node);
  });
  return found;
}

export const safetyWitnessRunsFirst = createRule({
  meta: {
    id: ruleId,
    title: "Run the check a SAFETY note cites before the assertion",
    description:
      "Report an assertion whose SAFETY note names a call on the asserted value, when every such call in the same function comes after the assertion.",
    why: "A SAFETY note that cites a check makes a claim a reviewer can verify. A check that sits after the assertion, as in `const n = input.n as number` above `Number.isInteger(input.n)`, did not run when the assertion executed, so the note describes code that does not protect it.",
    recommendedReplacement:
      "Move the check before the assertion and narrow with it, or rewrite the note to name the check that does run first.",
    examples: [
      {
        title: "Check, then assert",
        language: "ts",
        invalid:
          "// SAFETY: Number.isInteger above guarantees a finite integer.\nconst count = input.count as number\nif (!Number.isInteger(input.count)) throw new Error('count')",
        valid:
          "if (!Number.isInteger(input.count)) throw new Error('count')\n// SAFETY: Number.isInteger above guarantees a finite integer.\nconst count = input.count as number",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    docsUrl: "https://vite-doctor.onmax.me/typescript#write-a-safety-reason-for-each-assertion",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    const visit = (node: Assertion) => {
      const note = safetyNoteOf(ctx, node);
      if (!note || laterWord.test(note.text)) return;
      const names = witnessNames(note.text);
      if (!names.size) return;
      const value = unwrapExpression(node.expression, TYPE_AND_PARENS);
      if (!isReference(value)) return;
      const scope = enclosingScope(node);
      const checks = checksOf(ctx.file.text, scope, names, compact(ctx.file.text, value));
      if (!checks.length || inLoop(node, scope)) return;
      if (checks.some((check) => check.start < node.end)) return;
      const [first] = checks;
      const callee = compact(ctx.file.text, first.callee);
      ctx.report(
        diagnostics.TS0020({
          why: `The SAFETY note cites \`${callee}\`, but \`${callee}\` is called on this value only after the assertion, so it has not run when the assertion executes.`,
          fix: "Call the check before the assertion, or rewrite the note to name a check that runs first.",
        }),
        {
          range: ctx.range(node.start, node.end),
          related: checks.map((check) => ({
            file: ctx.file.path,
            range: ctx.range(check.start, check.end),
            message: `\`${compact(ctx.file.text, check.callee)}\` runs here, after the assertion`,
          })),
        },
      );
    };
    return { TSAsExpression: visit, TSTypeAssertion: visit };
  },
});
