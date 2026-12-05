import { readFileSync } from "node:fs";
import { relative } from "pathe";
import type { DoctorConfig, DoctorRunOptions } from "../config.js";
import type { Diagnostic } from "../primitives.js";
import {
  baselineOwner,
  baselinePaths,
  readBaseline,
  refuseBaselineGrowth,
  writeBaseline,
  type Baseline,
  type StaleBaseline,
} from "./baseline.js";
import { lineColumnAt } from "./line-index.js";
import { loadVueCompilerSfc } from "./lazy-parsers.js";
import { walkAstFacts } from "./facts.js";
import { parseScriptResult } from "./script.js";
import { parseVueScriptsResult } from "./sfc.js";
import { matchInlineSuppression } from "./suppression-syntax.js";
import {
  SFC_TEMPLATE_PARSE_OPTIONS,
  TemplateNodeType,
  templateAstFromDescriptor,
  walkTemplate,
} from "./template.js";
import { isRecord, sha256 } from "./utils.js";
import { FINGERPRINT_SCHEME } from "../diagnostic-constants.js";

export interface DiagnosticPolicyInput {
  root: string;
  config: DoctorConfig;
  options: DoctorRunOptions;
  diagnostics: Diagnostic[];
  /** Workspace package roots relative to `root`; each package keeps its own baseline file. */
  packageRoots?: readonly string[];
  /** Whether the run covered every package, so an update may also empty a package's file. */
  completeRun?: boolean;
  fingerprintAt?: (diagnostic: Diagnostic, projectRoot: string) => string | undefined;
  deferBaselineWrite?: boolean;
}

export interface DiagnosticPolicyResult {
  diagnostics: Diagnostic[];
  suppressedDiagnostics: Diagnostic[];
  /** Baseline files `newOnly` filters through that were written with another fingerprint scheme. */
  staleBaselines: StaleBaseline[];
  /** Baseline files `newOnly` filters through that were written with the current fingerprint scheme. */
  currentBaselines: Baseline[];
  /** The baseline files as they were before this run: those `options.baseline` names that exist. */
  recorded: Baseline[];
  isRecorded: (diagnostic: Diagnostic) => boolean;
}

export interface InlineSuppression {
  /** Zero-based line of the directive. */
  line: number;
  nextLine: boolean;
  rules: InlineSuppressionRule[];
  reason: string;
  /** Source offsets of the directive, from `doctor-disable` through its reason. */
  start: number;
  end: number;
  /** Source offsets of the comma-separated Rule list. */
  list: { start: number; end: number };
  /** Source offsets of the written reason, when there is one. */
  reasonRange?: { start: number; end: number };
  /** A comment or line edit when the directive has no surrounding prose. */
  removal?: { range: SourceComment; text: string };
  shadowing?: boolean;
}

interface InlineSuppressionRule {
  id: string;
  start: number;
  end: number;
}

interface InlineSuppressions {
  all: InlineSuppression[];
  lineCount: number;
  nearby: Map<number, InlineSuppression>;
  byTargetLine: Map<number, InlineSuppression[]>;
}

/** Reads and indexes inline `doctor-disable` directives once per file. */
export class InlineSuppressionIndex {
  private files = new Map<string, InlineSuppressions>();

  constructor(private readText: (file: string) => string | null | undefined = () => undefined) {}

  directives(file: string): InlineSuppression[] {
    return this.load(file).all;
  }

  /** Every directive that names the Diagnostic's Rule (or `*`) and covers its line, first match first. */
  matching(diagnostic: Diagnostic): InlineSuppression[] {
    if (!diagnostic.range) return [];
    const directives = this.load(diagnostic.file);
    if (!directives.all.length) return [];
    const line = diagnostic.range.line;
    const applies = (inline: InlineSuppression) =>
      inline.rules.some((rule) => rule.id === diagnostic.ruleId || rule.id === "*");
    const matches: InlineSuppression[] = [];
    const start = Math.max(0, line - 3);
    const end = Math.min(directives.lineCount, line + 1);
    for (let index = start; index < end; index++) {
      const inline = directives.nearby.get(index);
      if (inline && applies(inline)) matches.push(inline);
    }
    for (const inline of directives.byTargetLine.get(line - 1) ?? [])
      if (applies(inline)) matches.push(inline);
    return matches;
  }

  private load(file: string): InlineSuppressions {
    let directives = this.files.get(file);
    if (directives) return directives;
    let text = this.readText(file);
    if (typeof text !== "string") {
      try {
        text = readFileSync(file, "utf8");
      } catch {
        text = "";
      }
    }
    directives = collectInlineSuppressions(file, text);
    this.files.set(file, directives);
    return directives;
  }
}

export function applyDiagnosticPolicy(
  input: DiagnosticPolicyInput,
  selectOverlappingDiagnostics?: (diagnostics: Diagnostic[]) => Diagnostic[],
): DiagnosticPolicyResult {
  const suppressed: Diagnostic[] = [];
  const inline = new InlineSuppressionIndex();
  const { root, options } = input;
  const files = options.baseline
    ? baselinePaths(root, options.baseline, input.packageRoots)
    : new Map<string, string>();
  const read = new Map(
    [...files].map(([owner, file]): [string, Baseline | undefined] => [
      owner,
      readBaseline(root, file, { allowLegacy: options.updateBaseline, name: options.baseline }),
    ]),
  );
  const recorded = [...read.values()].filter((baseline) => baseline !== undefined);
  const fingerprints = new Map<string, Set<string>>();
  for (const baseline of recorded) {
    const known = fingerprints.get(baseline.projectRoot) ?? new Set<string>();
    for (const fingerprint of baseline.fingerprints) known.add(fingerprint);
    fingerprints.set(baseline.projectRoot, known);
  }
  const fingerprintAt = input.fingerprintAt ?? ((diagnostic: Diagnostic) => diagnostic.fingerprint);
  const isRecorded = (diagnostic: Diagnostic) => {
    for (const [projectRoot, known] of fingerprints)
      if (known.has(fingerprintAt(diagnostic, projectRoot) ?? "")) return true;
    return false;
  };
  const eligible = input.diagnostics.filter((diagnostic) => {
    const suppression = findSuppression(input.root, input.config, diagnostic, inline);
    if (!suppression) return true;
    suppressed.push({ ...diagnostic, suppressed: true, suppressionReason: suppression });
    return false;
  });
  const selected = selectOverlappingDiagnostics?.(eligible) ?? eligible;

  if (options.updateBaseline && options.baseline && !input.deferBaselineWrite) {
    const byOwner = new Map<string, Diagnostic[]>();
    for (const diagnostic of [...selected, ...suppressed]) {
      const owner = baselineOwner(root, options.baseline, [...files.keys()], diagnostic.file);
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), diagnostic]);
    }
    // A partial run knows nothing about a package it did not report, so it leaves that file alone.
    // A complete one empties a file whose findings are all gone, and a lone file exists even empty.
    const writes = [...files].filter(
      ([owner]) =>
        byOwner.has(owner) ||
        (input.completeRun !== false && (read.get(owner) || files.size === 1)),
    );
    const known = recorded.length
      ? new Set(
          [...byOwner.values()]
            .flat()
            .filter(isRecorded)
            .map(({ fingerprint }) => fingerprint ?? ""),
        )
      : undefined;
    for (const [owner, file] of writes)
      refuseBaselineGrowth(root, file, known, byOwner.get(owner) ?? [], options.allowRaise);
    for (const [owner, file] of writes) writeBaseline(root, file, byOwner.get(owner) ?? []);
  }

  const nextDiagnostics = input.options.newOnly
    ? selected.filter((diagnostic) => {
        if (!isRecorded(diagnostic)) return true;
        suppressed.push({ ...diagnostic, suppressed: true, suppressionReason: "baseline" });
        return false;
      })
    : selected;

  const filtering = options.newOnly && !options.updateBaseline ? recorded : [];
  return {
    diagnostics: nextDiagnostics,
    suppressedDiagnostics: suppressed,
    recorded,
    isRecorded,
    staleBaselines: filtering
      .filter(
        (baseline) =>
          baseline.fingerprints.size > 0 && baseline.fingerprintScheme !== FINGERPRINT_SCHEME,
      )
      .map(({ file, fingerprintScheme, doctorVersion }) => ({
        file,
        fingerprintScheme,
        doctorVersion,
      })),
    currentBaselines: filtering.filter(
      (baseline) => baseline.fingerprintScheme === FINGERPRINT_SCHEME,
    ),
  };
}

export function diagnosticOccurrenceKey(diagnostic: Diagnostic): string {
  return [
    diagnostic.ruleId,
    diagnostic.code,
    diagnostic.file,
    diagnostic.range?.start ??
      (diagnostic.code === "DOC0040" ? (diagnostic.fingerprint ?? "") : ""),
    diagnostic.message,
    ...(diagnostic.instanceKey !== undefined ? [diagnostic.instanceKey] : []),
    ...(diagnostic.code === "DOC0001" ? [diagnostic.fingerprint ?? ""] : []),
  ].join("\0");
}

// Duplicates are keyed by start offset because overlapping passes can report one finding with
// different end offsets, such as a call and its callee. The first occurrence keeps the anchor
// fingerprint so existing baselines and suppressions still match. This runs before scope and
// severity filters so occurrence indexes never depend on which Diagnostics a run reports.
export function settleDiagnosticIdentity(
  diagnostics: Diagnostic[],
  occurrences?: Map<string, { fingerprint: string; occurrence: number }>,
): Diagnostic[] {
  const seen = new Set<string>();
  const unique = diagnostics.filter((diagnostic) => {
    const key = diagnosticOccurrenceKey(diagnostic);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const groups = new Map<string, number[]>();
  for (const [index, diagnostic] of unique.entries()) {
    if (!diagnostic.fingerprint) continue;
    const group = groups.get(diagnostic.fingerprint);
    if (group) group.push(index);
    else groups.set(diagnostic.fingerprint, [index]);
  }
  for (const [fingerprint, group] of groups) {
    if (group.length < 2) continue;
    group.sort((a, b) => (unique[a].range?.start ?? -1) - (unique[b].range?.start ?? -1) || a - b);
    for (const [occurrence, index] of group.entries()) {
      if (occurrence === 0) continue;
      const distinct = sha256(`${fingerprint}:${occurrence}`);
      unique[index] = { ...unique[index], fingerprint: distinct };
      occurrences?.set(distinct, { fingerprint, occurrence });
    }
  }
  return unique;
}

type ConfigSuppression = NonNullable<DoctorConfig["suppressions"]>[number];

export function unusedConfigSuppressionEntries(
  root: string,
  config: DoctorConfig,
  diagnostics: Diagnostic[],
): Array<{ suppression: ConfigSuppression; index: number }> {
  return (config.suppressions ?? [])
    .map((suppression, index) => ({ suppression, index }))
    .filter(
      ({ suppression }) =>
        !diagnostics.some((diagnostic) => matchesConfigSuppression(root, suppression, diagnostic)),
    );
}

export function matchesSuppressionFile(relativePath: string, pattern: string): boolean {
  return nativeMatch(relativePath, pattern);
}

export function canMatchBroadConfigSuppression(ruleId: string): boolean {
  return ruleId !== "doctor/config/unused-suppression" && !ruleId.startsWith("doctor/inline/");
}

function matchesConfigSuppression(
  root: string,
  suppression: ConfigSuppression,
  diagnostic: Diagnostic,
): boolean {
  if (suppression.ruleId && suppression.ruleId !== diagnostic.ruleId) return false;
  // Broad entries must not hide the warning that reports them as unused.
  if (!suppression.ruleId && !canMatchBroadConfigSuppression(diagnostic.ruleId)) return false;
  if (suppression.fingerprint && suppression.fingerprint !== diagnostic.fingerprint) return false;
  if (suppression.file && !nativeMatch(relative(root, diagnostic.file), suppression.file))
    return false;
  return true;
}

function findSuppression(
  root: string,
  config: DoctorConfig,
  diagnostic: Diagnostic,
  inline: InlineSuppressionIndex,
): string | null {
  const configured = config.suppressions?.find((suppression) =>
    matchesConfigSuppression(root, suppression, diagnostic),
  );
  if (configured) return configured.reason;
  // A `doctor-disable *` must not hide the report that its own directive is stale.
  if (diagnostic.ruleId.startsWith("doctor/inline/")) return null;
  return inline.matching(diagnostic)[0]?.reason ?? null;
}

function collectInlineSuppressions(file: string, source: string): InlineSuppressions {
  const lineCount = source.split("\n").length;
  const suppressions: InlineSuppressions = {
    all: [],
    lineCount,
    nearby: new Map(),
    byTargetLine: new Map(),
  };
  if (!source.includes("doctor-disable")) return suppressions;
  const directives = new Map<number, InlineSuppression>();
  const { comments, codeFree } = file.endsWith(".vue")
    ? collectVueComments(file, source)
    : collectScriptComments(file, source);
  for (const comment of comments) {
    addCommentSuppressions(directives, source, comment);
  }
  const code = linesWithCode(source, [...comments, ...codeFree]);
  suppressions.all = [...directives.values()].sort((a, b) => a.start - b.start);
  for (const [line, directive] of directives) {
    if (!directive.nextLine) {
      suppressions.nearby.set(line, directive);
      continue;
    }
    // Comments such as SAFETY notes often sit between a directive and the code it covers.
    let target = line + 1;
    while (target < code.length && !code[target]) target++;
    const targeted = suppressions.byTargetLine.get(target);
    if (targeted) targeted.push(directive);
    else suppressions.byTargetLine.set(target, [directive]);
  }
  return suppressions;
}

function linesWithCode(source: string, spans: SourceComment[]): boolean[] {
  const masked = source.split("");
  for (const span of spans) {
    for (let index = span.start; index < span.end; index++) {
      if (masked[index] !== "\n") masked[index] = " ";
    }
  }
  return masked
    .join("")
    .split("\n")
    .map((line) => line.trim().length > 0);
}

interface SourceComment {
  start: number;
  end: number;
}

function collectScriptComments(
  file: string,
  source: string,
): { comments: SourceComment[]; codeFree: SourceComment[] } {
  const parsed = parseScriptResult(file, source).ast;
  if (!parsed) return { comments: [], codeFree: [] };
  return {
    comments: parsed.comments,
    codeFree: /\.[cm]?[jt]sx$/.test(file) ? jsxCommentContainers(parsed) : [],
  };
}

// A JSX comment's `{}` container holds no code, but it sits outside the parsed comment span.
function jsxCommentContainers(ast: unknown): SourceComment[] {
  const containers: SourceComment[] = [];
  walkAstFacts(ast, (node) => {
    if (
      isRecord(node) &&
      node.type === "JSXExpressionContainer" &&
      isRecord(node.expression) &&
      node.expression.type === "JSXEmptyExpression" &&
      typeof node.start === "number" &&
      typeof node.end === "number"
    )
      containers.push({ start: node.start, end: node.end });
  });
  return containers;
}

function collectVueComments(
  file: string,
  source: string,
): { comments: SourceComment[]; codeFree: SourceComment[] } {
  try {
    const { descriptor } = loadVueCompilerSfc().parse(source, {
      filename: file,
      sourceMap: false,
      templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
    });
    const script = parseVueScriptsResult(file, descriptor, source).ast;
    const comments: SourceComment[] = [...(script?.comments ?? [])];
    const template = templateAstFromDescriptor(descriptor);
    if (template)
      walkTemplate(template, (node) => {
        if (node.type === TemplateNodeType.COMMENT)
          comments.push({ start: node.loc.start.offset, end: node.loc.end.offset });
      });
    return { comments, codeFree: script ? jsxCommentContainers(script) : [] };
  } catch {
    return { comments: [], codeFree: [] };
  }
}

function addCommentSuppressions(
  directives: Map<number, InlineSuppression>,
  source: string,
  comment: SourceComment,
): void {
  const { start, end } = comment;
  const rawComment = source.slice(start, end);
  const html = rawComment.startsWith("<!--");
  const block = rawComment.startsWith("/*");
  const opening = html ? 4 : block || rawComment.startsWith("//") ? 2 : 0;
  const closing =
    html && rawComment.endsWith("-->") ? 3 : block && rawComment.endsWith("*/") ? 2 : 0;
  const body = { start: start + opening, end: end - closing };
  let line = lineColumnAt(source, start).line - 1;
  let segmentStart = body.start;
  const added: InlineSuppression[] = [];
  for (const segment of source.slice(body.start, body.end).split("\n")) {
    const directive = addInlineSuppression(directives, line, segment, segmentStart, source);
    if (directive) added.push(directive);
    segmentStart += segment.length + 1;
    line++;
  }
  for (const directive of added)
    directive.removal = directiveRemoval(source, comment, body, directive, added.length, html);
}

function addInlineSuppression(
  directives: Map<number, InlineSuppression>,
  line: number,
  segment: string,
  offset: number,
  source: string,
): InlineSuppression | undefined {
  const match = matchInlineSuppression(segment);
  if (!match) return undefined;
  const first = directives.get(line);
  if (first) {
    first.shadowing = true;
    return undefined;
  }
  const start = offset + match.index + match[0].indexOf("doctor-disable");
  const keyword = "doctor-disable".length + (match.at(1)?.length ?? 0);
  const listStart = source.indexOf(match[2], start + keyword);
  const rules: InlineSuppressionRule[] = [];
  let ruleStart = listStart;
  for (const item of match[2].split(",")) {
    const id = item.trim();
    if (id) rules.push({ id, start: ruleStart, end: ruleStart + item.length });
    ruleStart += item.length + 1;
  }
  const written = match.at(3) ?? match.at(4);
  const reason = written?.trim() || "missing suppression reason";
  const end = offset + match.index + match[0].length;
  const directive: InlineSuppression = {
    line,
    nextLine: Boolean(match[1]),
    rules,
    reason,
    start,
    end,
    list: { start: listStart, end: listStart + match[2].length },
    reasonRange: written?.trim() ? { start: end - written.length, end } : undefined,
  };
  directives.set(line, directive);
  return directive;
}

function directiveRemoval(
  source: string,
  comment: SourceComment,
  body: SourceComment,
  directive: InlineSuppression,
  directivesInComment: number,
  html: boolean,
): InlineSuppression["removal"] {
  const blank = (text: string) => /^[\s*]*$/.test(text);
  if (
    directivesInComment === 1 &&
    blank(source.slice(body.start, directive.start)) &&
    blank(source.slice(directive.end, body.end))
  ) {
    if (html)
      return { range: body, text: source.slice(body.start, body.end).replace(/[^\r\n]+/g, "") };
    const { start, end } = comment;
    const first = lineStart(source, start);
    const last = lineEnd(source, end);
    const before = source.slice(first, start);
    const after = source.slice(end, last);
    if (!before.trim() && !after.trim())
      return { range: { start: first, end: Math.min(source.length, last + 1) }, text: "" };
    if (source.startsWith("//", start) && !after.trim())
      return { range: { start: start - (/[ \t]*$/.exec(before)?.[0].length ?? 0), end }, text: "" };
    return {
      range: { start, end },
      text: source.slice(start, end).replace(/[^\r\n\u2028\u2029]+/g, " "),
    };
  }
  // The directive shares its comment with other text, so only its own line can go.
  const start = lineStart(source, directive.start);
  const end = lineEnd(source, directive.start);
  if (blank(source.slice(start, directive.start)) && blank(source.slice(directive.end, end)))
    return { range: { start, end: Math.min(source.length, end + 1) }, text: "" };
  return undefined;
}

function lineStart(source: string, offset: number): number {
  return source.lastIndexOf("\n", offset - 1) + 1;
}

function lineEnd(source: string, offset: number): number {
  const end = source.indexOf("\n", offset);
  return end < 0 ? source.length : end;
}

function nativeMatch(value: string, pattern: string): boolean {
  if (pattern === value) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(value);
}
