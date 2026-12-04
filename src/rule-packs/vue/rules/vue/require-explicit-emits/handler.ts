import type { Program } from "oxc-parser";
import type { TemplateDirectiveNode, TemplateExpressionNode } from "../../../../../core/index.js";
import { isNode, unwrapExpression, type Node } from "../../../../../core/ast.js";
import { parseScriptSync } from "../../../../../core/internal/script.js";
import { stringValue, VALUE_WRAPPERS } from "./names.js";

export interface EmitCall {
  name: string;
  /** The event-name argument's range in the SFC source. */
  start: number;
  end: number;
}

interface Handler {
  /** False when the handler could reach the event object in a way Doctor cannot follow. */
  readable: boolean;
  emits: EmitCall[];
}

/**
 * Reads a `v-on` handler. Doctor can follow it when it never hands the event object to code it
 * cannot read: no method handler, no function with parameters, and `$event` only for property reads.
 */
export function readHandler(directive: TemplateDirectiveNode): Handler {
  const expression = directive.exp;
  if (!expression) return { readable: true, emits: [] };
  const content = expression.content;
  if (!content.trim()) return { readable: true, emits: [] };
  const asExpression = parseProgram(`(${content})`);
  let body: Node | undefined;
  let shift = 1;
  if (asExpression) {
    const first = asExpression.body.at(0);
    const value = unwrapExpression(
      first?.type === "ExpressionStatement" ? first.expression : undefined,
      VALUE_WRAPPERS,
    );
    if (value?.type === "Identifier" || value?.type === "MemberExpression")
      return { readable: false, emits: [] };
    if (value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression") {
      if (value.type !== "ArrowFunctionExpression" || value.params.length > 0)
        return { readable: false, emits: [] };
      body = value.body;
    } else body = value;
  } else {
    const program = parseProgram(content);
    if (!program) return { readable: false, emits: [] };
    body = program;
    shift = 0;
  }
  const toSource = sourceOffsets(expression);
  const emits: EmitCall[] = [];
  let readable = true;
  if (!body) return { readable, emits };
  walkWithAncestors(body, [], (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") {
      readable = false;
      return;
    }
    if (node.type === "Identifier" && node.name === "$event" && isReference(node, parent)) {
      if (!isPropertyRead(node, ancestors)) readable = false;
      return;
    }
    if (node.type !== "CallExpression") return;
    if (node.callee.type !== "Identifier" || node.callee.name !== "$emit") return;
    const argument = node.arguments.at(0);
    const name = stringValue(argument);
    if (!argument || name === undefined || !toSource) return;
    emits.push({
      name,
      start: toSource(argument.start - shift),
      end: toSource(argument.end - shift),
    });
  });
  return { readable, emits };
}

function isReference(node: Node, parent: Node | undefined): boolean {
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
    return false;
  return true;
}

/** `$event.target` is a read; `$event.stopPropagation()`, `$event.cancelBubble = true` or a bare `$event` are not. */
function isPropertyRead(node: Node, ancestors: Node[]): boolean {
  const member = ancestors.at(-1);
  if (member?.type !== "MemberExpression" || member.object !== node || member.computed)
    return false;
  // A negative index means no ancestor; `.at` would count from the end instead.
  const ancestor = (index: number) => (index < 0 ? undefined : ancestors.at(index));
  let child: Node = member;
  let index = ancestors.length - 2;
  for (let wrapper = ancestor(index); wrapper?.type === "ParenthesizedExpression";) {
    child = wrapper;
    wrapper = ancestor(--index);
  }
  const user = ancestor(index);
  if (user?.type === "CallExpression" && user.callee === child) return false;
  if (user?.type === "AssignmentExpression" && user.left === child) return false;
  if (user?.type === "UpdateExpression" || user?.type === "UnaryExpression") return false;
  return true;
}

/** Maps an offset in the decoded expression back to the raw SFC text, or `undefined` if Doctor cannot. */
function sourceOffsets(
  expression: TemplateExpressionNode,
): ((index: number) => number) | undefined {
  const { content, loc } = expression;
  const raw = loc.source;
  const base = loc.start.offset;
  if (raw === content) return (index) => base + index;
  const map: number[] = [];
  let decoded = "";
  for (let index = 0; index < raw.length;) {
    const entity =
      raw[index] === "&"
        ? /^&(#\d+|#[xX][\da-fA-F]+|[A-Za-z]+);/.exec(raw.slice(index, index + 12))
        : null;
    const text = entity ? decodeEntity(entity[1]) : raw[index];
    if (text === undefined) return undefined;
    for (let unit = 0; unit < text.length; unit++) map.push(index);
    decoded += text;
    index += entity ? entity[0].length : 1;
  }
  map.push(raw.length);
  if (decoded !== content) return undefined;
  return (index) => base + map[index];
}

const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  apos: "'",
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: "\u00a0",
};

function decodeEntity(entity: string): string | undefined {
  if (entity.startsWith("#")) {
    const code =
      entity[1] === "x" || entity[1] === "X"
        ? parseInt(entity.slice(2), 16)
        : Number(entity.slice(1));
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : undefined;
  }
  return NAMED_ENTITIES[entity];
}

function parseProgram(code: string): Program | null {
  try {
    const result = parseScriptSync("template-expression.ts", code, {
      lang: "ts",
      sourceType: "module",
    });
    if (result.errors.some((error) => error.severity === "Error")) return null;
    return result.program;
  } catch {
    // A handler the parser rejects is one Doctor cannot read.
    return null;
  }
}

/**
 * Visits every node below `node`, following every own property, with the stack of its ancestors.
 * Kept apart from core `walk`, which follows visitor keys and passes only the parent.
 */
function walkWithAncestors(
  node: Node,
  ancestors: Node[],
  visit: (node: Node, ancestors: Node[]) => void,
): void {
  visit(node, ancestors);
  ancestors.push(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key.startsWith("_")) continue;
    const children: unknown[] = Array.isArray(value) ? value : [value];
    for (const child of children) if (isNode(child)) walkWithAncestors(child, ancestors, visit);
  }
  ancestors.pop();
}
