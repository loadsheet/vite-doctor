import type { Linter, SourceCode } from "eslint";
import type { AST } from "vue-eslint-parser";
import type { Node } from "../../../core/ast.js";
import type { ProjectInfo, RuleContext } from "../../../core/index.js";
import { recordingReportData, recordingReports, type ShadcnPlugin } from "./report-recording.js";

/**
 * A node the upstream ESLint Rules see: TS-ESTree from @typescript-eslint/parser, whose shapes oxc's
 * node types mirror, or a vue-eslint-parser node in a `.vue` file. Unlike oxc nodes they carry
 * `range` and `loc` instead of `start` and `end`.
 */
export type LintNode = Node | AST.Node;

export interface ShadcnLint {
  Linter: typeof Linter;
  parser: Linter.Parser;
  plugin: ShadcnPlugin;
  colorTokensFor(file: string): Set<string> | null;
  /** Each upstream Rule's `meta.messages`, keyed by Rule name. */
  templates: Record<string, Record<string, string>>;
}

interface ShadcnRuleConfig {
  key: string;
  name: string;
  entry: Linter.RuleEntry;
  settings: unknown;
  settingsKey: string;
  /** Names of the class helpers the Rule reads calls to, or undefined when every file is linted. */
  helpers?: RegExp;
}

interface FileLint {
  // undefined: not parsed yet; null: ESLint could not parse the file.
  sourceCode?: SourceCode | null;
  messages: Map<string, Linter.LintMessage[]>;
}

interface RunLint {
  linter: Linter;
  rules: Map<string, ShadcnRuleConfig>;
  files: Map<string, FileLint>;
  retainedSource: number;
}

// A retained SourceCode costs roughly 250x its source length in heap, and the file Rule runner
// visits every file for one Rule before the next, so reuse is capped to keep memory bounded.
const retainedSourceBudget = 1_000_000;

let shadcnLint: Promise<ShadcnLint> | undefined;

export function loadShadcnLint(): Promise<ShadcnLint> {
  shadcnLint ??= Promise.all([
    import("eslint"),
    import("@typescript-eslint/parser"),
    import("@shadcn/lint"),
  ]).then(([eslint, parser, shadcn]) => ({
    Linter: eslint.Linter,
    parser: parser.default,
    plugin: recordingReportData(shadcn.plugin),
    colorTokensFor: shadcn.project.colorTokensFor,
    templates: Object.fromEntries(
      Object.entries(shadcn.plugin.rules).map(([name, rule]) => [name, rule.meta.messages]),
    ),
  }));
  return shadcnLint;
}

let vueParser: Promise<Linter.Parser> | undefined;

// Loaded on the first SFC, so projects without Vue never pay for it.
function loadVueParser(): Promise<Linter.Parser> {
  vueParser ??= import("vue-eslint-parser").then((parser) => parser.default);
  return vueParser;
}

// Project Inventory lives exactly as long as one Doctor Run, so it scopes the shared lint results.
const runs = new WeakMap<ProjectInfo, RunLint>();

export async function lintShadcnRule(
  ctx: RuleContext,
  name: string,
): Promise<Linter.LintMessage[]> {
  const lint = await loadShadcnLint();
  let run = runs.get(ctx.project);
  if (!run) {
    run = {
      linter: new lint.Linter({ configType: "flat", cwd: ctx.project.root }),
      rules: new Map(),
      files: new Map(),
      retainedSource: 0,
    };
    runs.set(ctx.project, run);
  }
  const config = shadcnRuleConfig(name, ctx.options);
  run.rules.set(config.key, config);

  const fileKey = `${ctx.file.path}\0${ctx.file.hash}`;
  let file = run.files.get(fileKey);
  if (!file) run.files.set(fileKey, (file = { messages: new Map() }));
  const cached = file.messages.get(config.key);
  if (cached) return cached;
  if (file.sourceCode === null) return [];
  if (!mayHaveFindings(ctx.file.path, ctx.file.text, config)) {
    file.messages.set(config.key, []);
    return [];
  }

  // Every design-system Rule already seen in this run joins one verify, so a file is linted once per
  // batch of Rules instead of once per Rule. Within the budget, later batches reuse the parse.
  const batch = [config];
  const names = new Set([config.name]);
  for (const other of run.rules.values()) {
    if (other.settingsKey !== config.settingsKey || names.has(other.name)) continue;
    if (file.messages.has(other.key)) continue;
    batch.push(other);
    names.add(other.name);
  }

  const sfcParser = ctx.file.path.endsWith(".vue") ? await loadVueParser() : undefined;
  let messages: Linter.LintMessage[];
  try {
    messages = verify(lint, run.linter, file, ctx, batch, config, sfcParser);
  } catch (error) {
    // Another Rule's invalid options must not fail this Rule.
    if (batch.length === 1) throw error;
    batch.length = 1;
    messages = verify(lint, run.linter, file, ctx, batch, config, sfcParser);
  }
  const fatal = messages.find((message) => message.fatal);
  if (fatal)
    addEvidenceGap(
      ctx,
      `Design-system Rules could not parse ${ctx.file.relativePath}: ${fatal.message}`,
    );
  if (file.sourceCode === undefined) {
    const sourceCode = lastSourceCode(run.linter);
    if (!sourceCode) file.sourceCode = null;
    else if (run.retainedSource + ctx.file.text.length <= retainedSourceBudget) {
      file.sourceCode = sourceCode;
      run.retainedSource += ctx.file.text.length;
    }
  }
  const ruleMessages = (rule: ShadcnRuleConfig) =>
    messages.filter((message) => message.ruleId === rule.name && !message.fatal);
  for (const rule of batch) file.messages.set(rule.key, ruleMessages(rule));
  return ruleMessages(config);
}

function verify(
  lint: ShadcnLint,
  linter: Linter,
  file: FileLint,
  ctx: RuleContext,
  batch: ShadcnRuleConfig[],
  config: ShadcnRuleConfig,
  sfcParser: Linter.Parser | undefined,
): Linter.LintMessage[] {
  const shared = {
    plugins: { shadcn: lint.plugin },
    settings: { shadcn: config.settings },
    rules: Object.fromEntries(batch.map((rule) => [rule.name, rule.entry])),
  };
  const languageOptions = { ecmaVersion: "latest", sourceType: "module" } as const;
  const filenames = { filename: ctx.file.relativePath, physicalFilename: ctx.file.path };
  // Boundary: the SFC handle types its descriptor as unknown; it is @vue/compiler-sfc's descriptor.
  const descriptor = ctx.file.sfc?.descriptor as
    | { script?: { lang?: string } | null; scriptSetup?: { lang?: string } | null }
    | undefined;
  const scriptLang = descriptor?.scriptSetup?.lang ?? descriptor?.script?.lang;
  return recordingReports(() =>
    linter.verify(
      file.sourceCode ?? ctx.file.text,
      [
        {
          name: "vite-doctor/design-system",
          files: ["**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}"],
          languageOptions: { ...languageOptions, parser: lint.parser },
          ...shared,
        },
        ...(sfcParser
          ? [
              {
                name: "vite-doctor/design-system/vue",
                files: ["**/*.vue"],
                languageOptions: {
                  ...languageOptions,
                  parser: sfcParser,
                  parserOptions: {
                    parser: lint.parser,
                    ecmaFeatures: { jsx: scriptLang === "jsx" || scriptLang === "tsx" },
                  },
                },
                ...shared,
              },
            ]
          : []),
      ],
      filenames,
    ),
  );
}

// One gap per file is enough to mark its evidence partial, including one Doctor's parser added.
export function addEvidenceGap(ctx: RuleContext, message: string): void {
  const { path, relativePath } = ctx.file;
  if (
    ctx.project.evidenceGaps?.some(
      ({ files }) => files.includes(path) || files.includes(relativePath),
    )
  )
    return;
  ctx.project.evidenceGaps = [
    ...(ctx.project.evidenceGaps ?? []),
    { source: "vite-doctor/design-system", message, files: [relativePath] },
  ];
}

function unwrapRuleOptions(options: unknown): { ruleOptions: unknown; settings: unknown } {
  // Doctor config may wrap the upstream options as `{ options, settings }`, or pass them directly.
  if (
    typeof options !== "object" ||
    options === null ||
    !("options" in options || "settings" in options)
  )
    return { ruleOptions: options, settings: undefined };
  return {
    ruleOptions: "options" in options ? options.options : undefined,
    settings: "settings" in options ? options.settings : undefined,
  };
}

function shadcnRuleConfig(name: string, options: unknown): ShadcnRuleConfig {
  const { ruleOptions, settings } = unwrapRuleOptions(options);
  const entry: Linter.RuleEntry = ruleOptions === undefined ? "error" : ["error", ruleOptions];
  const settingsKey = stableKey(settings);
  return {
    key: `${name}\0${stableKey(entry)}\0${settingsKey}`,
    name,
    entry,
    settings,
    settingsKey,
    // Rule options can scan every string or report a policy error on every file.
    helpers: ruleOptions === undefined ? helperPattern(settings) : undefined,
  };
}

// @shadcn/lint's defaults, plus the helpers `settings.shadcn` adds.
const defaultHelpers = ["cn", "cx", "clsx", "cva", "tv", "twMerge", "twJoin", "classNames"];

function helperPattern(settings: unknown): RegExp {
  const configured = (key: string): string[] => {
    const value: unknown =
      typeof settings === "object" && settings !== null ? Reflect.get(settings, key) : undefined;
    const list = Array.isArray(value) ? value : [value];
    return list.every((item) => typeof item === "string") ? list : [];
  };
  const names = [
    ...defaultHelpers,
    ...configured("mergeFunctions"),
    ...configured("variantFunctions"),
  ].map((name) => name.slice(name.lastIndexOf(".") + 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?<![\\w$])(?:${names.join("|")})(?![\\w$])`);
}

// Every @shadcn/lint finding starts at a class, style, or color attribute (fill, stroke, stop-color,
// ...), an object key spread into one, a `<style>` element, or a call to a class helper.
const markupWords = /class|style|fill|stroke|color/i;
// Escapes and character references decode to names the raw text does not spell, such as
// `c\u006e(...)` or Vue's `['st&#121;le']`.
const encodedName = /\\(?:u|x|[0-7])|&(?:#|[a-z][a-z\d]*;)/i;
// TypeScript parses these without JSX, so only helper calls can hold classes.
const plainTypeScript = /\.[cm]?ts$/;

/**
 * False when the file cannot hold anything the Rule reads, so the ESLint parse can be skipped.
 * Inline `eslint` comments can change a Rule's options, so files with them are always linted.
 */
function mayHaveFindings(path: string, text: string, config: ShadcnRuleConfig): boolean {
  if (!config.helpers || text.includes("eslint") || encodedName.test(text)) return true;
  if (config.helpers.test(text)) return true;
  return !plainTypeScript.test(path) && markupWords.test(text);
}

let unserializableKeys = 0;

function stableKey(value: unknown): string {
  try {
    return json(value) ?? "undefined";
  } catch {
    return `unserializable:${++unserializableKeys}`;
  }
}

// ESLint returns null after a fatal parse error, which its types leave out.
function lastSourceCode(linter: Linter): SourceCode | null {
  return linter.getSourceCode();
}

// `JSON.stringify(undefined)` is undefined, which its types leave out.
function json(value: unknown): string | undefined {
  return JSON.stringify(value);
}

export function lintRange(source: string, message: Linter.LintMessage, bomOffset: number) {
  const start = Math.max(0, offsetAt(source, message.line, message.column, bomOffset));
  const end =
    message.endLine && message.endColumn
      ? offsetAt(source, message.endLine, message.endColumn, bomOffset)
      : start;
  return {
    start,
    end,
    line: message.line,
    column: message.column + (message.line === 1 ? bomOffset : 0),
  };
}

/** The offset of a 1-based line and column, counting from `bomOffset`. */
function offsetAt(source: string, line: number, column: number, bomOffset: number): number {
  let offset = bomOffset;
  for (let current = 1; current < line; current++) offset = source.indexOf("\n", offset) + 1;
  return offset + column - 1;
}
