import { join } from "pathe";
import { minVersion, satisfies, subset, validRange } from "semver";
import type { RuleContext } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { ownerRoot } from "./inventory.js";

/** How Doctor reads an arbitrary value against the project's scale, when it differs from @shadcn/lint. */
export type ScaleReading =
  | { messageId: "arbitraryValueWithScale"; replacement: string; scaleBasis?: string }
  | { messageId: "arbitraryValueNearScale"; suggestions: string; scaleBasis?: string }
  | { messageId: "arbitraryValue" };

/**
 * @shadcn/lint reads the scale of Tailwind v4, where every quarter step exists. Tailwind v3 has a
 * fixed list of steps, and both versions name some percentages and scale factors that @shadcn/lint
 * leaves as one-off values.
 */
export function readScale(
  ctx: RuleContext,
  version: TailwindVersion | undefined,
  messageId: string | undefined,
  data: Record<string, unknown>,
): ScaleReading | undefined {
  const className = data.className;
  const scaleComparison =
    messageId === "arbitraryValueWithScale" || messageId === "arbitraryValueNearScale";
  if (typeof className !== "string" || (!scaleComparison && messageId !== "arbitraryValue"))
    return undefined;
  const generic = { messageId: "arbitraryValue" } as const;
  if (!version) return scaleComparison ? generic : undefined;
  if (version.major === 3) {
    const spacing = v3Spacing(ctx, className, version.minor);
    if (spacing) return spacing;
  }
  if (scaleComparison) {
    const utility = arbitraryParts.exec(className)?.[4] ?? "";
    const key = themeKey(utility) ?? (/^text$/.test(utility) ? "fontSize" : "borderRadius");
    return version.major === 3 || customizesTheme(ctx, key) ? generic : undefined;
  }
  const replacement = namedCandidate(ctx, className, version.major);
  return replacement ? { messageId: "arbitraryValueWithScale", replacement } : undefined;
}

type TailwindVersion = { major: 3 | 4; minor: number };

export function tailwindVersion(ctx: RuleContext): TailwindVersion | undefined {
  const root = ownerRoot(ctx);
  const packages = projectWorkspacePackages(ctx.project);
  for (const dir of new Set([root, "."])) {
    const deps = packages.find((item) => item.root === dir)?.packages ?? {};
    if ("tailwindcss" in deps) {
      const version = rangeInMajor(deps.tailwindcss);
      if (version?.major !== 3 && version?.major !== 4) return undefined;
      return { major: version.major, minor: version.minor };
    }
    for (const [name, firstV4] of [
      ["@nuxtjs/tailwindcss", 7],
      ["@nuxt/ui", 3],
      ["@nuxt/ui-pro", 3],
    ] as const) {
      if (!(name in deps)) continue;
      const version = rangeInMajor(deps[name]);
      if (!version) return undefined;
      return { major: version.major < firstV4 ? 3 : 4, minor: 0 };
    }
  }
  return undefined;
}

function rangeInMajor(range: string | undefined) {
  if (!range || !validRange(range)) return undefined;
  const minimum = minVersion(range);
  return minimum &&
    !minimum.prerelease.length &&
    satisfies(minimum, range) &&
    subset(range, `${minimum.major}.x`)
    ? minimum
    : undefined;
}

// Tailwind v3's default spacing keys, in px.
const v3SpacingSteps = new Map<string, number>([
  ["0", 0],
  ["px", 1],
  ...[0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 20, 24, 28, 32, 36, 40]
    .concat([44, 48, 52, 56, 60, 64, 72, 80, 96])
    .map((step): [string, number] => [String(step), step * 4]),
]);
const v3LeadingSteps = new Map(
  [3, 4, 5, 6, 7, 8, 9, 10].map((step): [string, number] => [String(step), step * 4]),
);

// The v3 theme key each spacing utility reads, which a config can extend or replace.
const v3ThemeKeys: [RegExp, string][] = [
  [/^scroll-m[xytrblse]?$/, "scrollMargin"],
  [/^scroll-p[xytrblse]?$/, "scrollPadding"],
  [/^(?:m[xytrblse]?)$/, "margin"],
  [/^(?:p[xytrblse]?)$/, "padding"],
  [/^w$/, "width"],
  [/^h$/, "height"],
  [/^min-w$/, "minWidth"],
  [/^max-w$/, "maxWidth"],
  [/^min-h$/, "minHeight"],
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

const arbitraryParts = /^(.*?)(!?)(-?)([a-z]+(?:-[a-z]+)*)-\[([^\]]+)\](!?)$/;
const themeKey = (utility: string) => v3ThemeKeys.find(([pattern]) => pattern.test(utility))?.[1];
const at16px = " (assuming a 16px root font size)";

function v3Spacing(ctx: RuleContext, className: string, minor: number): ScaleReading | undefined {
  const parts = arbitraryParts.exec(className);
  if (!parts || !/^\d+(?:\.\d+)?px$/.test(parts[5])) return undefined;
  const [, variants, leading, negative, utility, value, trailing] = parts;
  const key = themeKey(utility);
  if (!key) return undefined;
  if (
    (minor < 3 && /^(?:(?:scroll-)?[mp][se]|start|end)$/.test(utility)) ||
    (minor < 4 && /^(?:size|min-w|min-h|max-w)$/.test(utility)) ||
    (negative &&
      !/^(?:m|scroll-m|inset|top|right|bottom|left|start|end|translate-|space-|indent)/.test(
        utility,
      )) ||
    customizesTheme(ctx, key)
  )
    return { messageId: "arbitraryValue" };
  const steps = key === "lineHeight" ? v3LeadingSteps : v3SpacingSteps;
  const px = Number.parseFloat(value);
  const toClass = (name: string) => `${variants}${leading}${negative}${utility}-${name}${trailing}`;
  const exact = [...steps].find(([, stepPx]) => stepPx === px);
  if (exact)
    return {
      messageId: "arbitraryValueWithScale",
      replacement: toClass(exact[0]),
      scaleBasis: exact[0] === "px" || exact[0] === "0" ? "" : at16px,
    };
  const suggestions = [...steps]
    .toSorted(([, a], [, b]) => Math.abs(a - px) - Math.abs(b - px) || a - b)
    .slice(0, 2)
    .map(([name, stepPx]) => `${toClass(name)} (${negative ? -stepPx : stepPx}px)`)
    .join(", ");
  return { messageId: "arbitraryValueNearScale", suggestions, scaleBasis: at16px };
}

const configFiles = ["tailwind.config", "nuxt.config"].flatMap((name) =>
  ["js", "cjs", "mjs", "ts", "cts", "mts"].map((extension) => `${name}.${extension}`),
);

/** Whether a Tailwind config may change the v3 steps `key` reads. Doctor never runs the config. */
function customizesTheme(ctx: RuleContext, key: string): boolean {
  const pattern = new RegExp(`\\b(?:spacing|presets|corePlugins|${key})\\b`);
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
// Utilities that name these fractions in both Tailwind v3 and v4.
const fractionUtilities = /^(?:inset(?:-[xy])?|top|right|bottom|left|translate-[xy]|w|h|basis)$/;
const signedUtilities = /^(?:inset(?:-[xy])?|top|right|bottom|left|translate-[xy])$/;
const v3ScaleSteps = new Set([0, 50, 75, 90, 95, 100, 105, 110, 125, 150]);

function namedCandidate(ctx: RuleContext, className: string, major: 3 | 4): string | undefined {
  const parts = arbitraryParts.exec(className);
  if (!parts) return undefined;
  const [, variants, leading, outerSign, utility, inner, trailing] = parts;
  const named = (sign: string, name: string) =>
    `${variants}${leading}${sign}${utility}-${name}${trailing}`;
  const percent = /^(-?)(\d+(?:\.\d+)?)%$/.exec(inner);
  if (percent && fractionUtilities.test(utility)) {
    const negative = (outerSign === "-") !== (percent[1] === "-");
    if (negative && !signedUtilities.test(utility)) return undefined;
    const name = fractions.get(Number(percent[2]));
    // Every fraction utility has a v3 theme key, so `themeKey` finds one.
    return name && !customizesTheme(ctx, themeKey(utility)!)
      ? named(negative ? "-" : "", name)
      : undefined;
  }
  const factor = /^(\d*\.?\d+)$/.exec(inner);
  if (factor && !outerSign && (major === 3 ? /^scale(?:-[xy])?$/ : /^scale-[xy]$/).test(utility)) {
    const value = Number(factor[1]);
    const step = Math.round(value * 100);
    if (step / 100 !== value || customizesTheme(ctx, "scale")) return undefined;
    return major === 4 || v3ScaleSteps.has(step) ? named("", String(step)) : undefined;
  }
  return undefined;
}
