import type { Linter, SourceCode } from "eslint";
import { parse as parseCss, type Declaration } from "postcss";
import {
  codeForRuleId,
  type Confidence,
  createRule,
  diagnosticForCode,
  type DoctorRule,
  type ProjectInfo,
  type RuleContext,
} from "../../../core/index.js";
import { TemplateNodeType, walkTemplate } from "../../../core/internal/template.js";
import type { AnyNode } from "../../../core/rule-authoring.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import { diagnosticCodesByRuleId, diagnostics } from "../diagnostics.js";
import {
  designSystemCopy,
  findingData,
  fixedColorConsequence,
  suggestsZeroLineHeight,
} from "./copy.js";
import { projectClassEvidence } from "./class-evidence.js";
import { ownerUses } from "./inventory.js";
import { readScale, tailwindVersion } from "./scale.js";
import { isUiKitFile } from "../contracts.js";
import {
  isNuxtUiColorClass,
  isNuxtUiStyle,
  nuxtUiColors,
  nuxtUiColorUtility,
  type StyleCall,
} from "./nuxt-ui.js";
import { packageLayers } from "./layers.js";
import { parseRgb, samePaint } from "./paint.js";
import { styleBlockColors, type StyleColor } from "./style-blocks.js";
import { baseUtility, colorUtility, splitVariants } from "./tailwind.js";

// Upstream ESLint rule names keep the `shadcn/` plugin key, so `eslint-disable shadcn/...` comments still apply.
const ruleName = (id: string) => `shadcn/${id.slice("design-system/".length)}`;

// Nuxt UI tokens are real classes, so only Rules about unknown or undeclared tokens accept them.
const nuxtUiTokenRules = new Set(["no-raw-colors", "no-unknown-classes"]);

export function createDesignSystemRule(options: {
  id: string;
  title: string;
  description: string;
  rule: string;
  docsUrl: string;
  severity?: "error" | "warn" | "info";
  confidence: Confidence;
  /** Also reports color literals in Vue SFC `<style>` blocks. */
  styleBlocks?: boolean;
}): DoctorRule {
  return createRule({
    meta: {
      id: options.id,
      title: options.title,
      description: options.description,
      category: "ui",
      severity: options.severity ?? "warn",
      confidence: options.confidence,
      fixable: "suggestion",
      docsUrl: options.docsUrl,
      sourceKinds: ["app", "layer"],
      execution: "file",
      cost: "medium",
      determinism: "env-dependent",
    },
    async create(ctx: RuleContext) {
      const sfc = ctx.file.path.endsWith(".vue") ? ctx.file.sfc : undefined;
      if (!sfc && ctx.file.scriptAst?.type !== "Program") return;
      if (isOgImageTemplate(ctx)) return;
      const nuxtUi = nuxtUiColors(ctx);
      const styles =
        options.styleBlocks && sfc && !isUiKitFile(ctx.file.relativePath)
          ? await styleBlockColors(sfc.descriptor)
          : undefined;
      if (styles?.unparsed)
        addEvidenceGap(
          ctx,
          `Design-system Rules could not parse a <style> block in ${ctx.file.relativePath}, so its colors were not checked.`,
        );
      const styleColors = styles?.colors ?? [];
      // Linting in create() instead of node visitors avoids a full Doctor AST walk per file.
      const linted = await lintShadcnRule(ctx, ruleName(options.id));
      if (!linted.length && !styleColors.length) return;
      const classEvidence =
        options.rule === "no-unknown-classes" && linted.length
          ? await projectClassEvidence(ctx)
          : undefined;
      const code = codeForRuleId(diagnosticCodesByRuleId, options.id);
      const diagnostic = diagnosticForCode(diagnostics, code);
      if (!code || !diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId: options.id });
      const lint = await loadShadcnLint();
      const templates = lint.templates[options.rule] ?? {};
      const bomOffset = ctx.file.text.startsWith("\uFEFF") ? 1 : 0;
      // A mask's colors set its luminance, which is never painted.
      const masks = options.rule === "no-raw-colors" ? svgMasks(ctx) : [];
      const layers = options.rule === "no-raw-colors" ? packageLayers(ctx) : undefined;
      const semanticColors =
        options.rule === "no-raw-colors"
          ? new Set([...(lint.colorTokensFor(ctx.file.path) ?? []), ...(layers?.colors ?? [])])
          : new Set<string>();
      const version = options.rule === "no-arbitrary-values" ? tailwindVersion(ctx) : undefined;
      const read =
        options.rule === "no-arbitrary-values"
          ? linted.map((message) => rescaled(ctx, version, message, templates))
          : linted;
      const messages = read.filter((message) => {
        if (masks.length) {
          const { start } = lintRange(ctx.file.text, message, bomOffset);
          if (masks.some((mask) => start >= mask.start && start < mask.end)) return false;
        }
        const report = recordedReports.get(message);
        if (report?.styleCall && isNuxtUiStyle(ctx, report.styleCall)) return false;
        const className = (report?.data ?? findingData(message, templates)?.data)?.className;
        if (typeof className !== "string" || !className) return true;
        if (classEvidence?.has(className)) return false;
        if (layers && undeclaredIds.has(message.messageId ?? "") && layers.declares(className))
          return false;
        if (
          report?.defaultArbitraryPolicy &&
          (isCustomArbitraryUtility(className, version?.major) || isThemeVariableUtility(className))
        )
          return false;
        // Nuxt UI generates its color tokens at build time, where @shadcn/lint cannot read them.
        return (
          !nuxtUi || !nuxtUiTokenRules.has(options.rule) || !isNuxtUiColorClass(className, nuxtUi)
        );
      });
      for (const color of styleColors)
        ctx.report(
          diagnostic({
            why: `The <style> block hardcodes the color ${color.text} in "${color.property}". ${fixedColorConsequence}`,
            fix: styleColorFix(color, styleColors),
          }),
          {
            ruleId: options.id,
            severity: ctx.severity,
            category: "ui",
            file: ctx.file.path,
            range: ctx.helpers.rangeFromOffsets(
              ctx.file.path,
              ctx.file.text,
              color.start,
              color.end,
            ),
            // A theme can also switch through selectors or variants this scan does not know.
            confidence: "heuristic-medium",
            fix: null,
            tags: ["design-system", "vue-style-block"],
          },
        );
      for (const message of messages) {
        const report = recordedReports.get(message);
        const partial =
          layers?.unread.length && undeclaredIds.has(message.messageId ?? "")
            ? layers.unread
            : undefined;
        const suggested =
          options.rule === "no-unknown-classes" &&
          suggestsZeroLineHeight(report?.data.className, report?.data.suggestion)
            ? undefined
            : message.suggestions?.[0];
        const editable =
          !partial &&
          suggested &&
          preservesSource(
            ctx,
            suggested.fix.range[0] + bomOffset,
            suggested.fix.range[1] + bomOffset,
          );
        const copy = designSystemCopy(options.rule, message, templates, options.docsUrl, report, {
          unreadLayers: partial,
          darkMode: darkModeOf(report, semanticColors, nuxtUi),
          attributeFix:
            options.rule === "no-raw-colors" && message.messageId?.startsWith("rawColorAttribute")
              ? attributeFix(
                  ctx,
                  findingData(message, templates)?.data,
                  report?.svgPaints,
                  lintRange(ctx.file.text, message, bomOffset).start - bomOffset,
                  bomOffset,
                )
              : undefined,
        });
        ctx.report(diagnostic(copy), {
          ruleId: options.id,
          severity: ctx.severity,
          category: "ui",
          file: ctx.file.path,
          range: lintRange(ctx.file.text, message, bomOffset),
          ...(partial && { confidence: "heuristic-low" as const }),
          fix: editable
            ? {
                kind: "suggestion",
                message: suggested.desc,
                edits: [
                  {
                    range: {
                      start: suggested.fix.range[0] + bomOffset,
                      end: suggested.fix.range[1] + bomOffset,
                    },
                    text: suggested.fix.text,
                  },
                ],
              }
            : null,
          tags: ["design-system", "@shadcn/lint"],
        });
      }
    },
  });
}
interface ShadcnLint {
  Linter: typeof Linter;
  parser: Linter.Parser;
  plugin: NonNullable<Linter.Config["plugins"]>[string];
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

function loadShadcnLint(): Promise<ShadcnLint> {
  shadcnLint ??= Promise.all([
    import("eslint"),
    import("@typescript-eslint/parser"),
    import("@shadcn/lint"),
  ]).then(([eslint, parser, shadcn]) => ({
    Linter: eslint.Linter,
    parser: (parser.default ?? parser) as Linter.Parser,
    plugin: recordingReportData(shadcn.plugin as ShadcnLint["plugin"]),
    colorTokensFor: shadcn.project.colorTokensFor,
    templates: Object.fromEntries(
      Object.entries(shadcn.plugin.rules).map(([name, rule]) => [name, rule.meta?.messages ?? {}]),
    ),
  }));
  return shadcnLint;
}

// The data each finding was reported with, such as its `className`. A custom `message` or settings
// note replaces the text the data could be read back from, so it is recorded at report time.
type RecordedReport = {
  data: Record<string, unknown>;
  defaultArbitraryPolicy: boolean;
  baselineRestylePolicy?: "default" | "configured";
  themeVariableStyle: boolean;
  /** The whole class string a raw palette class was found in. */
  classList?: string;
  svgPaints?: SvgPaintEvidence;
  styleCall?: StyleCall;
};
const recordedReports = new WeakMap<Linter.LintMessage, RecordedReport>();
let reports: Map<string, RecordedReport[]> | undefined;

const reportKey = (ruleId: string, line: number, column: number) => `${ruleId}\0${line}\0${column}`;

type ScopeVariable = {
  defs: Array<{ type: string; node: AnyNode; parent?: AnyNode }>;
  scope: EslintScope;
};
type EslintScope = { type: string; set: Map<string, ScopeVariable>; upper: EslintScope | null };
type ScopeSource = {
  getScope(node: unknown): EslintScope;
  scopeManager: { globalScope: EslintScope & { childScopes: EslintScope[] } } | null;
};

type ReportDescriptor = {
  messageId?: string;
  data?: Record<string, unknown>;
  loc?: { start?: { line: number; column: number }; line?: number; column?: number };
  node?: {
    type: string;
    value?: unknown;
    quasis?: Array<{ value: { cooked?: string | null } }>;
    parent?: { type: string };
    loc?: { start: { line: number; column: number } };
  };
};

function recordingReportData(plugin: ShadcnLint["plugin"]): ShadcnLint["plugin"] {
  const rules = Object.fromEntries(
    Object.entries(plugin.rules ?? {}).map(([name, rule]) => {
      const ruleId = `shadcn/${name}`;
      const create = (rule as { create(context: unknown): unknown }).create;
      return [
        name,
        {
          ...rule,
          create(context: {
            options: unknown[];
            report(descriptor: unknown): void;
            sourceCode: unknown;
          }) {
            const defaultArbitraryPolicy =
              name === "no-arbitrary-values" && !hasVocabularyPolicy(context.options[0]);
            const layoutBaseline =
              name === "no-restyle" ? restyleLayoutBaseline(context.options[0]) : undefined;
            const recording = Object.create(context, {
              report: {
                value(descriptor: ReportDescriptor) {
                  const start =
                    descriptor.loc?.start ??
                    (descriptor.loc?.line === undefined
                      ? descriptor.node?.loc?.start
                      : descriptor.loc);
                  if (reports && start) {
                    const key = reportKey(ruleId, start.line!, start.column! + 1);
                    const data = descriptor.data ?? {};
                    const report = {
                      data,
                      defaultArbitraryPolicy,
                      baselineRestylePolicy:
                        descriptor.messageId === "layoutClassClosed" &&
                        typeof data.component === "string"
                          ? layoutBaseline?.(data.component)
                          : undefined,
                      themeVariableStyle:
                        name === "no-inline-styles" &&
                        descriptor.messageId === "inlineStyle" &&
                        typeof data.property === "string" &&
                        isThemeVariableStyle(descriptor.node, data.property),
                      classList:
                        name === "no-raw-colors" && descriptor.messageId?.startsWith("paletteClass")
                          ? stringValue(descriptor.node)
                          : undefined,
                      svgPaints:
                        name === "no-raw-colors" &&
                        descriptor.messageId?.startsWith("rawColorAttribute")
                          ? svgPaintsOf(
                              descriptor.node,
                              (context.sourceCode as SourceCode).visitorKeys,
                            )
                          : undefined,
                      styleCall:
                        name === "no-inline-styles" && descriptor.messageId === "dynamicStyle"
                          ? styleCallOf(context.sourceCode as ScopeSource, descriptor.node)
                          : undefined,
                    };
                    const queue = reports.get(key);
                    if (queue) queue.push(report);
                    else reports.set(key, [report]);
                  }
                  context.report(descriptor);
                },
              },
            });
            return create.call(rule, recording);
          },
        },
      ];
    }),
  );
  return { ...plugin, rules } as ShadcnLint["plugin"];
}

function findVariable(scope: EslintScope | null, name: string): ScopeVariable | undefined {
  for (; scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable) return variable;
  }
}

/** The `const` call a dynamic style binding reads, such as `const { style } = useScrollShadow(el)`. */
function styleCallOf(source: ScopeSource, node: AnyNode): StyleCall | undefined {
  let property: string | undefined;
  let target = node;
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    node.object.type === "Identifier"
  ) {
    property = node.property.name;
    target = node.object;
  }
  if (target?.type !== "Identifier") return;
  const template = node.parent?.type === "VExpressionContainer" ? node.parent : undefined;
  if (
    template?.references.some(
      (reference: { id: AnyNode; variable: unknown }) =>
        reference.id === target && reference.variable,
    )
  )
    return;
  const global = source.scopeManager?.globalScope;
  // Vue template expressions are outside the script's scopes, so they read `<script setup>` bindings.
  const variable =
    findVariable(source.getScope(target), target.name) ??
    (template &&
      findVariable(
        global?.childScopes.find((scope) => scope.type === "module") ?? null,
        target.name,
      ));
  const [definition] = variable?.defs ?? [];
  if (variable?.defs.length !== 1 || definition?.type !== "Variable") return;
  if (definition.parent?.kind !== "const") return;
  const init =
    definition.node.init?.type === "AwaitExpression"
      ? definition.node.init.argument
      : definition.node.init;
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return;
  const id = definition.node.id;
  if (id.type === "ObjectPattern") {
    if (property) return;
    const entry = id.properties.find(
      (item: AnyNode) =>
        item.type === "Property" &&
        item.value.type === "Identifier" &&
        item.value.name === target.name,
    );
    if (!entry || entry.computed || entry.key.type !== "Identifier") return;
    property = entry.key.name;
  } else if (id.type !== "Identifier") return;
  const callee = findVariable(variable.scope, init.callee.name);
  if (!callee) return { callee: init.callee.name, property };
  const [imported] = callee.defs;
  if (callee.defs.length !== 1 || imported?.type !== "ImportBinding") return;
  if (imported.node.type !== "ImportSpecifier") return;
  return {
    callee: imported.node.imported.name ?? imported.node.imported.value,
    source: imported.parent?.source.value,
    property,
  };
}

let vueParser: Promise<Linter.Parser> | undefined;

// Loaded on the first SFC, so projects without Vue never pay for it.
function loadVueParser(): Promise<Linter.Parser> {
  vueParser ??= import("vue-eslint-parser").then(
    (parser) => (parser.default ?? parser) as Linter.Parser,
  );
  return vueParser;
}

// Project Inventory lives exactly as long as one Doctor Run, so it scopes the shared lint results.
const runs = new WeakMap<ProjectInfo, RunLint>();

async function lintShadcnRule(ctx: RuleContext, name: string): Promise<Linter.LintMessage[]> {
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
    messages = verify(lint, run.linter, file, ctx, batch, sfcParser);
  } catch (error) {
    // Another Rule's invalid options must not fail this Rule.
    if (batch.length === 1) throw error;
    batch.length = 1;
    messages = verify(lint, run.linter, file, ctx, batch, sfcParser);
  }
  const fatal = messages.find((message) => message.fatal);
  if (fatal)
    addEvidenceGap(
      ctx,
      `Design-system Rules could not parse ${ctx.file.relativePath}: ${fatal.message}`,
    );
  if (file.sourceCode === undefined) {
    const sourceCode = run.linter.getSourceCode();
    if (!sourceCode) file.sourceCode = null;
    else if (run.retainedSource + ctx.file.text.length <= retainedSourceBudget) {
      file.sourceCode = sourceCode;
      run.retainedSource += ctx.file.text.length;
    }
  }
  for (const rule of batch)
    file.messages.set(
      rule.key,
      messages.filter((message) => message.ruleId === rule.name && !message.fatal),
    );
  return file.messages.get(config.key)!;
}

function verify(
  lint: ShadcnLint,
  linter: Linter,
  file: FileLint,
  ctx: RuleContext,
  batch: ShadcnRuleConfig[],
  sfcParser: Linter.Parser | undefined,
): Linter.LintMessage[] {
  const shared = {
    plugins: { shadcn: lint.plugin },
    settings: { shadcn: batch[0]!.settings },
    rules: Object.fromEntries(batch.map((rule) => [rule.name, rule.entry])),
  };
  const languageOptions = { ecmaVersion: "latest", sourceType: "module" } as const;
  const filenames = { filename: ctx.file.relativePath, physicalFilename: ctx.file.path };
  const descriptor = ctx.file.sfc?.descriptor as
    | { script?: { lang?: string } | null; scriptSetup?: { lang?: string } | null }
    | undefined;
  const scriptLang = descriptor?.scriptSetup?.lang ?? descriptor?.script?.lang;
  reports = new Map();
  try {
    const messages = linter.verify(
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
    );
    for (const message of messages) {
      const report = reports
        .get(reportKey(message.ruleId ?? "", message.line, message.column))
        ?.shift();
      if (report) recordedReports.set(message, report);
    }
    return messages;
  } finally {
    reports = undefined;
  }
}

// One gap per file is enough to mark its evidence partial, including one Doctor's parser added.
function addEvidenceGap(ctx: RuleContext, message: string): void {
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

/** The finding as Doctor reads the project's scale, which can differ from @shadcn/lint's reading. */
function rescaled(
  ctx: RuleContext,
  version: ReturnType<typeof tailwindVersion>,
  message: Linter.LintMessage,
  templates: Record<string, string>,
): Linter.LintMessage {
  const report = recordedReports.get(message);
  const proseOnly = () => {
    if (!message.suggestions?.some(({ messageId }) => messageId === "useScale")) return message;
    const read = { ...message, suggestions: undefined };
    if (report) recordedReports.set(read, report);
    return read;
  };
  // A custom message replaces the upstream text, so the project's own wording stays.
  if (!report || !findingData(message, templates)) return proseOnly();
  const reading = readScale(ctx, version, message.messageId, report.data);
  const template = reading && templates[reading.messageId];
  if (!reading || !template) return proseOnly();
  const { messageId, ...found } = reading;
  const data: Record<string, unknown> = { ...report.data, ...found };
  const read: Linter.LintMessage = {
    ...message,
    messageId,
    message: template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
      name in data ? String(data[name]) : match,
    ),
    suggestions: undefined,
  };
  recordedReports.set(read, { ...report, data });
  return read;
}

// vue-eslint-parser decodes template entities, so an edit over `&quot;` would write a raw quote
// into the attribute. Such findings keep their prose fix without an edit.
function preservesSource(ctx: RuleContext, start: number, end: number): boolean {
  return (
    !ctx.file.path.endsWith(".vue") ||
    !/&(?:#\d+|#x[\da-f]+|\w+);/i.test(ctx.file.text.slice(start, end))
  );
}

// Nuxt OG Image templates and Next.js image routes render to a PNG through Satori or Takumi, which
// read inline styles only and never see the theme.
function isOgImageTemplate(ctx: RuleContext): boolean {
  const path = ctx.file.relativePath;
  if (/(?:^|\/)components\/OgImage\//.test(path))
    return ownerUses(ctx, ["nuxt-og-image", "@nuxtjs/seo"]);
  if (/(?:^|\/)app\/(?:.+\/)?(?:opengraph|twitter)-image\.[jt]sx$/.test(path))
    return ownerUses(ctx, ["next"]);
  return false;
}

const undeclaredIds = new Set(["undeclaredToken", "undeclaredTokenTypo"]);

function styleColorFix(color: StyleColor, all: readonly StyleColor[]): string {
  const rgb = parseRgb(color.text);
  const variable = "var(--color-<name>)";
  const percent = opacityPercent(color.alpha);
  const value = percent ? `color-mix(in srgb, ${variable} ${percent}, transparent)` : variable;
  const why =
    "--color-<name> is a theme variable with the same color, declared in the theme stylesheet if none exists";
  const fix =
    color.alpha === undefined
      ? `Use a theme variable with the same color in place of ${color.text}, keeping its opacity.`
      : `Replace ${color.text} with ${value}, where ${why}${percent ? `, and the mix keeps its ${percent} opacity` : ""}.`;
  const twins = all.filter((other) => {
    if (other === color || other.rule !== color.rule) return false;
    const paint = parseRgb(other.text);
    return rgb && paint && samePaint(rgb, paint);
  });
  if (!twins.length) return fix;
  const places = twins.map((other) => `${other.text} in "${other.property}"`).join(", ");
  return `${fix} Use the same variable for ${places} in this rule, so the colors stay matched.`;
}

function opacityPercent(alpha: number | undefined): string | undefined {
  return alpha !== undefined && alpha < 1 ? `${Number((alpha * 100).toPrecision(15))}%` : undefined;
}

function stringValue(node: ReportDescriptor["node"]): string | undefined {
  if (typeof node?.value === "string") return node.value;
  return node?.quasis?.map(({ value }) => value.cooked ?? "").join(" ");
}

const paletteColorClass =
  /^(.+?)-((?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)-\d+|black|white|\[.+\])(?:\/[\w.%[\]]+)?$/;
const arbitraryColor =
  /^(?:color:|#[\da-f]+$|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\()/i;

/** A `border` width next to `dark:border-zinc-700` sets no color, so it is not a pair. */
function darkModeOf(
  report: RecordedReport | undefined,
  semanticColors: ReadonlySet<string>,
  nuxtUi: ReturnType<typeof nuxtUiColors>,
): "pair" | "dark-only" | undefined {
  const className = report?.data.className;
  if (!report?.classList || typeof className !== "string") return undefined;
  const color = (token: string) => {
    const variants = splitVariants(token);
    const base = variants.pop()!.replace(/^!|!$/g, "");
    const match = paletteColorClass.exec(base);
    const value = match?.[2];
    const semanticBase = base.replace(/\/[\w.%[\]]+$/, "");
    const utility =
      value && (!value.startsWith("[") || arbitraryColor.test(value.slice(1, -1)))
        ? match?.[1]
        : (colorUtility(semanticBase, semanticColors)?.utility ??
          (nuxtUi && nuxtUiColorUtility(semanticBase, nuxtUi)));
    if (!utility) return undefined;
    const dark = variants.includes("dark");
    const others = variants.filter((variant) => variant !== "dark").join(":");
    return { dark, key: `${others}:${utility}` };
  };
  const flagged = color(className);
  if (!flagged) return undefined;
  const paired = report.classList.split(/\s+/).some((token) => {
    const other = color(token);
    return other && other.dark !== flagged.dark && other.key === flagged.key;
  });
  if (paired) return "pair";
  return flagged.dark ? "dark-only" : undefined;
}

const svgPaint = /^(?:fill|stroke|color|stop-?color|flood-?color|lighting-?color)$/i;
const noPaint = /^(?:none|transparent)$/i;

/** currentColor fits only an `<svg>` that paints one color outside its masks. */
function attributeFix(
  ctx: RuleContext,
  data: Partial<Record<string, string>> | undefined,
  evidence: SvgPaintEvidence | undefined,
  offset: number,
  bomOffset: number,
): string | undefined {
  if (!data?.attribute || !data.value) return undefined;
  const { attribute, value } = data;
  const rgb = parseRgb(value);
  const percent = opacityPercent(rgb?.[3]);
  const mix = (variable: string) => `color-mix(in srgb, ${variable} ${percent}, transparent)`;
  const variable = percent
    ? `${mix("var(--color-<name>)")}, where --color-<name> is an opaque theme variable with the same color`
    : "a theme variable with the same color, declaring --color-<name> in the theme stylesheet if none exists";
  const twins = rgb
    ? (evidence?.paints ?? []).filter((paint) => {
        if (offset >= paint.start && offset < paint.end) return false;
        const other = parseRgb(paint.value);
        return other && samePaint(rgb, other);
      })
    : [];
  const lines = [...new Set(twins.map((paint) => lineAt(ctx.file.text, paint.start + bomOffset)))];
  const shared = lines.length
    ? ` Use the same variable for the other paint attributes set to ${value} on line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}, so they stay matched.`
    : "";
  const multicolor =
    evidence &&
    [...evidence.values].some((other) => {
      if (other.toLowerCase() === value.toLowerCase()) return false;
      const otherRgb = parseRgb(other);
      return !rgb || !otherRgb || !samePaint(rgb, otherRgb);
    });
  if (evidence?.values.size && !evidence.unknown && !multicolor && !percent)
    return `Use currentColor with a text color class, or ${variable}.${shared}`;
  const reason = evidence?.unknown
    ? " Doctor could not establish that the <svg> paints a single color, so change only this paint."
    : multicolor
      ? " The <svg> paints several colors, so currentColor would give its shapes the same color."
      : "";
  return `Replace ${attribute}="${value}" on this shape with ${variable}.${shared}${reason}`;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (
    let index = text.indexOf("\n");
    index !== -1 && index < offset;
    index = text.indexOf("\n", index + 1)
  )
    line++;
  return line;
}

type SvgPaint = SourceSpan & { value: string };
interface SvgPaintEvidence {
  paints: SvgPaint[];
  values: Set<string>;
  unknown: boolean;
}
const svgPaintCache = new WeakMap<object, SvgPaintEvidence>();
const fillableSvgTag = /^(?:circle|ellipse|path|polygon|polyline|rect|text|textpath|tspan)$/i;
const svgContainerTag =
  /^(?:svg|g|a|switch|line|defs|mask|clippath|title|desc|metadata|lineargradient|radialgradient|stop)$/i;

function svgPaintsOf(
  node: AnyNode,
  visitorKeys: SourceCode["visitorKeys"],
): SvgPaintEvidence | undefined {
  const tag = (element: AnyNode): string | undefined => {
    if (element.type === "VElement") return element.name;
    if (element.type === "JSXElement" && element.openingElement?.name?.type === "JSXIdentifier")
      return element.openingElement.name.name;
    return undefined;
  };
  let svg: AnyNode;
  for (let parent = node?.parent; parent; parent = parent.parent) {
    if (tag(parent) === "svg") svg = parent;
  }
  if (!svg) return undefined;
  const cached = svgPaintCache.get(svg);
  if (cached) return cached;
  const evidence: SvgPaintEvidence = { paints: [], values: new Set(), unknown: false };
  const addPaint = (value: string) => {
    if (!noPaint.test(value) && parseRgb(value)?.[3] !== 0) evidence.values.add(value);
  };
  const visit = (child: AnyNode, inheritedFill: string): void => {
    if (!child) return;
    const element = tag(child);
    if (element === "mask") return;
    let fill = inheritedFill;
    if (child.type === "VElement" || child.type === "JSXElement") {
      if (!element || (!fillableSvgTag.test(element) && !svgContainerTag.test(element)))
        evidence.unknown = true;
      const attrs: AnyNode[] = (child.startTag ?? child.openingElement).attributes;
      for (const attr of attrs) {
        const name = attr.directive
          ? attr.key.name.name === "bind" && attr.key.argument?.type === "VIdentifier"
            ? attr.key.argument.name
            : undefined
          : (attr.name?.name ?? attr.key?.name);
        if (typeof name !== "string") {
          if (attr.type === "JSXSpreadAttribute" || attr.key?.name?.name === "bind")
            evidence.unknown = true;
          continue;
        }
        if (/^(?:style|class|classname)$/i.test(name)) evidence.unknown = true;
        if (!svgPaint.test(name)) continue;
        const literal = attr.value?.expression ?? attr.value;
        const staticValue =
          literal?.type === "TemplateLiteral" && !literal.expressions.length
            ? literal.quasis[0].value.cooked
            : literal?.value;
        const value = typeof staticValue === "string" ? staticValue.trim() : undefined;
        if (!value || /^(?:url\(|var\(|initial$|unset$|revert)/i.test(value)) {
          evidence.unknown = true;
          continue;
        }
        if (value.toLowerCase() === "inherit") continue;
        if (name.toLowerCase() === "fill") fill = value;
        else addPaint(value);
        if (!noPaint.test(value) && parseRgb(value)?.[3] !== 0)
          evidence.paints.push({ start: attr.range[0], end: attr.range[1], value });
      }
      if (element && fillableSvgTag.test(element)) addPaint(fill);
      for (const nested of child.children ?? []) visit(nested, fill);
      return;
    }
    if (child.type === "JSXExpressionContainer" || child.type === "VExpressionContainer")
      evidence.unknown = true;
    const keys = visitorKeys[child.type] ?? [];
    for (const key of keys) {
      const children = child[key];
      if (Array.isArray(children)) for (const nested of children) visit(nested, fill);
      else visit(children, fill);
    }
  };
  visit(svg, "black");
  svgPaintCache.set(svg, evidence);
  return evidence;
}

interface SourceSpan {
  start: number;
  end: number;
}

interface SvgGradient extends SourceSpan {
  /** The id as call sites spell it inside `url(#...)`, such as `fade` or `${id}-fade`. */
  id: string;
}

const gradientTags = new Set(["linearGradient", "radialGradient"]);
const paintAttribute = /^(?:fill|stroke|style|(?:xlink:?)?href)$/i;
const fragmentUrl = /^\s*url\(\s*(['"]?)#(.+?)\1\s*\)\s*$/i;

/**
 * The source spans of `<mask>` elements in the file's Vue template or JSX, and of gradients that
 * only masks reference, since a mask reads luminance and never paints those colors.
 */
function svgMasks(ctx: RuleContext): SourceSpan[] {
  const text = ctx.file.text;
  if (!text.includes("<mask")) return [];
  const masks: SourceSpan[] = [];
  const gradients: SvgGradient[] = [];
  const references: (SourceSpan & { name: string; value: string; id?: string })[] = [];
  let ambiguous = false;
  const attribute = (
    name: string,
    source: string | undefined,
    bound: boolean,
    span: SourceSpan,
  ) => {
    if (name === "id" || !source) return;
    const value = bound ? /^`([^`\\]*)`$/.exec(source.trim())?.[1] : source;
    if (value === undefined) {
      ambiguous ||= paintAttribute.test(name);
      return;
    }
    if (/^(?:xlink:?)?href$/i.test(name) && value.includes("#")) ambiguous = true;
    if (paintAttribute.test(name) && /[\\%]/.test(value) && /url|\\/i.test(value)) ambiguous = true;
    if (value.includes("#"))
      references.push({ name, value, id: fragmentUrl.exec(value)?.[2], ...span });
  };
  const template = ctx.file.sfc?.getTemplateAst();
  if (template) {
    walkTemplate(template, (node) => {
      if (node.type !== TemplateNodeType.ELEMENT) return;
      const span = { start: node.loc.start.offset, end: node.loc.end.offset };
      if (node.ns === 1 && node.tag === "mask") masks.push(span);
      let id: string | undefined;
      for (const prop of node.props) {
        const range = { start: prop.loc.start.offset, end: prop.loc.end.offset };
        if (prop.type === TemplateNodeType.ATTRIBUTE) {
          if (prop.name === "id") id = prop.value?.content;
          attribute(prop.name, prop.value?.content, false, range);
        } else if (prop.type === TemplateNodeType.DIRECTIVE && prop.name === "bind") {
          if (!prop.arg?.isStatic) ambiguous = true;
          else {
            if (prop.arg.content === "id") id = boundId(prop.exp?.content);
            attribute(prop.arg.content, prop.exp?.content, true, range);
          }
        } else if (prop.type === TemplateNodeType.DIRECTIVE && prop.name === "html") {
          ambiguous = true;
        }
      }
      if (id && node.ns === 1 && gradientTags.has(node.tag)) gradients.push({ id, ...span });
    });
  } else {
    type Node = {
      type?: string;
      start?: number;
      end?: number;
      openingElement?: {
        name?: { type?: string; name?: string };
        attributes?: {
          type?: string;
          start: number;
          end: number;
          name?: { name?: string; namespace?: { name: string } };
          value?: { type?: string; value?: unknown; expression?: { start: number; end: number } };
        }[];
      };
    };
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child);
        return;
      }
      const element = node as Node;
      const name =
        element.type === "JSXElement" && element.openingElement?.name?.type === "JSXIdentifier"
          ? element.openingElement.name.name
          : undefined;
      if (name === "mask") masks.push({ start: element.start!, end: element.end! });
      if (element.type === "JSXElement") {
        let id: string | undefined;
        for (const prop of element.openingElement?.attributes ?? []) {
          const propName = prop.name?.namespace?.name === "xlink" ? "xlink:href" : prop.name?.name;
          if (!propName || propName === "dangerouslySetInnerHTML") {
            ambiguous = true;
            continue;
          }
          const expression = prop.value?.expression;
          const source = expression
            ? text.slice(expression.start, expression.end)
            : typeof prop.value?.value === "string"
              ? prop.value.value
              : undefined;
          if (propName === "id") id = expression ? boundId(source) : source;
          attribute(propName, source, !!expression, { start: prop.start, end: prop.end });
        }
        if (id && name && gradientTags.has(name))
          gradients.push({ id, start: element.start!, end: element.end! });
      }
      for (const [key, value] of Object.entries(node))
        if (key !== "parent" && value && typeof value === "object") visit(value);
    };
    visit(ctx.file.scriptAst);
  }
  if (ambiguous || !masks.length || /<style[\s>]/i.test(text)) return masks;
  const maskGradients: SourceSpan[] = [];
  for (const gradient of gradients) {
    const fragment = `#${gradient.id}`;
    const uses = references.filter((reference) => reference.value.includes(fragment));
    if (
      !uses.length ||
      uses.some(
        (reference) =>
          reference.id !== gradient.id ||
          !/^(?:fill|stroke)$/.test(reference.name) ||
          !masks.some((mask) => reference.start >= mask.start && reference.end <= mask.end),
      )
    )
      continue;
    let unaccounted = false;
    for (let at = text.indexOf(fragment); at !== -1; at = text.indexOf(fragment, at + 1)) {
      if (uses.some((use) => at >= use.start && at + fragment.length <= use.end)) continue;
      unaccounted = true;
      break;
    }
    if (!unaccounted) maskGradients.push(gradient);
  }
  return [...masks, ...maskGradients];
}

/** A bound id as `url(#...)` spells it: the body of a template literal, or `${expression}`. */
function boundId(expression: string | undefined): string | undefined {
  const source = expression?.trim();
  if (!source) return undefined;
  if (/^`[^`]*`$/.test(source)) return source.slice(1, -1);
  return /^[\w$.]+$/.test(source) ? `\${${source}}` : undefined;
}

function isCustomArbitraryUtility(token: string, tailwindMajor: number | undefined): boolean {
  const match = /(?:^|:)!?(content|grid-cols|grid-rows|transition)-\[(.*)\]!?$/.exec(token);
  if (!match) return false;
  const [, utility, value = ""] = match;
  if (utility === "content") return true;
  if (utility === "transition") {
    const properties = value
      .split(",")
      .map((property) => property.replace(/^_+|_+$/g, ""))
      .map((property) => (property.startsWith("--") ? property : property.toLowerCase()));
    if (!properties.every((property) => /^(?:--[\w-]+|-?[a-z][\w-]*)$/i.test(property)))
      return false;
    // `transition-duration` and the other transition lists pair with these entries by index.
    const list = properties.join(" ");
    if (list === "transform") return tailwindMajor === 4;
    if (list === "none") return tailwindMajor !== 3;
    return !namedTransitionLists.includes(list);
  }
  let tracks = value;
  while (/\([^()]*\)/.test(tracks)) tracks = tracks.replace(/\([^()]*\)/g, "");
  return /^.+_.+$/.test(tracks) && !/^(?:subgrid|none)_/i.test(tracks) && !/[()[\]\\]/.test(tracks);
}

// `text-[var(--ui-text-muted)]` reads a theme variable, so nothing in it sits off the scale or palette.
function isThemeVariableUtility(token: string): boolean {
  const base = baseUtility(token);
  const withoutVariables = base.replace(/\[(?:[\w-]+:)?var\(--[\w-]+\)\]/g, "");
  return withoutVariables !== base && !/[[\]]/.test(withoutVariables);
}

const themeVariable = /^var\(\s*--[\w-]+\s*\)$/i;

function isThemeVariableStyle(node: ReportDescriptor["node"], property: string): boolean {
  let text: string;
  if (node?.type === "TemplateLiteral") {
    const quasis = node.quasis?.map(({ value }) => value.cooked);
    if (quasis?.length === 2)
      return (
        /^var\(\s*$/i.test(quasis[0]?.trimStart() ?? "") &&
        /^\s*\)$/.test(quasis[1]?.trimEnd() ?? "")
      );
    if (quasis?.length !== 1 || typeof quasis[0] !== "string") return false;
    text = quasis[0];
  } else if (
    (node?.type === "Literal" || node?.type === "VLiteral") &&
    typeof node.value === "string"
  ) {
    text = node.value;
  } else return false;

  if (themeVariable.test(text.trim())) return true;
  if (node.parent?.type === "Property" || !text.includes(":") || !/var\(/i.test(text)) return false;
  try {
    const declarations = parseCss(text).nodes.filter(
      (entry): entry is Declaration =>
        entry.type === "decl" && entry.prop.toLowerCase() === property.toLowerCase(),
    );
    return declarations.length === 1 && themeVariable.test(declarations[0]!.value.trim());
  } catch {
    return false;
  }
}

const colorTransition =
  "color background-color border-color outline-color text-decoration-color fill stroke " +
  "--tw-gradient-from --tw-gradient-via --tw-gradient-to";
const transformTransition = "transform translate scale rotate";
// The property lists Tailwind's named `transition-*` utilities emit, in their order.
const namedTransitionLists = [
  "all",
  "opacity",
  "box-shadow",
  `${colorTransition} opacity box-shadow ${transformTransition} filter -webkit-backdrop-filter ` +
    "backdrop-filter display content-visibility overlay pointer-events",
  colorTransition,
  transformTransition,
];

function hasVocabularyPolicy(options: unknown): boolean {
  return (
    typeof options === "object" &&
    options !== null &&
    ("allow" in options || "deny" in options || "contracts" in options)
  );
}

function restyleLayoutBaseline(
  options: unknown,
): ((component: string) => RecordedReport["baselineRestylePolicy"]) | undefined {
  const config = options as { allow?: string[]; contracts?: { pattern: string }[] } | undefined;
  const baseline = config?.allow === undefined ? "default" : "configured";
  let patterns: RegExp[];
  try {
    patterns = (config?.contracts ?? []).map(({ pattern }) => new RegExp(pattern));
  } catch {
    return undefined;
  }
  return (component: string) =>
    patterns.some((pattern) => pattern.test(component)) ? undefined : baseline;
}

function unwrapRuleOptions(options: unknown): { ruleOptions: unknown; settings: unknown } {
  // Doctor config may wrap the upstream options as `{ options, settings }`, or pass them directly.
  const wrapped =
    typeof options === "object" &&
    options !== null &&
    ("options" in options || "settings" in options);
  const settings = wrapped ? (options as any).settings : undefined;
  const ruleOptions = wrapped ? (options as any).options : options;
  return { ruleOptions, settings };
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
    const value = (settings as Record<string, unknown> | null | undefined)?.[key];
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
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return `unserializable:${++unserializableKeys}`;
  }
}

function lintRange(source: string, message: Linter.LintMessage, bomOffset: number) {
  let offset = bomOffset;
  for (let line = 1; line < message.line; line++) offset = source.indexOf("\n", offset) + 1;
  const start = Math.max(0, offset + message.column - 1);
  const end = message.endLine
    ? (() => {
        let endOffset = bomOffset;
        for (let line = 1; line < message.endLine; line++)
          endOffset = source.indexOf("\n", endOffset) + 1;
        return endOffset + message.endColumn! - 1;
      })()
    : start;
  return {
    start,
    end,
    line: message.line,
    column: message.column + (message.line === 1 ? bomOffset : 0),
  };
}
