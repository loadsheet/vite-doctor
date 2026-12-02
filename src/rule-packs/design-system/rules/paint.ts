import { resolve } from "pathe";
import { parse as parseCss, type Declaration, type Root } from "postcss";
import { subset, validRange } from "semver";
import type { RuleContext } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { ownerRoot } from "./inventory.js";

/** An sRGB color with 0–255 channels and a 0–1 alpha. */
export type Rgb = [r: number, g: number, b: number, alpha: number];

const named: Record<string, Rgb> = {
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  transparent: [0, 0, 0, 0],
};

export function parseRgb(text: string): Rgb | undefined {
  const value = text.trim().toLowerCase();
  if (named[value]) return named[value];
  const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const pairs = hex.length <= 4 ? hex.split("").map((c) => c + c) : hex.match(/../g)!;
    const [r, g, b, a = "ff"] = pairs;
    return [parseInt(r!, 16), parseInt(g!, 16), parseInt(b!, 16), parseInt(a, 16) / 255];
  }
  const fn = /^(rgba?|hsla?|oklch|oklab)\((.*)\)$/s.exec(value);
  if (!fn) return undefined;
  const [channels, alphaText] = fn[2]!.includes("/")
    ? [fn[2]!.slice(0, fn[2]!.lastIndexOf("/")), fn[2]!.slice(fn[2]!.lastIndexOf("/") + 1)]
    : [fn[2]!, undefined];
  const parts = channels.split(/[\s,]+/).filter(Boolean);
  const alphaPart = alphaText ?? (parts.length === 4 ? parts.pop() : undefined);
  if (parts.length !== 3) return undefined;
  const alpha = alphaPart === undefined ? 1 : parseAlpha(alphaPart);
  const [x, y, z] = [number(parts[0]!, 1), number(parts[1]!, 1), number(parts[2]!, 1)];
  if ([alpha, x, y, z].some((n) => n === undefined)) return undefined;
  const pct = (part: string, scale: number) =>
    part.endsWith("%") ? number(part, scale)! : undefined;
  switch (fn[1]) {
    case "rgb":
    case "rgba":
      return [
        pct(parts[0]!, 255) ?? x!,
        pct(parts[1]!, 255) ?? y!,
        pct(parts[2]!, 255) ?? z!,
        alpha!,
      ];
    case "hsl":
    case "hsla":
      return [...fromHsl(x!, pct(parts[1]!, 1) ?? y! / 100, pct(parts[2]!, 1) ?? z! / 100), alpha!];
    case "oklch": {
      const chroma = pct(parts[1]!, 0.4) ?? y!;
      const hue = (z! * Math.PI) / 180;
      return [
        ...fromOklab(pct(parts[0]!, 1) ?? x!, chroma * Math.cos(hue), chroma * Math.sin(hue)),
        alpha!,
      ];
    }
    default:
      return [
        ...fromOklab(pct(parts[0]!, 1) ?? x!, pct(parts[1]!, 0.4) ?? y!, pct(parts[2]!, 0.4) ?? z!),
        alpha!,
      ];
  }
}

function number(text: string, percentScale: number): number | undefined {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%|deg)?$/.exec(text.trim());
  if (!match) return text.trim() === "none" ? 0 : undefined;
  const value = Number(match[1]);
  return match[2] === "%" ? (value / 100) * percentScale : value;
}

export function alphaOf(color: string): number | undefined {
  if (color.startsWith("#")) return parseRgb(color)?.[3];
  const args = color
    .slice(color.indexOf("(") + 1, color.lastIndexOf(")"))
    .replace(/\/\*[\s\S]*?\*\//g, " ");
  const slash = args.lastIndexOf("/");
  const commas = args.split(",");
  const alpha = slash !== -1 ? args.slice(slash + 1) : commas.length === 4 ? commas[3] : undefined;
  return alpha === undefined ? 1 : parseAlpha(alpha);
}

function parseAlpha(text: string): number | undefined {
  const alpha = number(text.toLowerCase(), 1);
  return alpha === undefined ? undefined : Math.max(0, Math.min(1, alpha));
}

function fromHsl(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + (((h % 360) + 360) % 360) / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function fromOklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const gamma = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  return [
    gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Whether two colors paint the same, ignoring alpha and allowing only conversion error. */
export function samePaint(a: Rgb, b: Rgb): boolean {
  return [0, 1, 2].every((index) => Math.abs(a[index]! - b[index]!) <= 0.0001);
}

/** Any other token would repaint the element, so callers name none when this is undefined. */
export function samePaintToken(ctx: RuleContext, color: Rgb): string | undefined {
  for (const [name, values] of declaredColorTokens(ctx))
    if (values.every((value) => value[3] === 1 && samePaint(value, color)))
      return `--color-${name}`;
  return undefined;
}

function declaredColorTokens(ctx: RuleContext): Map<string, Rgb[]> {
  const owner = ownerRoot(ctx);
  const root = resolve(ctx.project.root, owner);
  const key = `design-system:color-tokens:${root}`;
  const cached = ctx.cache.get<Map<string, Rgb[]>>(key);
  if (cached) return cached;
  const declared = new Map<string, string[]>();
  const global = new Set<string>();
  const files = ctx.fs.glob("**/*.css", {
    cwd: root,
    exclude: ["**/node_modules/**", "**/.nuxt/**", "**/.output/**", "**/dist/**"],
  });
  let importsDefaultTheme = false;
  let resetsDefaultColors = false;
  const tailwindVersion = projectWorkspacePackages(ctx.project).find((item) => item.root === owner)
    ?.packages.tailwindcss;
  const importsV4 = tailwindVersion && validRange(tailwindVersion) && subset(tailwindVersion, "^4");
  for (const file of files) {
    let stylesheet: Root;
    try {
      stylesheet = parseCss(ctx.fs.readText(file) ?? "");
    } catch {
      continue;
    }
    stylesheet.walkAtRules("import", (rule) => {
      if (rule.parent !== stylesheet) return;
      const imported = /^["'](tailwindcss(?:\/theme\.css)?)["'](?:\s+layer(?:\([^)]*\))?)?$/.exec(
        rule.params,
      )?.[1];
      importsDefaultTheme ||=
        imported === "tailwindcss/theme.css" || Boolean(importsV4 && imported);
    });
    stylesheet.walkDecls(/^--/, (decl) => {
      const name = decl.prop.slice(2);
      const value = decl.value.trim();
      if (/^(?:color-)?\*$/.test(name) && value === "initial") resetsDefaultColors = true;
      if (!/^[\w-]+$/.test(name)) return;
      const values = declared.get(name) ?? [];
      values.push(value);
      declared.set(name, values);
      if (globallyDeclared(decl)) global.add(name);
    });
  }
  if (importsDefaultTheme && !resetsDefaultColors) {
    for (const [name, value] of [
      ["color-black", "#000"],
      ["color-white", "#fff"],
    ] as const) {
      declared.set(name, [...(declared.get(name) ?? []), value]);
      global.add(name);
    }
  }
  const resolveValue = (value: string, depth: number): Rgb[] | undefined => {
    const reference = /^var\(\s*--([\w-]+)\s*\)$/.exec(value)?.[1];
    if (!reference) {
      const color = parseRgb(value);
      return color && [color];
    }
    const targets = depth < 4 && global.has(reference) ? declared.get(reference) : undefined;
    if (!targets) return undefined;
    const colors = targets.map((target) => resolveValue(target, depth + 1));
    return colors.every(Boolean) ? colors.flatMap((c) => c!) : undefined;
  };
  const tokens = new Map<string, Rgb[]>();
  for (const [name, values] of declared) {
    if (!name.startsWith("color-") || !global.has(name)) continue;
    const colors = values.map((value) => resolveValue(value, 0));
    if (colors.every(Boolean))
      tokens.set(
        name.slice("color-".length),
        colors.flatMap((c) => c!),
      );
  }
  ctx.cache.set(key, tokens);
  return tokens;
}

function globallyDeclared(decl: Declaration): boolean {
  const parent = decl.parent;
  const global =
    (parent?.type === "rule" && /^(?::root|html)$/.test(parent.selector.trim())) ||
    (parent?.type === "atrule" && parent.name === "theme" && !/\breference\b/.test(parent.params));
  if (!global) return false;
  let scope = parent?.parent;
  while (scope?.type === "atrule" && scope.name === "layer") scope = scope.parent;
  return scope?.type === "root";
}
