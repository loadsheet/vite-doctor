import { isBuiltin } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import { analyzeScript } from "../../../core/internal/script-scope.js";
import { VITE_CONFIG_FILES } from "../../../core/internal/vite-config-file.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import { resolveConst, staticConfig } from "./static-config.js";
import {
  globalReferenceStarts,
  isFixturePath,
  isIdentifierNamed,
  isServerSidePath,
  memberPath,
  readProjectSources,
} from "./shared.js";
import { staticString, TYPE_AND_PARENS, type Node } from "../../../core/ast.js";
import { diagnostics } from "../../../diagnostics.js";

export const requireWorkerUrlPattern = createRule({
  meta: {
    id: "vite/worker/require-worker-url-pattern",
    title: "Use Vite's static worker URL pattern",
    category: "workers",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/features.html#web-workers",
    requires: { script: true },
  },
  create(ctx) {
    return {
      NewExpression(node) {
        if (!isWorkerConstructor(node)) return;
        if (isFixturePath(ctx.file.relativePath)) return;
        const first = node.arguments.at(0);
        if (isStaticNewUrlWithImportMeta(first)) return;
        if (!isStaticStringOrNewUrl(first)) return;
        const path = staticString(first, TYPE_AND_PARENS);
        if (path && mayBePublicWorker(ctx, path)) return;
        ctx.report(
          diagnostics.VITE0021({
            why: "Worker paths should use new URL('./worker', import.meta.url) for Vite bundling.",
            fix: "Construct workers with new Worker(new URL('./worker.ts', import.meta.url)).",
          }),
          {
            ruleId: "vite/worker/require-worker-url-pattern",
            severity: ctx.severity,
            category: "workers",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const noDynamicWorkerUrl = createRule({
  meta: {
    id: "vite/worker/no-dynamic-worker-url",
    title: "Keep Vite worker URLs static",
    category: "workers",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/features.html#web-workers",
    requires: { script: true },
  },
  create(ctx) {
    return {
      NewExpression(node) {
        if (!isWorkerConstructor(node)) return;
        const first = node.arguments.at(0);
        if (isFixturePath(ctx.file.relativePath)) return;
        if (first?.type !== "NewExpression" || !isIdentifierNamed(first.callee, "URL")) return;
        if (staticString(first.arguments.at(0), TYPE_AND_PARENS)) return;
        ctx.report(
          diagnostics.VITE0019({
            why: "Dynamic worker URLs cannot be statically bundled by Vite.",
            fix: "Use static worker paths or explicit worker entry imports.",
          }),
          {
            ruleId: "vite/worker/no-dynamic-worker-url",
            severity: ctx.severity,
            category: "workers",
            file: ctx.file.path,
            range: ctx.range(first),
          },
        );
      },
    };
  },
});

export const noNodeApiInWorker = createRule({
  meta: {
    id: "vite/worker/no-node-api-in-worker",
    title: "Do not use Node APIs in browser workers",
    category: "workers",
    severity: "error",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/features.html#web-workers",
    requires: { script: true },
  },
  async create(ctx) {
    if (isServerSidePath(ctx.file.relativePath)) return;
    const workerEntries = await browserWorkerEntries(ctx);
    if (!isExplicitWorkerEntry(ctx.file.relativePath) && !workerEntries.has(ctx.file.path)) return;
    let processReferences: Set<number> | null | undefined;
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = node.source.value;
        if (!isNodeModule(source)) return;
        ctx.report(
          diagnostics.VITE0020({
            why: `Browser worker "${ctx.file.relativePath}" imports Node module "${source}".`,
            fix: "Move Node work to server code or replace it with browser-compatible APIs.",
          }),
          {
            ruleId: "vite/worker/no-node-api-in-worker",
            severity: ctx.severity,
            category: "workers",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
      Identifier(node) {
        if (node.name !== "process") return;
        if (processReferences === undefined)
          processReferences = globalReferenceStarts(ctx, new Set(["process"]));
        if (ctx.helpers.isTypeOnlyContext(node) || processReferences?.has(node.start) === false)
          return;
        ctx.report(
          diagnostics.VITE0020({
            why: "Browser workers should not rely on process.",
            fix: "Use import.meta.env for compile-time public values.",
          }),
          {
            ruleId: "vite/worker/no-node-api-in-worker",
            severity: ctx.severity,
            category: "workers",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

type PublicWorkerLocation = { publicDir: string; base: string | undefined };

const workerUrlOrigin = "http://vite.dev";

function mayBePublicWorker(ctx: RuleContext, url: string): boolean {
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  if (url.split(/[?#]/, 1)[0].includes("\\")) return false;
  const location = workerPublicLocation(ctx);
  if (!location) return false;
  const { publicDir, base } = location;
  const parsed = URL.parse(url, workerUrlOrigin);
  if (!parsed || parsed.origin !== workerUrlOrigin) return false;
  const { pathname } = parsed;
  if (base !== undefined) {
    return (
      pathname.startsWith(base) &&
      hasPublicWorkerFile(ctx, publicDir, pathname.slice(base.length - 1))
    );
  }
  for (let start = 0; start !== -1; start = pathname.indexOf("/", start + 1)) {
    if (hasPublicWorkerFile(ctx, publicDir, pathname.slice(start))) return true;
  }
  return false;
}

function hasPublicWorkerFile(ctx: RuleContext, publicDir: string, pathname: string): boolean {
  const path = decodeWorkerPath(pathname);
  if (path.includes("\\") || path.endsWith("/")) return false;
  const target = resolve(publicDir, `.${path}`);
  const subpath = relative(publicDir, target);
  return (
    !!subpath &&
    subpath !== ".." &&
    !subpath.startsWith("../") &&
    !isAbsolute(subpath) &&
    ctx.fs.stat(target)?.isFile() === true
  );
}

function decodeWorkerPath(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

function workerPublicLocation(ctx: RuleContext): PublicWorkerLocation | false {
  const { root, inventory, workspacePackages } = ctx.project;
  // The inventory's Vite facts are untyped JSON; each field is checked before use.
  const vite = inventory?.vite as
    | { root?: string; publicDir?: string | false; base?: string }
    | undefined;
  if (vite?.publicDir !== undefined) {
    return vite.publicDir
      ? publicWorkerLocation(resolve(root, vite.root ?? ".", vite.publicDir), vite.base ?? "/")
      : false;
  }
  const projectRoot = resolve(
    root,
    owningWorkspacePackage(workspacePackages ?? [], ctx.file.relativePath),
  );
  const key = `vite:worker-public-location:${projectRoot}`;
  const cached = ctx.cache.get<PublicWorkerLocation | false>(key);
  if (cached !== undefined) return cached;
  const location = staticPublicWorkerLocation(ctx, projectRoot);
  ctx.cache.set(key, location);
  return location;
}

function publicWorkerLocation(
  publicDir: string,
  base: string | undefined,
): PublicWorkerLocation | false {
  if (base === undefined) return { publicDir, base };
  const pathname = base.startsWith(".") ? "/" : URL.parse(base, workerUrlOrigin)?.pathname;
  return pathname ? { publicDir, base: pathname.endsWith("/") ? pathname : `${pathname}/` } : false;
}

function staticPublicWorkerLocation(ctx: RuleContext, root: string): PublicWorkerLocation | false {
  const file = VITE_CONFIG_FILES.map((name) => resolve(root, name)).find((candidate) =>
    ctx.fs.stat(candidate)?.isFile(),
  );
  if (!file) return { publicDir: resolve(root, "public"), base: "/" };
  const scope = analyzeScript(ctx.fs.readText(file) ?? "", "ts");
  if (!scope) return false;
  const config = staticConfig(scope);
  if (!config) return false;
  const rootOption = config.has("root")
    ? staticString(resolveConst(scope, config.get("root"), true), TYPE_AND_PARENS)
    : ".";
  const publicDir = config.has("publicDir")
    ? staticString(resolveConst(scope, config.get("publicDir"), true), TYPE_AND_PARENS)
    : "public";
  const base = config.has("base")
    ? staticString(resolveConst(scope, config.get("base"), true), TYPE_AND_PARENS)
    : "/";
  return rootOption !== undefined && publicDir
    ? publicWorkerLocation(resolve(root, rootOption, publicDir), base)
    : false;
}

function isWorkerConstructor(node: Node): boolean {
  return (
    node.type === "NewExpression" &&
    (isIdentifierNamed(node.callee, "Worker") || isIdentifierNamed(node.callee, "SharedWorker"))
  );
}

function isStaticNewUrlWithImportMeta(node: Node | undefined): boolean {
  return Boolean(
    node?.type === "NewExpression" &&
    isIdentifierNamed(node.callee, "URL") &&
    staticString(node.arguments.at(0), TYPE_AND_PARENS) &&
    memberPath(node.arguments.at(1)) === "import.meta.url",
  );
}

function isStaticStringOrNewUrl(node: Node | undefined): boolean {
  return Boolean(staticString(node, TYPE_AND_PARENS) || node?.type === "NewExpression");
}

function isNodeModule(source: string): boolean {
  return source.startsWith("node:") || isBuiltin(source);
}

function isExplicitWorkerEntry(path: string): boolean {
  return /\.worker\.[cm]?[jt]sx?$/.test(path) || /(?:^|\/)workers?\/.+\.[cm]?[jt]sx?$/.test(path);
}

async function browserWorkerEntries(ctx: RuleContext) {
  const cacheKey = "vite:browser-worker-entries";
  const cached = ctx.cache.get<Set<string>>(cacheKey);
  if (cached) return cached;
  const entries = new Set<string>();
  for (const source of await readProjectSources(ctx)) {
    if (isServerSidePath(source.file)) continue;
    for (const match of source.text.matchAll(
      /new\s+(?:Shared)?Worker\s*\(\s*new\s+URL\s*\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g,
    )) {
      entries.add(resolve(dirname(source.file), match[1]));
    }
    for (const match of source.text.matchAll(/from\s+["'`]([^"'`?]+)\?([^"'`]*)["'`]/g)) {
      if (!/(?:^|&)(?:worker|sharedworker)(?:&|$)/.test(match[2])) continue;
      entries.add(resolve(dirname(source.file), match[1]));
    }
  }
  ctx.cache.set(cacheKey, entries);
  return entries;
}
