import type { SFCDescriptor, SFCScriptBlock } from "@vue/compiler-sfc";
import {
  PARENS,
  TYPE_AND_PARENS,
  isFunctionNode,
  parentOf,
  propertyKeyOrIndex,
  unwrapExpression,
  walk,
} from "../../../core/ast.js";
import type { Node, NodeOf } from "../../../core/ast.js";
import { createRule } from "../../../core/index.js";
import type { RuleContext } from "../../../core/primitives.js";
import {
  analyzeVueScriptBlocks,
  fileScriptScope,
  type ScopeVariable,
} from "../../../core/internal/script-scope.js";
import { diagnostics } from "../diagnostics.js";
import { safetyNoteOf } from "./safety-comment.js";

const ruleId = "typescript/evidence/safety-witness-runs-first";

const laterWord = /\b(?:after|afterwards|below|later|next|following)\b/i;
const witnessName = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[A-Za-z_$][\w$]*(?=\()/g;
const explicitlyAbove = /^(?:\([^()]*\))?`?\s+above\b/i;

type Assertion = NodeOf<"TSAsExpression" | "TSTypeAssertion">;

function witnessNames(text: string): Set<string> {
  const mentions = [...text.matchAll(witnessName)];
  if (
    laterWord.test(text) &&
    mentions.some((mention) => !explicitlyAbove.test(text.slice(mention.index + mention[0].length)))
  )
    return new Set();
  return new Set(mentions.map(([name]) => name));
}

function calleeName(expression: Node): string | undefined {
  const node = unwrapExpression(expression, PARENS);
  if (node.type === "Identifier") return node.name;
  if (node.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier")
    return;
  const base = calleeName(node.object);
  return base === undefined ? undefined : `${base}.${node.property.name}`;
}

function bindingIndex(ctx: RuleContext): Map<number, ScopeVariable> {
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  const scope =
    descriptor?.script && descriptor.scriptSetup
      ? analyzeVueScriptBlocks(descriptor, ctx.file.text)
      : fileScriptScope(ctx);
  const bindings = new Map<number, ScopeVariable>();
  for (const reference of scope?.references.values() ?? []) {
    if (reference.resolved && reference.isValueReference && reference.isRead())
      bindings.set(reference.identifier.range[0], reference.resolved);
  }
  return bindings;
}

function referencePath(
  expression: Node,
  bindings: Map<number, ScopeVariable>,
): { binding: ScopeVariable; keys: string[] } | undefined {
  const keys: string[] = [];
  let node = unwrapExpression(expression, TYPE_AND_PARENS);
  while (node.type === "MemberExpression" && !node.optional) {
    const key = propertyKeyOrIndex(node.property, node.computed, TYPE_AND_PARENS);
    if (key === undefined) return;
    keys.push(key);
    node = unwrapExpression(node.object, TYPE_AND_PARENS);
  }
  const binding = node.type === "Identifier" ? bindings.get(node.start) : undefined;
  if (binding) return { binding, keys };
}

function enclosingScope(node: Node): Node {
  let current = node;
  for (let parent = parentOf(current); parent; parent = parentOf(parent)) {
    current = parent;
    if (isFunctionNode(parent)) break;
  }
  return current;
}

function insideScriptBlock(node: Node, { loc }: SFCScriptBlock): boolean {
  return loc.start.offset <= node.start && node.end <= loc.end.offset;
}

function statementOrder(node: Node, scope: Node): Map<Node, number> | undefined {
  const lists = new Map<Node, number>();
  for (let child = node; child !== scope;) {
    const parent = parentOf(child);
    if (!parent) break;
    switch (parent.type) {
      case "DoWhileStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "ForStatement":
      case "WhileStatement":
      case "ClassBody":
        return;
      case "BlockStatement":
      case "Program":
        lists.set(parent, child.end);
        break;
    }
    child = parent;
  }
  return lists;
}

function inLaterStatement(check: Node, scope: Node, lists: Map<Node, number>): boolean {
  for (let child = check; child !== scope;) {
    const parent = parentOf(child);
    if (!parent) break;
    const precedingEnd = lists.get(parent);
    if (precedingEnd !== undefined) return child.start >= precedingEnd;
    child = parent;
  }
  return false;
}

export const safetyWitnessRunsFirst = createRule({
  meta: {
    id: ruleId,
    title: "Run the check a SAFETY note cites before the assertion",
    description:
      "Report an assertion whose SAFETY note names a call on the same binding and property path, when every matching call in the same function is in a later sequential statement.",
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
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const scriptBlocks =
      descriptor?.script && descriptor.scriptSetup
        ? [descriptor.script, descriptor.scriptSetup]
        : undefined;
    let bindings: Map<number, ScopeVariable> | undefined;
    const visit = (node: Assertion) => {
      const note = safetyNoteOf(ctx, node);
      if (!note) return;
      const names = witnessNames(note.text);
      if (!names.size) return;
      const scope = enclosingScope(node);
      const blocks = scope.type === "Program" ? scriptBlocks : undefined;
      const block = blocks?.find((candidate) => insideScriptBlock(node, candidate));
      if (blocks && !block) return;
      const earlierModule = blocks && block === descriptor?.scriptSetup ? blocks[0] : undefined;
      const lists = statementOrder(node, scope);
      if (!lists?.size) return;
      const index = (bindings ??= bindingIndex(ctx));
      const value = referencePath(node.expression, index);
      if (!value) return;
      const checks: { call: NodeOf<"CallExpression">; name: string }[] = [];
      walk(scope, (call) => {
        if (call !== scope) {
          if (isFunctionNode(call)) return false;
          if (
            block &&
            !insideScriptBlock(call, block) &&
            !(earlierModule && insideScriptBlock(call, earlierModule))
          )
            return false;
        }
        if (call.type !== "CallExpression") return;
        const name = calleeName(call.callee);
        if (!name || !names.has(name)) return;
        if (
          call.arguments.some((argument) => {
            const path = referencePath(argument, index);
            return (
              path?.binding === value.binding &&
              path.keys.length === value.keys.length &&
              path.keys.every((key, position) => key === value.keys[position])
            );
          })
        )
          checks.push({ call, name });
      });
      if (
        !checks.length ||
        !checks.every(
          ({ call }) =>
            (!block || insideScriptBlock(call, block)) && inLaterStatement(call, scope, lists),
        )
      )
        return;
      const [{ name: callee }] = checks;
      ctx.report(
        diagnostics.TS0020({
          why: `The SAFETY note cites \`${callee}\`, but \`${callee}\` is called on this value only after the assertion, so it has not run when the assertion executes.`,
          fix: "Call the check before the assertion, or rewrite the note to name a check that runs first.",
        }),
        {
          range: ctx.range(node.start, node.end),
          related: checks.map(({ call, name }) => ({
            file: ctx.file.path,
            range: ctx.range(call.start, call.end),
            message: `\`${name}\` appears in this later statement`,
          })),
        },
      );
    };
    return { TSAsExpression: visit, TSTypeAssertion: visit };
  },
});
