import type { Linter } from "eslint";

type MessageData = Record<string, string>;

interface FindingCopy {
  /** What people using the app see or lose because of the finding. */
  consequence: string;
  /** The remedy, when the upstream message has none or only hints at it. Defaults to the upstream remedy. */
  fix?: (data: MessageData) => string;
}

/** Marks a messageId upstream uses only to describe a suggested edit. */
const suggestion = "suggestion";

export type MessageCopy = FindingCopy | typeof suggestion;

export const fixedColorConsequence =
  "The color stays the same when the theme or dark mode changes, so it can clash with the rest of the interface or lose contrast.";
const fixedColor: FindingCopy = { consequence: fixedColorConsequence };
const darkModePairConsequence =
  "The color switches for dark mode only through its hand-written dark: pair, and no theme change reaches it, so it can clash with the rest of the interface or lose contrast.";
const multicolorSvgFix = (d: MessageData) =>
  `Replace ${d.attribute}="${d.value}" with ${d.suggestion ? `var(--color-${d.suggestion}), the nearest theme token,` : "a theme color such as var(--color-<token>)"} for this shape only. The <svg> paints several colors, so currentColor would give its shapes the same color.`;
const missingColor =
  "Tailwind generates no CSS for an undeclared color, so the element renders without it.";
const offScale =
  "One-off values sit off the spacing and sizing scale, so this element lines up differently from the rest of the interface.";
const restyled =
  "The class overrides the component's own styles, so this instance looks different from the same component elsewhere in the app.";
const respaced =
  "The class overrides the component's own spacing, so this instance is sized differently from the same component elsewhere in the app.";
const relaidOut =
  "Layout classes on the component can fight the layout it sets itself, so this instance can render differently from the same component elsewhere in the app.";
const noCss = "The element renders without the style that class was meant to add.";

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
    layoutClass: { consequence: relaidOut },
    layoutClassClosed: { consequence: relaidOut },
    unclassifiedClass: {
      consequence:
        "If the class is misspelled, Tailwind generates no CSS for it and the intended style never appears.",
    },
    declaredClass: { consequence: restyled },
    spacingClassWithSizes: { consequence: respaced },
    spacingClassNoSizes: { consequence: respaced },
    spacingClassViaWrapperWithSizes: { consequence: respaced },
    spacingClassViaWrapperNoSizes: { consequence: respaced },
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
    arbitraryValue: { consequence: offScale },
    arbitraryValueWithScale: {
      consequence: offScale,
      fix: (d) => `Replace "${d.className}" with "${d.replacement}" (same value, on the scale).`,
    },
    arbitraryValueNearScale: {
      consequence: offScale,
      fix: (d) => `Replace "${d.className}" with ${nearest(d.suggestions, "scale value")}.`,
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
    unknownClass: { consequence: noCss },
    unknownClassSuggest: {
      consequence: noCss,
      fix: (d) => `Replace "${d.className}" with "${d.suggestion}".`,
    },
    unknownVariant: { consequence: "The styles behind that variant never apply." },
    useSuggestion: suggestion,
  },
};

function nearest(list: string, noun: string): string {
  const items = list.split(", ").map((item) => {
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
  facts: {
    /** An inline style that reads a `var(--…)` theme variable. */
    themeVariableStyle?: boolean;
    /** A raw palette class whose class string also sets the utility under `dark:`. */
    darkModePair?: boolean;
    /** A color attribute inside an `<svg>` that paints several colors. */
    multicolorSvg?: boolean;
  } = {},
): { why: string; fix: string } {
  const id = message.messageId;
  const parsed = findingData(message, templates);
  let copy =
    rule === "no-inline-styles" && id === "inlineStyle" && facts.themeVariableStyle
      ? themeVariableStyle
      : id
        ? designSystemMessageCopy[rule]?.[id]
        : undefined;
  // A custom `message` option or settings note drops the messageId, so the rendered text is opaque.
  if (!copy || copy === suggestion || !parsed) return customCopy(message, docsUrl);
  if (rule === "no-raw-colors" && facts.darkModePair && id?.startsWith("paletteClass"))
    copy = { ...copy, consequence: darkModePairConsequence };
  if (rule === "no-raw-colors" && facts.multicolorSvg && id?.startsWith("rawColorAttribute"))
    copy = { ...copy, fix: multicolorSvgFix };
  const { template, data } = parsed;
  return {
    why: `${interpolate(template.problem, data)} ${copy.consequence}`,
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

function customCopy(message: Linter.LintMessage, docsUrl: string): { why: string; fix: string } {
  const why = message.message.trim();
  const normalizedWhy = why.replace(/\s+/g, " ");
  const suggested = message.suggestions?.[0]?.desc.trim();
  if (suggested && suggested.replace(/\s+/g, " ") !== normalizedWhy) return { why, fix: suggested };
  const remedy = `Resolve it as ${docsUrl} describes.`;
  return { why, fix: normalizedWhy === remedy ? `Review the examples at ${docsUrl}.` : remedy };
}
