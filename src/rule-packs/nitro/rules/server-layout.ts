import mime from "mime";
import { isAbsolute, relative, resolve } from "pathe";
import type { ProjectInfo, RuleContext } from "../../../core/index.js";
import { isRecord } from "../../../core/internal/utils.js";
import {
  readStaticConfigOptions,
  staticOptionValue,
  type StaticConfigOption,
} from "./nitro-static-config.js";

export interface NitroServerFile {
  serverDir: string;
  path: string;
  dir: string;
}

const ROUTE_DIRS = new Set(["api", "routes"]);
const SCANNED_SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const METHOD_OR_ENV_SUFFIX =
  /(?:\.(?:connect|delete|get|head|options|patch|post|put|trace))?(?:\.(?:dev|prod|prerender))?$/;
const TEST_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;
const TEST_DIRECTORY = /(?:^|\/)(?:tests?|__tests__)\//;
const SCAN_IGNORE_OPTIONS = new Set(["ignore", "ignorePrefix", "ignoreOptions"]);
const CUSTOM_DIR_OPTIONS = new Set(["scanDirs", "apiDir", "routesDir", "middlewareDir"]);
const NITRO3_METHODS = new Set([
  "connect",
  "delete",
  "get",
  "head",
  "options",
  "patch",
  "post",
  "put",
  "query",
  "trace",
]);
const NITRO3_ENVS = new Set(["dev", "prod", "prerender"]);
const LAST_SUFFIX = /(?<=[^/])\.([a-z]+)$/;
const ORDER_PREFIX = /(?:^|\/)\d+$/;

export function nitroServerDirs(ctx: RuleContext): string[] {
  const key = "nitro:server-dirs";
  let dirs = ctx.cache.get<string[]>(key);
  if (!dirs) {
    dirs = resolveServerDirs(ctx);
    ctx.cache.set(key, dirs);
  }
  return dirs;
}

export function nitroServerFile(ctx: RuleContext, file: string): NitroServerFile | null {
  let match: NitroServerFile | null = null;
  for (const serverDir of nitroServerDirs(ctx)) {
    const path = relative(serverDir, file);
    if (!path || path.startsWith("../") || isAbsolute(path)) continue;
    if (match && match.serverDir.length >= serverDir.length) continue;
    match = { serverDir, path, dir: path.split("/")[0] };
  }
  return match;
}

/**
 * The current file is under a Nitro server directory and runs in the server bundle: not a test,
 * type declaration, or config. nitro-config's `isNitroRuntimeFile` instead checks any file against
 * the scan directories.
 */
export function isNitroRuntimeFile(ctx: RuleContext) {
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  if (TEST_DIRECTORY.test(path) || TEST_FILE.test(path) || DECLARATION_FILE.test(path))
    return false;
  return Boolean(nitroServerFile(ctx, ctx.file.path)) && !/\.config\.[cm]?[jt]s$/.test(path);
}

export function nitroRouteFile(ctx: RuleContext, file: string): NitroServerFile | null {
  return nitroScannedFile(ctx, file, ROUTE_DIRS);
}

export function nitroFileRoutePath(ctx: RuleContext, route: NitroServerFile) {
  const prefix = route.dir === "api" ? "/api" : "";
  const file = route.path.slice(route.dir.length + 1);
  const scanned =
    (runtimeMajor(ctx.project, "nitro") ?? 2) >= 3 ? nitro3ScanPath(ctx, file, true) : undefined;
  const path = (scanned?.name ?? file.replace(/\.[A-Za-z]+$/, ""))
    .replace(/\(([^(/\\]+)\)[/\\]/g, "")
    .replace(/\[\.{3}]/g, "**")
    .replace(/\[\.{3}(\w+)]/g, "**:$1")
    .replace(/\[([^/\]]+)]/g, ":$1");
  return (
    `${prefix}/${scanned ? path : path.replace(METHOD_OR_ENV_SUFFIX, "")}`.replace(
      /\/index$/,
      "",
    ) || "/"
  );
}

/**
 * The server file when Nitro's scan of one of `dirs` provably picks it up: default scan layout,
 * a scanned script extension, and not dropped by Nuxt's or Nitro's default ignore patterns.
 */
export function nitroScannedFile(
  ctx: RuleContext,
  file: string,
  dirs: ReadonlySet<string>,
): NitroServerFile | null {
  const project = ctx.project;
  const options = readStaticConfigOptions(ctx, project.framework === "nuxt" ? "nuxt" : "nitro");
  if (options.some(({ path }) => path.length === 0 || CUSTOM_DIR_OPTIONS.has(path.at(-1) ?? "")))
    return null;
  const serverFile = nitroServerFile(ctx, file);
  if (!serverFile || !dirs.has(serverFile.dir) || !serverFile.path.includes("/")) return null;
  if (!isNitroScannedScript(ctx, serverFile.path)) return null;
  if (
    (runtimeMajor(project, "nitro") ?? 2) >= 3 &&
    !nitro3ScanPath(
      ctx,
      serverFile.path.slice(serverFile.dir.length + 1),
      ROUTE_DIRS.has(serverFile.dir),
    )
  )
    return null;
  return serverFile;
}

export function nitro3ScanPath(ctx: RuleContext, path: string, route: boolean) {
  const { name, method, env } = nitro3PathParts(path, route);
  const suffix = name.match(LAST_SUFFIX)?.[1];
  if (suffix) {
    const reserved = NITRO3_METHODS.has(suffix) || NITRO3_ENVS.has(suffix);
    if (
      !(route && reserved) &&
      !mime.getType(suffix) &&
      !(!reserved && ORDER_PREFIX.test(name.slice(0, -suffix.length - 1))) &&
      !hasStaticScanSuffix(ctx, suffix)
    )
      return undefined;
  }
  return { name, method, env };
}

export function nitro3DefaultHandlerMayUseCache(ctx: RuleContext, file: NitroServerFile): boolean {
  const options = readStaticConfigOptions(ctx, ctx.project.framework === "nuxt" ? "nuxt" : "nitro");
  const filename = resolve(file.serverDir, file.path);
  const routeOptions = options.filter(({ path }) => path.at(-1) === "routes");
  let uncertain = options.some(({ path }) => path.at(-1) === "handlers");
  let bypassesCache = false;
  for (const { routes } of routeOptions) {
    if (!routes) {
      uncertain = true;
      continue;
    }
    for (const { handler, method } of routes) {
      if (resolve(ctx.project.root, handler) !== filename) continue;
      if (nitro3CacheableMethod(method)) return true;
      bypassesCache = true;
    }
  }
  if (options.some(({ path }) => path.at(-1) === "scanDirs")) return false;
  for (const dir of ROUTE_DIRS) {
    const overrides = options.filter(({ path }) => path.at(-1) === `${dir}Dir`);
    const roots = overrides.length
      ? new Set(
          overrides.map(({ value }) =>
            typeof value === "string" || value === false
              ? resolve(file.serverDir, value || dir)
              : undefined,
          ),
        )
      : new Set([resolve(file.serverDir, dir)]);
    const [root] = roots;
    if (roots.size !== 1 || root === undefined) {
      uncertain = true;
      continue;
    }
    const path = relative(root, filename);
    if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) continue;
    if (!isNitroScannedScript(ctx, path)) continue;
    const { method } = nitro3PathParts(path, true);
    if (nitro3CacheableMethod(method)) {
      if (nitro3ScanPath(ctx, path, true)) return true;
    } else {
      bypassesCache = true;
    }
  }
  return !bypassesCache && !uncertain;
}

function nitro3CacheableMethod(method: string | undefined): boolean {
  return !method || method === "get" || method === "head";
}

function nitro3PathParts(path: string, route: boolean) {
  let name = path.replace(SCANNED_SCRIPT, "");
  let env: string | undefined;
  let method: string | undefined;
  if (route) {
    const envSuffix = name.match(LAST_SUFFIX)?.[1];
    if (envSuffix && NITRO3_ENVS.has(envSuffix)) {
      env = envSuffix;
      name = name.slice(0, -env.length - 1);
    }
    const methodSuffix = name.match(LAST_SUFFIX)?.[1];
    if (methodSuffix && NITRO3_METHODS.has(methodSuffix)) {
      method = methodSuffix;
      name = name.slice(0, -method.length - 1);
    }
  }
  return { name, method, env };
}

function hasStaticScanSuffix(ctx: RuleContext, suffix: string): boolean {
  const nuxt = ctx.project.framework === "nuxt";
  const options = readStaticConfigOptions(ctx, nuxt ? "nuxt" : "nitro");
  const configured = options.filter(({ path }) =>
    nuxt ? path.join(".") === "nitro.scanSuffixes" : path.at(-1) === "scanSuffixes",
  );
  return (
    configured.length === 1 &&
    configured[0]?.strings?.includes(suffix) === true &&
    !hasUnresolvedNitroConfig(ctx, options)
  );
}

/** Whether Nitro's directory scan keeps this server-relative path under default ignore patterns. */
export function isNitroScannedScript(ctx: RuleContext, path: string): boolean {
  if (!SCANNED_SCRIPT.test(path) || DECLARATION_FILE.test(path)) return false;
  if (ctx.project.framework === "nuxt") return !isIgnoredByNuxtDefaults(path);
  // Nitro 3 adds test and spec files to its scan ignore list; Nitro 2 scans them.
  return (runtimeMajor(ctx.project, "nitro") ?? 2) < 3 || !TEST_FILE.test(path);
}

/** Custom ignore patterns can drop any scanned file, so the scan result is not provable. */
export function hasCustomScanIgnore(ctx: RuleContext): boolean {
  const nuxt = ctx.project.framework === "nuxt";
  const options = readStaticConfigOptions(ctx, nuxt ? "nuxt" : "nitro");
  if (
    hasUnresolvedNitroConfig(ctx, options) ||
    options.some(({ path }) => SCAN_IGNORE_OPTIONS.has(path.at(-1) ?? ""))
  )
    return true;
  return nuxt && ctx.fs.exists(resolve(ctx.project.root, ".nuxtignore"));
}

export function hasUnresolvedNitroConfig(ctx: RuleContext, options: StaticConfigOption[]): boolean {
  if (
    options.some(
      ({ path }) => path.length === 0 || path.at(-1) === "extends" || path.at(-1)?.startsWith("$"),
    )
  )
    return true;
  if (ctx.project.framework !== "nuxt") return false;
  if ((ctx.project.nuxt?.layers.length ?? 0) > 1) return true;
  return (ctx.fs.readDir(resolve(ctx.project.root, "layers")) ?? []).some(
    (entry) => entry.isDirectory() || entry.isSymbolicLink(),
  );
}

export function runtimeMajor(project: ProjectInfo, runtime: "nitro" | "nuxt"): number | undefined {
  const version = project.runtimeGraph?.packages[runtime]?.version;
  const major = version ? Number.parseInt(version, 10) : Number.NaN;
  if (Number.isFinite(major)) return major;
  if (runtime === "nuxt") {
    const declared = Number.parseInt(project.nuxtVersion ?? "", 10);
    return Number.isFinite(declared) ? declared : undefined;
  }
  const packages = project.inventory?.packages;
  if (!isRecord(packages)) return undefined;
  if (packages.nitro) return 3;
  if (packages.nitropack) return 2;
  return undefined;
}

function resolveServerDirs(ctx: RuleContext): string[] {
  const project = ctx.project;
  const options = readStaticConfigOptions(ctx, project.framework === "nuxt" ? "nuxt" : "nitro");
  if (options.some(({ path }) => path.length === 0)) return [];
  if (project.framework === "nuxt") return nuxtServerDirs(ctx);
  if (project.framework === "nitro") return standaloneNitroServerDirs(ctx);
  return [];
}

function nuxtServerDirs(ctx: RuleContext): string[] {
  const project = ctx.project;
  const root = project.root;
  const nuxt = project.nuxt;
  const layerDirs =
    nuxt?.manifest?.isCurrent && nuxt.manifestPath
      ? nuxt.layers.flatMap((layer) => (layer.serverDir ? [resolve(root, layer.serverDir)] : []))
      : [];
  if (layerDirs.length) return [...new Set(layerDirs)];
  const options = readStaticConfigOptions(ctx, "nuxt");
  const serverDir = staticOptionValue(options, (path) => path.join(".") === "serverDir");
  if (typeof serverDir === "string") return [resolve(root, serverDir)];
  if (serverDir === null) return [];
  if ((runtimeMajor(project, "nuxt") ?? 4) >= 4) return [resolve(root, "server")];
  // Nuxt 3 resolves serverDir from srcDir, which also defaults to the root.
  const srcDir = staticOptionValue(options, (path) => path.join(".") === "srcDir");
  if (typeof srcDir === "string") return [resolve(root, srcDir, "server")];
  return [resolve(root, "server"), resolve(root, "app/server")];
}

function standaloneNitroServerDirs(ctx: RuleContext): string[] {
  const project = ctx.project;
  const root = project.root;
  const options = readStaticConfigOptions(ctx, "nitro");
  const major = runtimeMajor(project, "nitro") ?? 2;
  const dir = standaloneNitroDirectoryOption(options, major);
  const resolvedDir = resolveStandaloneNitroDirectory(root, dir, major);
  return resolvedDir ? [resolvedDir] : [];
}

export function standaloneNitroDirectoryOption(options: StaticConfigOption[], major: number) {
  const srcDir = staticOptionValue(options, (path) => path.at(-1) === "srcDir");
  if (major < 3) return srcDir;
  const serverDir = staticOptionValue(
    options,
    (path) => path.at(-1) === "serverDir" && path.at(-2) !== "output",
  );
  return serverDir === undefined ? srcDir : serverDir;
}

export function resolveStandaloneNitroDirectory(
  root: string,
  dir: string | boolean | null | undefined,
  major: number,
) {
  if (typeof dir === "string") return resolve(root, dir || ".");
  // Nitro 3 has no default scan directory unless serverDir is enabled.
  if (major >= 3) return dir === true ? resolve(root, "server") : undefined;
  return dir === undefined ? root : undefined;
}

function isIgnoredByNuxtDefaults(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.startsWith("-") || /\.stories\.[cm]?[jt]sx?$/.test(name) || TEST_FILE.test(name);
}
