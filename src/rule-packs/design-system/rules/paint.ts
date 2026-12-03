/** An sRGB color with 0–255 channels and a 0–1 alpha. */
export type Rgb = [r: number, g: number, b: number, alpha: number];

const named: Partial<Record<string, Rgb>> = {
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  transparent: [0, 0, 0, 0],
};

export function parseRgb(text: string): Rgb | undefined {
  const value = text.trim().toLowerCase();
  const namedColor = named[value];
  if (namedColor) return namedColor;
  const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(value)?.[1];
  if (hex) {
    const pairs = hex.length <= 4 ? hex.split("").map((c) => c + c) : hex.match(/../g);
    // The pattern above admits only 6 or 8 hex digits here, so `match` finds three or four pairs.
    const [r, g, b, a = "ff"] = pairs ?? [];
    return [parseInt(r, 16), parseInt(g, 16), parseInt(b, 16), parseInt(a, 16) / 255];
  }
  const fn = /^(rgba?|hsla?|oklch|oklab)\((.*)\)$/s.exec(value);
  if (!fn) return undefined;
  const args = fn[2];
  const [channels, alphaText] = args.includes("/")
    ? [args.slice(0, args.lastIndexOf("/")), args.slice(args.lastIndexOf("/") + 1)]
    : [args, undefined];
  const parts = channels.split(/[\s,]+/).filter(Boolean);
  const alphaPart = alphaText ?? (parts.length === 4 ? parts.pop() : undefined);
  if (parts.length !== 3) return undefined;
  const alpha = alphaPart === undefined ? 1 : parseAlpha(alphaPart);
  const [x, y, z] = [number(parts[0], 1), number(parts[1], 1), number(parts[2], 1)];
  if (alpha === undefined || x === undefined || y === undefined || z === undefined)
    return undefined;
  // Each part already parsed above, so a percentage part parses at any scale.
  const pct = (part: string, scale: number) =>
    part.endsWith("%") ? number(part, scale) : undefined;
  switch (fn[1]) {
    case "rgb":
    case "rgba":
      return [pct(parts[0], 255) ?? x, pct(parts[1], 255) ?? y, pct(parts[2], 255) ?? z, alpha];
    case "hsl":
    case "hsla":
      return [...fromHsl(x, pct(parts[1], 1) ?? y / 100, pct(parts[2], 1) ?? z / 100), alpha];
    case "oklch": {
      const chroma = pct(parts[1], 0.4) ?? y;
      const hue = (z * Math.PI) / 180;
      return [
        ...fromOklab(pct(parts[0], 1) ?? x, chroma * Math.cos(hue), chroma * Math.sin(hue)),
        alpha,
      ];
    }
    default:
      return [
        ...fromOklab(pct(parts[0], 1) ?? x, pct(parts[1], 0.4) ?? y, pct(parts[2], 0.4) ?? z),
        alpha,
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
  return [0, 1, 2].every((index) => Math.abs(a[index] - b[index]) <= 0.0001);
}
