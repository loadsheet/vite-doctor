import {
  codeForRuleId,
  type Confidence,
  createRule,
  diagnosticForCode,
  type DoctorRule,
  type RuleContext,
} from "../../../core/index.js";
import type { Linter } from "eslint";
import type { DoctorDiagnosticHandle } from "../../../core/diagnostics.js";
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
import { isNuxtUiColorClass, isNuxtUiStyle, nuxtUiColors, nuxtUiColorUtility } from "./nuxt-ui.js";
import { packageLayers, type PackageLayers } from "./layers.js";
import { parseRgb, samePaint } from "./paint.js";
import { recordedReports, type RecordedReport } from "./report-recording.js";
import { addEvidenceGap, lintRange, lintShadcnRule, loadShadcnLint } from "./shadcn-lint.js";
import { styleBlockColors, type StyleColor } from "./style-blocks.js";
import { baseUtility, colorUtility, splitVariants } from "./tailwind.js";
import { attributeFix, opacityPercent, svgMasks, type SourceSpan } from "./svg-paint.js";

// Upstream ESLint rule names keep the `shadcn/` plugin key, so `eslint-disable shadcn/...` comments still apply.
const ruleName = (id: string) => `shadcn/${id.slice("design-system/".length)}`;

// Nuxt UI tokens are real classes, so only Rules about unknown or undeclared tokens accept them.
const nuxtUiTokenRules = new Set(["no-raw-colors", "no-unknown-classes"]);

interface DesignSystemRuleOptions {
  id: string;
  title: string;
  description: string;
  rule: string;
  docsUrl: string;
  severity?: "error" | "warn" | "info";
  confidence: Confidence;
  /** Also reports color literals in Vue SFC `<style>` blocks. */
  styleBlocks?: boolean;
}

/** What one file's run of a design-system Rule reads to filter and report its findings. */
interface FileRun {
  ctx: RuleContext;
  options: DesignSystemRuleOptions;
  diagnostic: DoctorDiagnosticHandle;
  templates: Record<string, string>;
  bomOffset: number;
  nuxtUi: ReturnType<typeof nuxtUiColors>;
  classEvidence: ReadonlySet<string> | null | undefined;
  /** A mask's colors set its luminance, which is never painted. */
  masks: SourceSpan[];
  layers: PackageLayers | undefined;
  semanticColors: ReadonlySet<string>;
  version: ReturnType<typeof tailwindVersion>;
}

export function createDesignSystemRule(options: DesignSystemRuleOptions): DoctorRule {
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
      const run = await fileRun(ctx, options, nuxtUi, linted.length > 0);
      if (run.classEvidence === null) {
        addEvidenceGap(
          ctx,
          "Doctor could not confirm the Slidev deck entrypoints from package scripts, so it did not check for unknown classes.",
        );
        return;
      }
      const read =
        options.rule === "no-arbitrary-values"
          ? linted.map((message) => rescaled(ctx, run.version, message, run.templates))
          : linted;
      const messages = read.filter((message) => keepsFinding(run, message));
      for (const color of styleColors) reportStyleColor(run, color, styleColors);
      for (const message of messages) reportFinding(run, message);
    },
  });
}

async function fileRun(
  ctx: RuleContext,
  options: DesignSystemRuleOptions,
  nuxtUi: ReturnType<typeof nuxtUiColors>,
  linted: boolean,
): Promise<FileRun> {
  const classEvidence =
    options.rule === "no-unknown-classes" && linted ? await projectClassEvidence(ctx) : undefined;
  const code = codeForRuleId(diagnosticCodesByRuleId, options.id);
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!code || !diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId: options.id });
  const lint = await loadShadcnLint();
  const rawColors = options.rule === "no-raw-colors";
  const masks = rawColors ? svgMasks(ctx) : [];
  const layers = rawColors ? packageLayers(ctx) : undefined;
  return {
    ctx,
    options,
    diagnostic,
    templates: lint.templates[options.rule] ?? {},
    bomOffset: ctx.file.text.startsWith("\uFEFF") ? 1 : 0,
    nuxtUi,
    classEvidence,
    masks,
    layers,
    semanticColors: rawColors
      ? new Set([...(lint.colorTokensFor(ctx.file.path) ?? []), ...(layers?.colors ?? [])])
      : new Set<string>(),
    version: options.rule === "no-arbitrary-values" ? tailwindVersion(ctx) : undefined,
  };
}

function keepsFinding(run: FileRun, message: Linter.LintMessage): boolean {
  const { ctx, options, layers, version } = run;
  if (run.masks.length) {
    const { start } = lintRange(ctx.file.text, message, run.bomOffset);
    if (run.masks.some((mask) => start >= mask.start && start < mask.end)) return false;
  }
  const report = recordedReports.get(message);
  if (report?.styleCall && isNuxtUiStyle(ctx, report.styleCall)) return false;
  const className = (report?.data ?? findingData(message, run.templates)?.data)?.className;
  if (typeof className !== "string" || !className) return true;
  if (run.classEvidence?.has(className)) return false;
  if (layers && undeclaredIds.has(message.messageId ?? "") && layers.declares(className))
    return false;
  if (
    report?.defaultArbitraryPolicy &&
    (isCustomArbitraryUtility(className, version?.major) || isThemeVariableUtility(className))
  )
    return false;
  // Nuxt UI generates its color tokens at build time, where @shadcn/lint cannot read them.
  return (
    !run.nuxtUi || !nuxtUiTokenRules.has(options.rule) || !isNuxtUiColorClass(className, run.nuxtUi)
  );
}

function reportStyleColor(run: FileRun, color: StyleColor, styleColors: readonly StyleColor[]) {
  const { ctx } = run;
  ctx.report(
    run.diagnostic({
      why: `The <style> block hardcodes the color ${color.text} in "${color.property}". ${fixedColorConsequence}`,
      fix: styleColorFix(color, styleColors),
    }),
    {
      ruleId: run.options.id,
      severity: ctx.severity,
      category: "ui",
      file: ctx.file.path,
      range: ctx.helpers.rangeFromOffsets(ctx.file.path, ctx.file.text, color.start, color.end),
      // A theme can also switch through selectors or variants this scan does not know.
      confidence: "heuristic-medium",
      fix: null,
      tags: ["design-system", "vue-style-block"],
    },
  );
}

function reportFinding(run: FileRun, message: Linter.LintMessage) {
  const { ctx, options, templates, bomOffset } = run;
  const report = recordedReports.get(message);
  const partial =
    run.layers?.unread.length && undeclaredIds.has(message.messageId ?? "")
      ? run.layers.unread
      : undefined;
  const suggested =
    options.rule === "no-unknown-classes" &&
    suggestsZeroLineHeight(report?.data.className, report?.data.suggestion)
      ? undefined
      : message.suggestions?.[0];
  const editable =
    !partial &&
    suggested &&
    preservesSource(ctx, suggested.fix.range[0] + bomOffset, suggested.fix.range[1] + bomOffset);
  const copy = designSystemCopy(options.rule, message, templates, options.docsUrl, report, {
    unreadLayers: partial,
    darkMode: darkModeOf(report, run.semanticColors, run.nuxtUi),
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
  ctx.report(run.diagnostic(copy), {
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
    // splitVariants always ends with the base utility, so pop has a value.
    const base = variants.pop()!.replace(/^!|!$/g, "");
    const match = paletteColorClass.exec(base);
    const value = match?.[2];
    const semanticBase = base.replace(/\/[\w.%[\]]+$/, "");
    const utility =
      value && (!value.startsWith("[") || arbitraryColor.test(value.slice(1, -1)))
        ? match[1]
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
