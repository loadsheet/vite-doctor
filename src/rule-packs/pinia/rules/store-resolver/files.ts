import { basename, dirname, isAbsolute, join, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { nuxtForPackage, packageRoot, type StoreDefinition } from "../shared.js";
import {
  COMPANION_SUFFIX,
  configCompanionExtensions,
  NUXT_EXTENSIONS,
  VITE_EXTENSIONS,
  type EnvironmentResolution,
} from "./environment.js";
import type { ResolverState } from "./state.js";

function isFile<S extends StoreDefinition>(state: ResolverState<S>, candidate: string) {
  return state.byFile.has(candidate) || state.ctx.fs.stat(candidate)?.isFile();
}

function extensionFile<S extends StoreDefinition>(
  state: ResolverState<S>,
  base: string,
  extensions: string[],
  resolved: boolean,
  own: string,
) {
  if (resolved)
    return extensions
      .map((extension) => `${base}${extension}`)
      .find((candidate) => isFile(state, candidate));
  const dir = dirname(base);
  const filename = basename(base);
  const prefix = `${filename}.`;
  const candidates = state.ctx.fs.readDir(dir)?.filter((entry) => {
    if (!entry.name.startsWith(prefix)) return false;
    const suffix = entry.name.slice(filename.length);
    if (!isFile(state, resolve(dir, entry.name))) return false;
    if (!COMPANION_SUFFIX.test(suffix)) return true;
    if (!state.companionExtensions.has(own))
      state.companionExtensions.set(
        own,
        configCompanionExtensions(state.ctx, own, nuxtForPackage(state.ctx, own)),
      );
    const configured = state.companionExtensions.get(own);
    return configured === null || configured?.has(suffix);
  });
  if (!candidates?.length) return undefined;
  if (candidates.length > 1) return null;
  const candidate = candidates[0].name;
  return extensions.includes(candidate.slice(filename.length)) ? resolve(dir, candidate) : null;
}

function fileForBase<S extends StoreDefinition>(
  state: ResolverState<S>,
  base: string,
  extensions: string[],
  resolved: boolean,
  own: string,
) {
  if (isFile(state, base)) return base;
  const ts = base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
  if (ts !== base && isFile(state, ts)) return ts;
  const file = extensionFile(state, base, extensions, resolved, own);
  if (file !== undefined) return file;
  const manifestPath = `${base}/package.json`;
  const index = extensionFile(state, `${base}/index`, extensions, resolved, own);
  if (!state.ctx.fs.exists(manifestPath)) return index;
  if (!index) return null;
  const manifest = state.ctx.fs.readJson(manifestPath);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  if (
    ["exports", "browser", "main", "module", "jsnext:main", "jsnext"].some((key) =>
      Object.hasOwn(manifest, key),
    )
  )
    return null;

  function maySelectOtherEntry(entry: string) {
    const target = join(base, entry);
    if (state.ctx.fs.exists(target)) return target !== index;
    const ts = target.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    if (ts !== target && isFile(state, ts)) return ts !== index;
    const tsx = target.replace(/\.js$/, ".tsx");
    if (tsx !== target && isFile(state, tsx)) return tsx !== index;
    const candidate = extensionFile(state, target, extensions, resolved, own);
    return candidate !== undefined && candidate !== index;
  }

  const entries = ["index.js", "index.json", "index.node", ...Object.values(manifest)];
  if (entries.some((entry) => typeof entry === "string" && entry && maySelectOtherEntry(entry)))
    return null;
  return index;
}

function hasAliases(
  order: EnvironmentResolution,
): order is EnvironmentResolution & Required<Pick<EnvironmentResolution, "aliases">> {
  return order.aliases !== undefined;
}

export function ordersFor<S extends StoreDefinition>(state: ResolverState<S>, file: string) {
  return state.resolutions.filter((environment) => {
    const path = relative(environment.root, file);
    return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
  });
}

export function moduleFile<S extends StoreDefinition>(
  state: ResolverState<S>,
  from: string,
  source: string,
) {
  const orders = ordersFor(state, from);
  if (state.useHostImports && orders.length)
    return state.resolvedImports.get(JSON.stringify([from, source]));
  const own = packageRoot(state.ctx, from);
  const framework = state.frameworks.get(own) ?? state.ctx.project.framework;
  const defaults = framework === "nuxt" ? NUXT_EXTENSIONS : VITE_EXTENSIONS;
  const bare = source.split("?")[0];
  const guessedAlias = /^(?:~~?|@@?)\//.test(bare);
  if (orders.length && orders.every(hasAliases)) {
    const files = orders.map(({ aliases, extensions }) => {
      const alias = aliases.find(({ find }) => {
        if (typeof find === "string") return bare === find || bare.startsWith(`${find}/`);
        find.lastIndex = 0;
        return find.test(bare);
      });
      if (!alias) {
        if (guessedAlias) return undefined;
        const [base] = importBases(state.ctx, from, bare);
        return base && fileForBase(state, base, extensions, true, own);
      }
      if (alias.replacement === undefined) return undefined;
      if (typeof alias.find !== "string") alias.find.lastIndex = 0;
      const target = bare.replace(alias.find, alias.replacement);
      return isAbsolute(target)
        ? fileForBase(state, resolve(target), extensions, true, own)
        : undefined;
    });
    const [file] = files;
    return file && files.every((candidate) => candidate === file) ? file : undefined;
  }
  let match: string | undefined;
  for (const base of importBases(state.ctx, from, source)) {
    const files =
      orders.length && !guessedAlias
        ? orders.map(({ extensions }) => fileForBase(state, base, extensions, true, own))
        : [fileForBase(state, base, defaults, false, own)];
    const [file] = files;
    if (files.some((candidate) => candidate !== file)) return undefined;
    if (file === null || (file && match && file !== match)) return undefined;
    match ??= file;
  }
  return match;
}

export function isRelativeImport(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function importBases(ctx: RuleContext, from: string, specifier: string): string[] {
  const bare = specifier.split("?")[0];
  const root = ctx.project.root;
  if (isAbsolute(bare)) return [bare];
  if (isRelativeImport(bare)) return [resolve(dirname(from), bare)];
  if (/^(?:~~|@@)\//.test(bare)) {
    const own = packageRoot(ctx, from);
    return [own, root].map((base) => resolve(base, bare.slice(3)));
  }
  if (/^[~@]\//.test(bare)) {
    const own = packageRoot(ctx, from);
    const appDir = nuxtForPackage(ctx, own)?.appDir;
    return [
      ...(appDir ? [appDir] : []),
      ...[own, root].flatMap((base) => [resolve(base, "app"), resolve(base, "src"), base]),
    ].map((base) => resolve(base, bare.slice(2)));
  }
  return [];
}
