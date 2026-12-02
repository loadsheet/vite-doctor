import { isAbsolute, resolve } from "pathe";
import type { NuxtProjectInfo } from "../primitives.js";

export function appAliases(nuxt: NuxtProjectInfo): Array<[string, string | undefined]> {
  return Object.entries({
    "~~": nuxt.layers[0]?.root,
    "@@": nuxt.layers[0]?.root,
    "~": nuxt.appDir,
    "@": nuxt.appDir,
    ...(nuxt.manifest?.isCurrent ? nuxt.manifest.aliases : {}),
  }).sort(([left], [right]) => right.length - left.length);
}

export function sourcePath(
  source: string,
  aliases: ReadonlyArray<[string, string | undefined]>,
  root?: string,
): string | undefined {
  if (isAbsolute(source)) return resolve(source);
  if (root && /^\.\.?\//.test(source)) return resolve(root, source);
  for (const [alias, target] of aliases) {
    if (!target || (source !== alias && !source.startsWith(`${alias}/`))) continue;
    return resolve(root ?? "", target, source.slice(alias.length).replace(/^\//, ""));
  }
  return undefined;
}
