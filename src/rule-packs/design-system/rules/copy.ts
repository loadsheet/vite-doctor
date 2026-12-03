import type { Linter } from "eslint";
import { baseUtility } from "./tailwind.js";

// Template groups and upstream data can each be missing, so every key is optional.
type MessageData = Partial<Record<string, string>>;

interface FindingCopy {
  problem?: (data: MessageData) => string;
  /** What people using the app see or lose because of the finding. */
  consequence: string;
  /** The remedy, when the upstream message has none or only hints at it. Defaults to the upstream remedy. */
  fix?: (data: MessageData) => string | undefined;
}

/** Marks a messageId upstream uses only to describe a suggested edit. */
const suggestion = "suggestion";

export type MessageCopy = FindingCopy | typeof suggestion;

export const fixedColorConsequence =
  "The color stays the same when the theme or dark mode changes, so it can clash with the rest of the interface or lose contrast.";
const fixedColor: FindingCopy = { consequence: fixedColorConsequence };
const darkModePairConsequence =
  "The color switches for dark mode only through its hand-written dark: pair, and no theme change reaches it, so it can clash with the rest of the interface or lose contrast.";
const darkOnlyConsequence =
  "The color applies only in dark mode, and no theme change reaches it, so it can clash with the rest of the interface or lose contrast.";
const missingColor =
  "Tailwind generates no CSS for an undeclared color, so the element renders without it.";
const offScale =
  "The value differs from the compared scale steps, so adopting one of them can change the appearance.";
// No scale step was compared, so the value may well match one.
const bypassesTheme =
  "An arbitrary value bypasses the theme, so this element keeps it when the theme's tokens or scale change.";
const onScale =
  "A named utility is a candidate for this value, but it can use different units or set additional properties.";
const restyled =
  "The class overrides the component's own styles, so this instance looks different from the same component elsewhere in the app.";
const respaced =
  "The class overrides the component's own spacing, so this instance is sized differently from the same component elsewhere in the app.";
const relaidOut =
  "Layout classes on the component can fight the layout it sets itself, so this instance can render differently from the same component elsewhere in the app.";
const unknownClassCopy: FindingCopy = {
  problem: (d) =>
    `Doctor could not resolve "${d.className}" as a Tailwind utility or find a matching class selector.`,
  consequence: "A misspelled utility has no styling effect.",
  fix: (d) =>
    `Keep the class if it is an intentional hook. For styling, check the spelling or declare it with @utility in ${d.file}.`,
};

export function suggestsZeroLineHeight(className: unknown, replacement: unknown): boolean {
  return (
    typeof className === "string" &&
    /(?:^|:)!?leading-[a-z][a-z-]*!?$/.test(className) &&
    typeof replacement === "string" &&
    /(?:^|:)!?leading-0!?$/.test(replacement)
  );
}

// A size or padding class changes the component's own box, which nothing outside it can change.
function boxFix(d: MessageData): string | undefined {
  const base = baseUtility(d.className ?? "").replace(/^!|!$/g, "");
  const box =
    /^-?(?:size|(?:min-|max-)?(?:[wh]|inline|block))-/.test(base) ||
    /^\[(?:min-|max-)?(?:width|height|inline-size|block-size):/i.test(base)
      ? "size"
      : /^-?p(?:[xytrblse]|bs|be)?-/.test(base) ||
          /^\[padding(?:-(?:top|right|bottom|left|(?:inline|block)(?:-start|-end)?))?:/i.test(base)
        ? "padding"
        : undefined;
  if (!box) return undefined;
  const use = d.sizes ? `Use a size (${d.sizes}), or add one ${d.where}` : `Add a size ${d.where}`;
  const outside =
    box === "size"
      ? `a parent element cannot set the size of <${d.component}> itself`
      : `spacing outside <${d.component}> cannot change the padding inside it`;
  return `${use} if the design calls for this ${box}: ${outside}.`;
}

function baselineClosedLayout(policy: "default" | "configured"): FindingCopy {
  const reason =
    policy === "default"
      ? "no contract lists classes for it, and by default no-restyle allows none"
      : "the Rule's `allow` option allows no classes";
  return {
    problem: (d) => `"${d.className}" is not allowed on <${d.component}>: ${reason}.`,
    consequence: relaidOut,
    fix: (d) =>
      `${boxFix(d) ?? "Put layout classes on a parent element instead."} If callers are meant to set this on <${d.component}>, allow it in the Rule's \`allow\` option or a contract for <${d.component}>.`,
  };
}

// The value is a `var(--…)` reference, so it follows the theme and only the inline placement is left to report.
const inlineOverride =
  "An inline declaration overrides the element's classes, so hover, breakpoint, and dark-mode classes may not be able to change this property.";

const themeVariableStyle: FindingCopy = {
  consequence: `The value already comes from a theme variable. ${inlineOverride}`,
  fix: (d) =>
    `Move ${d.property} into a class that reads the same variable, so the element's classes and variants can still change it.`,
};

/**
 * Doctor's copy for every @shadcn/lint messageId, keyed by upstream Rule name. A Diagnostic's `why`
 * is the upstream problem sentence plus `consequence`; its `fix` is `fix(data)` or the upstream remedy.
 */
export const designSystemMessageCopy: Record<string, Record<string, MessageCopy>> = {
  "no-restyle": {
    appearanceClass: { consequence: restyled },
    appearanceClassWithVariants: { consequence: restyled },
    appearanceClassNoVariants: { consequence: restyled },
    appearanceClassViaWrapper: { consequence: restyled },
    deniedClass: {
      consequence: restyled,
      fix: (d) =>
        `Remove "${d.className}" from <${d.component}>, and use one of its variants for a different look.`,
    },
    layoutClass: { consequence: relaidOut, fix: boxFix },
    layoutClassClosed: { consequence: relaidOut, fix: boxFix },
    unclassifiedClass: {
      consequence:
        "If the class is misspelled, Tailwind generates no CSS for it and the intended style never appears.",
    },
    declaredClass: { consequence: restyled },
    spacingClassWithSizes: { consequence: respaced, fix: boxFix },
    spacingClassNoSizes: { consequence: respaced, fix: boxFix },
    spacingClassViaWrapperWithSizes: { consequence: respaced, fix: boxFix },
    spacingClassViaWrapperNoSizes: { consequence: respaced, fix: boxFix },
  },
  "no-raw-colors": {
    paletteClass: fixedColor,
    paletteClassNear: {
      ...fixedColor,
      fix: (d) =>
        `Replace "${d.className}" with ${nearest(d.suggestions, "theme token")}, or declare --color-<name> in ${d.file} for a new color.`,
    },
    paletteClassFar: fixedColor,
    paletteClassListed: fixedColor,
    undeclaredToken: { consequence: missingColor },
    undeclaredTokenTypo: {
      consequence: missingColor,
      fix: (d) => `Replace "${d.className}" with "${d.suggestion}".`,
    },
    rawColorAttribute: fixedColor,
    rawColorAttributeNear: fixedColor,
    useToken: suggestion,
  },
  "no-arbitrary-values": {
    arbitraryValue: { consequence: bypassesTheme },
    arbitraryValueWithScale: {
      consequence: onScale,
      fix: (d) =>
        `Consider "${d.replacement}"${d.scaleBasis ?? ""}; check the generated styles before replacing "${d.className}".`,
    },
    arbitraryValueNearScale: {
      consequence: offScale,
      fix: (d) =>
        `Replace "${d.className}" with ${nearest(d.suggestions, "scale value")}${d.scaleBasis ?? ""}.`,
    },
    arbitraryColorNear: {
      ...fixedColor,
      fix: (d) =>
        `Replace "${d.className}" with ${nearest(d.suggestions, "theme token")}, or declare --color-<name> in ${d.file} for a new color.`,
    },
    arbitraryColorFar: fixedColor,
    useScale: suggestion,
    useToken: suggestion,
  },
  "no-inline-styles": {
    inlineStyle: {
      consequence: inlineOverride,
    },
    dynamicStyle: {
      consequence:
        "Values computed at runtime are never checked against the theme, so an off-theme color or size can reach the page unnoticed.",
    },
    customPropColor: fixedColor,
    styleElement: {
      consequence:
        "Its rules live outside the theme, so they ignore theme and dark mode changes and can restyle components elsewhere on the page.",
    },
  },
  "require-static-classes": {
    dynamicClasses: {
      consequence:
        "Tailwind only generates CSS for class names written out in full, so a class assembled at runtime can render with no styles, and the other design-system Rules cannot check it.",
      fix: (d) =>
        `Pass complete class strings to <${d.component}> and choose between them in code, such as wide ? "w-full" : "w-auto".`,
    },
  },
  "no-unknown-classes": {
    unknownClass: unknownClassCopy,
    unknownClassSuggest: {
      ...unknownClassCopy,
      fix: (d) =>
        suggestsZeroLineHeight(d.className, d.suggestion)
          ? `Check the intended line height for "${d.className}" and remove it if the font size utility already sets the desired line height.`
          : `If "${d.className}" is a typo, replace it with "${d.suggestion}". Keep it if it is an intentional hook.`,
    },
    unknownVariant: { consequence: "The styles behind that variant never apply." },
    useSuggestion: suggestion,
  },
};

function nearest(list: string | undefined, noun: string): string {
  const items = (list ?? "").split(", ").map((item) => {
    const measured = noun === "scale value" && /^(.*)( \(-?[\d.]+px\))$/.exec(item);
    return measured ? `"${measured[1]}"${measured[2]}` : `"${item}"`;
  });
  return items.length === 1
    ? `${items[0]}, the nearest ${noun}`
    : `one of the nearest ${noun}s: ${items.join(", ")}`;
}

interface ParsedTemplate {
  problem: string;
  remedy: string;
  matcher: RegExp;
}

const placeholder = /\{\{\s*(\w+)\s*\}\}/g;
const parsedTemplates = new Map<string, ParsedTemplate>();

function parseTemplate(template: string): ParsedTemplate {
  let parsed = parsedTemplates.get(template);
  if (parsed) return parsed;
  const cut = template.search(/[.?] /);
  const names = new Set<string>();
  const pattern = template
    .split(/(\{\{\s*\w+\s*\}\})/)
    .map((part) => {
      const name = /^\{\{\s*(\w+)\s*\}\}$/.exec(part)?.[1];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (names.has(name)) return `\\k<${name}>`;
      names.add(name);
      return `(?<${name}>[\\s\\S]*?)`;
    })
    .join("");
  parsed = {
    problem: cut === -1 ? template : template.slice(0, cut + 1),
    remedy: cut === -1 ? "" : template.slice(cut + 2),
    matcher: new RegExp(`^${pattern}$`),
  };
  parsedTemplates.set(template, parsed);
  return parsed;
}

function interpolate(template: string, data: MessageData): string {
  return template.replace(placeholder, (match, name: string) => data[name] ?? match);
}

/**
 * Turns one upstream finding into Doctor's why and fix. `templates` are the upstream Rule's
 * `meta.messages`, which recover the data ESLint interpolated into the message.
 */
export function designSystemCopy(
  rule: string,
  message: Linter.LintMessage,
  templates: Record<string, string>,
  docsUrl: string,
  report?: {
    data: Record<string, unknown>;
    themeVariableStyle: boolean;
    baselineRestylePolicy?: "default" | "configured";
  },
  facts: { darkMode?: "pair" | "dark-only"; attributeFix?: string; unreadLayers?: string[] } = {},
): { why: string; fix: string } {
  const id = message.messageId;
  const parsed = findingData(message, templates);
  let copy =
    rule === "no-inline-styles" && id === "inlineStyle" && report?.themeVariableStyle
      ? themeVariableStyle
      : rule === "no-restyle" && id === "layoutClassClosed" && report?.baselineRestylePolicy
        ? baselineClosedLayout(report.baselineRestylePolicy)
        : id
          ? designSystemMessageCopy[rule]?.[id]
          : undefined;
  // A custom `message` option or settings note drops the messageId, so the rendered text is opaque.
  if (!copy || copy === suggestion || !parsed) return customCopy(message, docsUrl);
  if (rule === "no-raw-colors" && facts.darkMode && id?.startsWith("paletteClass"))
    copy = {
      ...copy,
      consequence: facts.darkMode === "pair" ? darkModePairConsequence : darkOnlyConsequence,
    };
  const { attributeFix } = facts;
  if (rule === "no-raw-colors" && attributeFix && id?.startsWith("rawColorAttribute"))
    copy = { ...copy, fix: () => attributeFix };
  if (facts.unreadLayers) {
    const layers = facts.unreadLayers.map((layer) => `"${layer}"`).join(", ");
    copy = {
      problem: (data) => `Doctor could not find a declaration for "${data.className}".`,
      consequence: `Evidence is partial: Doctor could not read these Nuxt layers or their extends: ${layers}. A layer can declare this class.`,
      fix: () => "Check the unread layers before changing the class.",
    };
  }
  const { template } = parsed;
  // The report also carries data its message template leaves out, such as a component's sizes.
  const data: MessageData = { ...stringData(report?.data), ...parsed.data };
  const problem = copy.problem?.(data) ?? interpolate(template.problem, data);
  return {
    why: `${problem} ${copy.consequence}`,
    fix: copy.fix?.(data) ?? interpolate(template.remedy, data),
  };
}

/**
 * The data ESLint interpolated into an upstream message, such as its `className`, or undefined
 * when a custom message replaced the upstream text.
 */
export function findingData(
  message: Linter.LintMessage,
  templates: Record<string, string>,
): { template: ParsedTemplate; data: MessageData } | undefined {
  const text = message.messageId ? templates[message.messageId] : undefined;
  const template = text === undefined ? undefined : parseTemplate(text);
  const match = template?.matcher.exec(message.message);
  if (!template || !match) return undefined;
  const data: MessageData = { ...match.groups };
  // ESLint keeps a suggestion's data on the message, though its types omit it.
  const suggested = message.suggestions?.[0] as { data?: Record<string, unknown> } | undefined;
  for (const [key, value] of Object.entries(suggested?.data ?? {})) data[key] ??= String(value);
  return { template, data };
}

function stringData(data: Record<string, unknown> = {}): MessageData {
  return Object.fromEntries(
    Object.entries(data).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function customCopy(message: Linter.LintMessage, docsUrl: string): { why: string; fix: string } {
  const why = message.message.trim();
  const normalizedWhy = why.replace(/\s+/g, " ");
  const suggested = message.suggestions?.[0]?.desc.trim();
  if (suggested && suggested.replace(/\s+/g, " ") !== normalizedWhy) return { why, fix: suggested };
  const remedy = `Resolve it as ${docsUrl} describes.`;
  return { why, fix: normalizedWhy === remedy ? `Review the examples at ${docsUrl}.` : remedy };
}
