import { join } from "pathe";
import { minVersion, validRange } from "semver";
import type { RuleContext } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { ownerRoot } from "./inventory.js";

/** How Doctor reads an arbitrary value against the project's scale, when it differs from @shadcn/lint. */
export type ScaleReading =
  | { messageId: "arbitraryValueWithScale"; replacement: string }
  | { messageId: "arbitraryValueNearScale"; suggestions: string }
  | { messageId: "arbitraryValue" };

/**
 * @shadcn/lint reads the scale of Tailwind v4, where every quarter step exists. Tailwind v3 has a
 * fixed list of steps, and both versions name some percentages and scale factors that @shadcn/lint
 * leaves as one-off values.
 */
export function readScale(
  ctx: RuleContext,
  messageId: string | undefined,
  data: Record<string, unknown>,
): ScaleReading | undefined {
  const className = data.className;
  if (typeof className !== "string") return undefined;
  const v3 = tailwindMajor(ctx) === 3;
  if (messageId === "arbitraryValueWithScale" && v3) {
    const replacement = data.replacement;
    return typeof replacement === "string" ? v3Spacing(ctx, className, replacement) : undefined;
  }
  if (messageId !== "arbitraryValue") return undefined;
  const replacement = namedEquivalent(className, v3);
  return replacement ? { messageId: "arbitraryValueWithScale", replacement } : undefined;
}

function tailwindMajor(ctx: RuleContext): number | undefined {
  const root = ownerRoot(ctx);
  const packages = projectWorkspacePackages(ctx.project);
  for (const owner of [
    packages.find((item) => item.root === root),
    packages.find((item) => item.root === "."),
  ]) {
    const deps = owner?.packages ?? {};
    const tailwind = major(deps.tailwindcss);
    if (tailwind) return tailwind;
    const module = major(deps["@nuxtjs/tailwindcss"]);
    if (module) return module < 7 ? 3 : 4;
    const ui = major(deps["@nuxt/ui"]) ?? major(deps["@nuxt/ui-pro"]);
    if (ui) return ui < 3 ? 3 : 4;
  }
  return undefined;
}

function major(range: string | undefined): number | undefined {
  if (!range || !validRange(range)) return undefined;
  return minVersion(range)?.major;
}

// Tailwind v3's default spacing keys, in px.
const v3SpacingSteps = new Map<string, number>([
  ["0", 0],
  ["px", 1],
  ...[0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32, 36, 40]
    .concat([44, 48, 52, 56, 60, 64, 72, 80, 96])
    .map((step) => [String(step), step * 4] as [string, number]),
]);
const v3LeadingSteps = new Map(
  [3, 4, 5, 6, 7, 8, 9, 10].map((step) => [String(step), step * 4] as [string, number]),
);

// The v3 theme key each spacing utility reads, which a config can extend or replace.
const v3ThemeKeys: [RegExp, string][] = [
  [/^scroll-m/, "scrollMargin"],
  [/^scroll-p/, "scrollPadding"],
  [/^(?:m[xytrblse]?)$/, "margin"],
  [/^(?:p[xytrblse]?)$/, "padding"],
  [/^w$/, "width"],
  [/^h$/, "height"],
  [/^max-h$/, "maxHeight"],
  [/^size$/, "size"],
  [/^(?:inset(?:-[xy])?|top|right|bottom|left|start|end)$/, "inset"],
  [/^translate-[xy]$/, "translate"],
  [/^basis$/, "flexBasis"],
  [/^indent$/, "textIndent"],
  [/^gap(?:-[xy])?$/, "gap"],
  [/^space-[xy]$/, "space"],
  [/^leading$/, "lineHeight"],
];

function v3Spacing(
  ctx: RuleContext,
  className: string,
  replacement: string,
): ScaleReading | undefined {
  const parts = /^(.*?)(!?)(-?)([a-z]+(?:-[a-z]+)*)-\[(\d+(?:\.\d+)?)px\](!?)$/.exec(className);
  const step = /-([\d.]+)!?$/.exec(replacement)?.[1];
  if (!parts || !step) return { messageId: "arbitraryValue" };
  const [, variants, leading, negative, utility, value, trailing] = parts;
  const key = v3ThemeKeys.find(([pattern]) => pattern.test(utility!))?.[1];
  // min-w, min-h and max-w only read the spacing scale from v3.4 on.
  if (!key || customizesTheme(ctx, key)) return { messageId: "arbitraryValue" };
  const steps = key === "lineHeight" ? v3LeadingSteps : v3SpacingSteps;
  if (steps.has(step)) return undefined;
  const px = Number(value);
  const toClass = (name: string) => `${variants}${leading}${negative}${utility}-${name}${trailing}`;
  const exact = [...steps].find(([, stepPx]) => stepPx === px);
  if (exact) return { messageId: "arbitraryValueWithScale", replacement: toClass(exact[0]) };
  const suggestions = [...steps]
    .toSorted(([, a], [, b]) => Math.abs(a - px) - Math.abs(b - px) || a - b)
    .slice(0, 2)
    .map(([name, stepPx]) => `${toClass(name)} (${stepPx}px)`)
    .join(", ");
  return { messageId: "arbitraryValueNearScale", suggestions };
}

const configFiles = ["tailwind.config", "nuxt.config"].flatMap((name) =>
  ["js", "cjs", "mjs", "ts", "cts", "mts"].map((extension) => `${name}.${extension}`),
);

/** Whether a Tailwind config may change the v3 steps `key` reads. Doctor never runs the config. */
function customizesTheme(ctx: RuleContext, key: string): boolean {
  const pattern = new RegExp(`\\b(?:spacing|presets|${key})\\b`);
  const roots = new Set([join(ctx.project.root, ownerRoot(ctx)), ctx.project.root]);
  return [...roots].some((root) =>
    configFiles.some((file) => pattern.test(ctx.fs.readText(join(root, file)) ?? "")),
  );
}

const fractions = new Map([
  [50, "1/2"],
  [25, "1/4"],
  [75, "3/4"],
  [100, "full"],
]);
const thirds = new Map([
  [100 / 3, "1/3"],
  [200 / 3, "2/3"],
]);
// Utilities that name these fractions in both Tailwind v3 and v4.
const fractionUtilities = /^(?:inset(?:-[xy])?|top|right|bottom|left|translate-[xy]|w|h|basis)$/;
const signedUtilities = /^(?:inset(?:-[xy])?|top|right|bottom|left|translate-[xy])$/;
const v3ScaleSteps = new Set([0, 50, 75, 90, 95, 100, 105, 110, 125, 150]);

/** The named class that sets exactly the same value as `className`, such as `top-1/2` for `top-[50%]`. */
function namedEquivalent(className: string, v3: boolean): string | undefined {
  const parts = /^(.*?)(!?)(-?)([a-z]+(?:-[a-z]+)*)-\[([^\]]+)\](!?)$/.exec(className);
  if (!parts) return undefined;
  const [, variants, leading, outerSign, utility, inner, trailing] = parts;
  const named = (sign: string, name: string) =>
    `${variants}${leading}${sign}${utility}-${name}${trailing}`;
  const percent = /^(-?)(\d+(?:\.\d+)?)%$/.exec(inner!);
  if (percent && fractionUtilities.test(utility!)) {
    const negative = (outerSign === "-") !== (percent[1] === "-");
    if (negative && !signedUtilities.test(utility!)) return undefined;
    const value = Number(percent[2]);
    const name =
      fractions.get(value) ?? [...thirds].find(([third]) => Math.abs(third - value) < 0.001)?.[1];
    return name && value ? named(negative ? "-" : "", name) : undefined;
  }
  const factor = /^(\d*\.?\d+)$/.exec(inner!);
  if (factor && !outerSign && /^scale(?:-[xy])?$/.test(utility!)) {
    const step = Math.round(Number(factor[1]) * 100);
    if (Math.abs(step - Number(factor[1]) * 100) > 1e-9) return undefined;
    return !v3 || v3ScaleSteps.has(step) ? named("", String(step)) : undefined;
  }
  return undefined;
}
