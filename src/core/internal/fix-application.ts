import { readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import MagicString from "magic-string";
import { isAbsolute, relative } from "pathe";
import type { Diagnostic, FixEdit } from "../primitives.js";
import { writeFileAtomic } from "./atomic-write.js";
import { markSession, type ScanSession } from "./scan-session.js";

// Applies the safe, unsafe, or structural-review fixes a Doctor Run was asked for.

export interface AppliedFixes {
  files: number;
  edits: number;
  skipped: number;
}

export function applyRequestedFixes(session: ScanSession): AppliedFixes | undefined {
  if (!session.options.fix && !session.options.unsafeFix && !session.options.structuralReview)
    return undefined;
  const started = performance.now();
  const applied = applyFixes(session.diagnostics, {
    root: session.root,
    includeUnsafe: session.options.unsafeFix,
    includeStructuralReview: session.options.structuralReview,
  });
  markSession(session, "fix", started);
  return applied;
}

function applyFixes(
  diagnostics: Diagnostic[],
  options: {
    root: string;
    includeUnsafe?: boolean;
    includeStructuralReview?: boolean;
  },
): AppliedFixes {
  const applied: AppliedFixes = { files: 0, edits: 0, skipped: 0 };
  const canonicalRoot = realpathSync(options.root);
  const byFile = new Map<string, Diagnostic[]>();
  for (const diagnostic of diagnostics) {
    if (!diagnostic.fix) continue;
    if (diagnostic.fix.kind === "suggestion") continue;
    if (diagnostic.fix.kind === "unsafe" && !options.includeUnsafe) continue;
    if (diagnostic.fix.kind === "structural-review" && !options.includeStructuralReview) continue;
    let target: string;
    try {
      target = realpathSync(diagnostic.file);
    } catch {
      applied.skipped += diagnostic.fix.edits.length;
      continue;
    }
    if (!isPathInside(canonicalRoot, target)) {
      applied.skipped += diagnostic.fix.edits.length;
      continue;
    }
    const list = byFile.get(target) ?? [];
    list.push(diagnostic);
    byFile.set(target, list);
  }
  for (const [file, items] of byFile) {
    const candidates = uniqueFixEdits(items);
    let text: string;
    let original: Stats;
    try {
      original = statSync(file);
      text = readFileSync(file, "utf8");
    } catch {
      // A rule can report a generated or deleted source location. Keep the
      // finding reportable and account for unappliable edits instead of
      // aborting the run while trying to apply a fix.
      applied.skipped += candidates.length;
      continue;
    }
    const ms = new MagicString(text);
    const planned = planNonOverlappingFixes(candidates, text.length);
    const edits = [
      ...planned
        .filter((edit) => edit.range.start !== edit.range.end)
        .sort((a, b) => b.range.start - a.range.start),
      ...planned
        .filter((edit) => edit.range.start === edit.range.end)
        .sort((a, b) => b.range.start - a.range.start),
    ];
    applied.skipped += candidates.length - edits.length;
    if (!edits.length) continue;
    for (const edit of edits) {
      if (edit.range.start === edit.range.end) ms.appendLeft(edit.range.start, edit.text);
      else ms.overwrite(edit.range.start, edit.range.end, edit.text);
    }
    const written = writeFileAtomic(file, ms.toString(), {
      mode: original.mode & 0o7777,
      shouldReplace: () => isUnchanged(file, original, text),
    });
    if (!written) {
      applied.skipped += edits.length;
      continue;
    }
    applied.files++;
    applied.edits += edits.length;
  }
  return applied;
}

/** Whether `file` is still the file Doctor read as `original` with contents `text`. */
function isUnchanged(file: string, original: Stats, text: string): boolean {
  try {
    const current = statSync(file);
    return (
      current.dev === original.dev &&
      current.ino === original.ino &&
      current.mode === original.mode &&
      current.size === original.size &&
      current.mtimeMs === original.mtimeMs &&
      current.ctimeMs === original.ctimeMs &&
      readFileSync(file, "utf8") === text
    );
  } catch {
    // Deleted or unreadable since Doctor read it: the fix no longer applies to what is there.
    return false;
  }
}

export function isPathInside(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return relativePath !== ".." && !relativePath.startsWith("../") && !isAbsolute(relativePath);
}

function uniqueFixEdits(items: Diagnostic[]): unknown[] {
  const edits = new Map<string, FixEdit>();
  const malformed: unknown[] = [];
  for (const edit of items.flatMap((item) => item.fix?.edits ?? [])) {
    if (!hasFixEditShape(edit)) {
      malformed.push(edit);
      continue;
    }
    edits.set(`${edit.range.start}:${edit.range.end}:${edit.text}`, edit);
  }
  return [...edits.values(), ...malformed];
}

function planNonOverlappingFixes(items: unknown[], sourceLength: number): FixEdit[] {
  const sorted = items
    .filter((edit): edit is FixEdit => isValidEdit(edit, sourceLength))
    .sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);
  const planned: typeof sorted = [];
  let lastEnd = -1;
  for (const edit of sorted) {
    if (edit.range.start < lastEnd) continue;
    planned.push(edit);
    lastEnd = edit.range.end;
  }
  return planned;
}

function hasFixEditShape(edit: unknown): edit is FixEdit {
  if (typeof edit !== "object" || edit === null || !("text" in edit) || !("range" in edit))
    return false;
  const range = edit.range;
  return (
    typeof edit.text === "string" &&
    typeof range === "object" &&
    range !== null &&
    "start" in range &&
    "end" in range &&
    typeof range.start === "number" &&
    typeof range.end === "number" &&
    Number.isInteger(range.start) &&
    Number.isInteger(range.end) &&
    range.start >= 0 &&
    range.end >= range.start
  );
}

function isValidEdit(edit: unknown, sourceLength: number): edit is FixEdit {
  if (!hasFixEditShape(edit)) return false;
  return edit.range.end <= sourceLength;
}
