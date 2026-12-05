import type { RuleContext } from "../../../core/index.js";
import { createTypeAliasResolver } from "./type-aliases.js";
import { scriptComments, type ScriptComment } from "./shared.js";
import {
  importedName,
  isNode,
  isNodeOf,
  parentOf,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const commentOwners = new Set([
  "ExpressionStatement",
  "IfStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "ThrowStatement",
  "VariableDeclaration",
]);

const typeResolvers = new WeakMap<object, ReturnType<typeof createTypeAliasResolver>>();

const vueModules = new Set(["vue", "@vue/runtime-core"]);

// A comment above a line that continues a ternary, a logical chain, or an `else`, or
// that opens with a `;` guarding an ASI hazard, still sits directly before the code it explains.
const branchToken = /^\s*(?:;|\?\?|\?|:|&&|\|\||else\b)?\s*$/;
const plainGap = /^\s*;?\s*$/;

function isLoopBody(parent: Node | undefined, node: Node): boolean {
  switch (parent?.type) {
    case "DoWhileStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "ForStatement":
    case "WhileStatement":
      return parent.body === node;
    default:
      return false;
  }
}

export function hasSafetyComment(ctx: RuleContext, node: Node): boolean {
  return safetyNoteOf(ctx, node) !== undefined;
}

/** The SAFETY note `hasSafetyComment` accepts for an assertion, if any. */
export function safetyNoteOf(ctx: RuleContext, node: Node): SafetyNote | undefined {
  const source = ctx.file.text;
  const comments = scriptComments(ctx);
  const start =
    hasSafetyCommentBeforeOwner(source, comments, node) ??
    hasSafetyCommentAboveLine(source, comments, node);
  return start && safetyNotes(ctx).get(start);
}

function hasSafetyCommentBeforeOwner(
  source: string,
  comments: ScriptComment[],
  node: Node,
): ScriptComment | undefined {
  let current: Node | undefined = node;
  while (current && current.type !== "Program") {
    const parent: Node | undefined = parentOf(current);
    const gap = continuesBranch(current, parent) ? branchToken : plainGap;
    const note = hasSafetyCommentBefore(source, comments, current.start, gap);
    if (note) return note;
    if (isLoopBody(parent, current)) return undefined;
    if (parent?.type === "IfStatement" && parent.alternate === current) return undefined;
    if (commentOwners.has(current.type)) {
      const exported = parent?.type === "ExportNamedDeclaration" && parent.declaration === current;
      const loopInitializer =
        current.type === "VariableDeclaration" &&
        ((parent?.type === "ForStatement" && parent.init === current) ||
          ((parent?.type === "ForOfStatement" || parent?.type === "ForInStatement") &&
            parent.left === current));
      const ifBody = parent?.type === "IfStatement" && parent.consequent === current;
      if (!exported && !loopInitializer && !ifBody) return undefined;
    }
    current = parent;
  }
  return undefined;
}

// A comment on its own line covers the next line, unless an unrelated statement starts
// on that line before the assertion or the assertion sits in a loop body or `else` branch.
function hasSafetyCommentAboveLine(
  source: string,
  comments: ScriptComment[],
  node: Node,
): ScriptComment | undefined {
  const lineStart = source.lastIndexOf("\n", node.start - 1) + 1;
  // The pattern matches the empty string, so `exec` never returns null.
  const lineCode =
    lineStart + /^[ \t]*(?:;[ \t]*)?/.exec(source.slice(lineStart, node.start))![0].length;
  const note = hasSafetyCommentBefore(source, comments, lineCode, plainGap, true);
  if (!note) return undefined;
  let current = node;
  while (current.start > lineCode) {
    const parent = parentOf(current);
    if (!parent) return undefined;
    if (isLoopBody(parent, current)) return undefined;
    if (parent.type === "IfStatement" && parent.alternate === current) return undefined;
    const children: unknown[] = [Reflect.get(parent, "body"), Reflect.get(parent, "consequent")];
    for (const statements of children) {
      if (!Array.isArray(statements)) continue;
      for (const statement of statements) {
        if (statement === current) break;
        if (isNode(statement) && statement.start >= lineCode) return undefined;
      }
    }
    current = parent;
  }
  return note;
}

function continuesBranch(node: Node, parent: Node | undefined): boolean {
  return (
    (parent?.type === "ConditionalExpression" &&
      (parent.consequent === node || parent.alternate === node)) ||
    (parent?.type === "LogicalExpression" && parent.right === node) ||
    (parent?.type === "IfStatement" && parent.alternate === node)
  );
}

function hasSafetyCommentBefore(
  source: string,
  comments: ScriptComment[],
  start: number,
  firstGap: RegExp,
  standalone = false,
): ScriptComment | undefined {
  let before = start;
  let low = 0;
  let high = comments.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (comments[middle].end <= before) low = middle + 1;
    else high = middle;
  }
  let value = "";
  let gapPattern = firstGap;
  for (let index = low - 1; index >= 0; index--) {
    const comment = comments[index];
    const gap = source.slice(comment.end, before);
    if (!gapPattern.test(gap)) return undefined;
    // The branch token can occupy its own line, but neither side may contain a blank line.
    const gaps = gapPattern === branchToken ? gap.split(/;|\?\?|\?|:|&&|\|\||else\b/) : [gap];
    if (gaps.some(hasBlankLine)) return undefined;
    if (standalone) {
      const lineStart = source.lastIndexOf("\n", comment.start - 1) + 1;
      if (!/^\s*$/.test(source.slice(lineStart, comment.start))) return undefined;
    }
    value = `${commentText(comment)}\n${value}`;
    if (safetyNote.test(value)) return comment;
    before = comment.start;
    gapPattern = /^\s*$/;
  }
  return undefined;
}

const safetyNote = /(?:^|[^\p{L}\p{N}_])(SAFETY)\s*:(?=\s*\S)/du;
const safetyMarkers = new RegExp(safetyNote, "dgu");

function commentText(comment: ScriptComment): string {
  return comment.value.replace(/^[ \t]*\*[ \t]?/gm, "");
}

function hasBlankLine(gap: string): boolean {
  return (gap.match(/\r\n|\r|\n/g)?.length ?? 0) > 1;
}

/** The use of one SAFETY reason in a file from which TS0008 stops accepting it as a reason. */
export const pastedReasonUses = 2;

export interface SafetyNote {
  /** The comment that holds `SAFETY:` and the comments that continue it. */
  comments: ScriptComment[];
  /** The text after `SAFETY:`, with whitespace and trailing dots collapsed. */
  text: string;
  /** `text` lowercased, to compare reasons. */
  reason: string;
  /** How many notes with the same reason come before this one in the file. */
  earlierUses: number;
}

const notesByComments = new WeakMap<ScriptComment[], Map<ScriptComment, SafetyNote>>();

/**
 * The notes `hasSafetyComment` could read, keyed by the comment that starts each: in every run
 * of comments with no code or blank line between them, the last comment that starts a SAFETY
 * note and the comments after it.
 */
export function safetyNotes(ctx: RuleContext): Map<ScriptComment, SafetyNote> {
  const comments = scriptComments(ctx);
  let notes = notesByComments.get(comments);
  if (!notes) {
    notes = collectSafetyNotes(ctx.file.text, comments);
    notesByComments.set(comments, notes);
  }
  return notes;
}

function collectSafetyNotes(
  source: string,
  comments: ScriptComment[],
): Map<ScriptComment, SafetyNote> {
  const notes = new Map<ScriptComment, SafetyNote>();
  const uses = new Map<string, number>();
  let runStart = 0;
  for (let index = 1; index <= comments.length; index++) {
    const gap =
      index < comments.length && source.slice(comments[index - 1].end, comments[index].start);
    if (gap !== false && /^\s*$/.test(gap) && !hasBlankLine(gap)) continue;
    const texts = comments.slice(runStart, index).map(commentText);
    const joined = texts.join("\n");
    let markerEnd = -1;
    let marker = -1;
    for (const match of joined.matchAll(safetyMarkers)) {
      // The `d` flag sets `indices`, and group 1 is not optional.
      marker = match.indices![1]![0];
      markerEnd = match.index + match[0].length;
    }
    if (marker >= 0) {
      let first = runStart;
      let offset = marker;
      while (offset >= texts[first - runStart].length) {
        offset -= texts[first - runStart].length + 1;
        first++;
      }
      const text = joined
        .slice(markerEnd)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.\s]+$/, "");
      const reason = text.toLowerCase();
      const earlierUses = uses.get(reason) ?? 0;
      uses.set(reason, earlierUses + 1);
      notes.set(comments[first], {
        comments: comments.slice(first, index),
        text,
        reason,
        earlierUses,
      });
    }
    runStart = index;
  }
  return notes;
}

/** Every comment that `hasSafetyComment` could read as the SAFETY note of an assertion. */
export function safetyNoteComments(source: string, comments: ScriptComment[]): Set<ScriptComment> {
  return new Set(
    [...collectSafetyNotes(source, comments).values()].flatMap((note) => note.comments),
  );
}

export function isVuePropTypeAssertion(
  ctx: RuleContext,
  node: NodeOf<"TSAsExpression" | "TSTypeAssertion">,
): boolean {
  const annotation = node.typeAnnotation;
  if (annotation.type !== "TSTypeReference") return false;
  const name = annotation.typeName;
  const program = ctx.file.scriptAst;
  if (!isNodeOf(program, "Program")) return false;
  let resolver = typeResolvers.get(program);
  if (!resolver) {
    resolver = createTypeAliasResolver(program);
    typeResolvers.set(program, resolver);
  }
  const namespace = name.type === "TSQualifiedName";
  const referenced = namespace ? name.left : name;
  if (referenced.type !== "Identifier") return false;
  const binding = resolver.rootBinding(annotation, referenced.name, namespace);
  if (!binding) return !namespace && referenced.name === "PropType" && nuxtAutoImportsPropType(ctx);
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || !vueModules.has(statement.source.value)) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier !== binding) continue;
      if (
        name.type === "Identifier" &&
        specifier.type === "ImportSpecifier" &&
        importedName(specifier) === "PropType" &&
        specifier.local.name === name.name
      ) {
        return true;
      }
      if (
        name.type === "TSQualifiedName" &&
        name.left.type === "Identifier" &&
        name.right.name === "PropType" &&
        specifier.type === "ImportNamespaceSpecifier" &&
        specifier.local.name === name.left.name
      ) {
        return true;
      }
    }
  }
  return false;
}

// Nuxt auto-imports Vue's types, PropType among them, so SFCs use it without an import.
function nuxtAutoImportsPropType(ctx: RuleContext): boolean {
  const nuxt = ctx.project.nuxt;
  if (!nuxt?.autoImportEnabled) return false;
  const entry = nuxt.autoImports.get("PropType");
  return entry
    ? entry.name === "PropType" && vueModules.has(entry.from)
    : !nuxt.autoImportsAuthoritative;
}
