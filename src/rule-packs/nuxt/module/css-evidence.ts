import { statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "pathe";
import { nuxtAppInputSignature } from "../../../core/internal/nuxt-app-inputs.js";
import type { NuxtAppInventoryInputs } from "../../../core/primitives.js";
import type { NuxtManifestHost } from "./evidence.js";

type Options = NuxtManifestHost["options"];

export function captureCssRegistrationInputs(options: Options, root: string) {
  const extensions = options.extensions ?? [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];
  const layers = options._layers?.flatMap(({ config }) => (config ? [config] : []));
  const sources = layers?.length ? layers : [options];
  const inputs: Omit<NuxtAppInventoryInputs, "signature"> = {
    files: [
      ...sources.flatMap(({ rootDir }) => [
        relative(root, join(rootDir ?? root, ".nuxtrc")),
        relative(root, join(rootDir ?? root, ".nuxtignore")),
      ]),
      ...(options._installedModules ?? []).flatMap(({ entryPath }) =>
        entryPath && isAbsolute(entryPath) ? [relative(root, entryPath)] : [],
      ),
    ],
    directories: sources.map((config) => ({
      directory: relative(
        root,
        resolve(
          config.rootDir ?? root,
          config.srcDir ?? ".",
          (config.rootDir === root ? options.dir : config.dir)?.modules ?? "modules",
        ),
      ),
      patterns: extensions.flatMap((ext) => [`*${ext}`, `*/index${ext}`]),
    })),
    ignore: { roots: [], patterns: [] },
  };
  const signature = nuxtAppInputSignature(root, inputs);
  return signature ? { ...inputs, signature } : undefined;
}

export function resolveCssFiles(options: Options, root: string, src: string, build: string) {
  const isVite = options.builder === undefined || options.builder === "@nuxt/vite-builder";
  const assets = options.dir?.assets ?? "assets";
  const viteAliases = isVite ? options.vite?.resolve?.alias : undefined;
  const aliases: Record<string, string | undefined> = {
    ...(isVite ? { [basename(assets)]: resolve(src, assets) } : {}),
    ...options.alias,
  };
  if (viteAliases && !Array.isArray(viteAliases)) {
    for (const [name, replacement] of Object.entries(viteAliases)) {
      if (typeof replacement === "string") aliases[name] = replacement;
    }
  }
  const extensions = isVite ? (options.vite?.resolve?.extensions ?? []) : [];
  const viteRoot = isVite ? resolve(root, options.vite?.root ?? root) : root;
  return (options.css ?? []).flatMap((entry) => {
    if (typeof entry !== "string" || /^(?:[\w+.-]{2,}:|\/\/)|[?]/.test(entry)) return [];
    const viteAlias = Array.isArray(viteAliases)
      ? viteAliases.find(({ find }) =>
          find instanceof RegExp
            ? new RegExp(find).test(entry)
            : find && (entry === find || entry.startsWith(`${find}/`)),
        )
      : undefined;
    const alias = Object.keys(aliases).find(
      (name) => entry === name || entry.startsWith(`${name}/`),
    );
    if (viteAlias?.customResolver || (viteAlias && !viteAlias.replacement)) return [];
    const replacement = alias ? aliases[alias] : undefined;
    const target =
      viteAlias?.find && viteAlias.replacement
        ? entry.replace(viteAlias.find, viteAlias.replacement)
        : alias && replacement
          ? `${replacement}${entry.slice(alias.length)}`
          : entry;
    // Nuxt emits the CSS entries as imports in buildDir/css.mjs, not in nuxt.config.
    const candidates = isAbsolute(target)
      ? target === entry && target.startsWith("/")
        ? [resolve(viteRoot, `.${target}`), target]
        : [target]
      : target.startsWith("./") || target.startsWith("../")
        ? [resolve(build, target)]
        : undefined;
    if (!candidates) return [target];
    for (const candidate of candidates) {
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile())
        return candidate.endsWith(".css") ? [candidate] : [];
      const ext = extensions.find((ext) =>
        statSync(candidate + ext, { throwIfNoEntry: false })?.isFile(),
      );
      if (ext) return ext === ".css" ? [candidate + ext] : [];
    }
    // A module may write a generated sheet after Doctor first writes the manifest.
    const last = candidates.at(-1);
    return last?.endsWith(".css") ? [last] : [];
  });
}
