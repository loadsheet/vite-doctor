import { readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { getLayerDirectories, resolveIgnorePatterns } from "nuxt/kit";
import type { Nuxt, NuxtApp, NuxtMiddleware, NuxtPage } from "nuxt/schema";
import { dirname, join, relative, resolve } from "pathe";
import {
  type Node,
  type NodeOf,
  TYPE_AND_PARENS,
  isNodeOf,
  propertyKey,
  unwrapExpression,
} from "../../../core/ast.js";
import type {
  NuxtDoctorManifest,
  NuxtResolvedMiddleware,
  NuxtResolvedRoute,
} from "../../../core/index.js";
import { walkAstFacts } from "../../../core/internal/facts.js";
import { nuxtAppInputSignature } from "../../../core/internal/nuxt-app-inputs.js";
import { captureClientOnlyRouteInputs } from "../../../core/internal/nuxt-route-inputs.js";
import { nuxtServerInventory } from "../../../core/internal/runtime-graph.js";
import { parseScriptResult } from "../../../core/internal/script.js";
import { parseSfcFile, parseVueScriptsResult } from "../../../core/internal/sfc.js";
import type { NuxtDoctorEvidence, NuxtManifestHost, ResolvedPageSource } from "./evidence.js";
import { asNuxt, toArray } from "./shared.js";

export function hasRootPageRouter(
  nuxt: NuxtManifestHost,
  evidence: NuxtDoctorEvidence | undefined,
) {
  const { app, experimental, router, runtimeConfig } = nuxt.options;
  const options = router?.options ?? {};
  return (
    app?.baseURL === "/" &&
    runtimeConfig?.app?.baseURL === "/" &&
    !experimental?.defaults?.nuxtLink?.trailingSlash &&
    !options.hashMode &&
    !Object.hasOwn(options, "history") &&
    !Object.hasOwn(options, "routes") &&
    usesBuiltInRouterOptions(nuxt, evidence)
  );
}

function usesBuiltInRouterOptions(
  nuxt: NuxtManifestHost,
  evidence: NuxtDoctorEvidence | undefined,
) {
  const builtInDir = resolve(nuxt.options.appDir ?? "", "../pages/runtime");
  return (
    evidence?.routerOptions?.files?.every(
      (file) =>
        file.optional === true &&
        typeof file.path === "string" &&
        dirname(file.path) === builtInDir &&
        /^router\.options\.[cm]?[jt]s$/.test(posix.basename(file.path)),
    ) === true
  );
}

export function clientOnlyRoutePages(
  nuxt: NuxtManifestHost,
  evidence: NuxtDoctorEvidence | undefined,
  srcDir: string,
): string[] | undefined {
  const pages = nuxt.options._spaOnlyPageSources;
  if (
    !Array.isArray(pages) ||
    !evidence?.routes ||
    !usesBuiltInRouterOptions(nuxt, evidence) ||
    Object.hasOwn(nuxt.options.router?.options ?? {}, "routes")
  )
    return;
  return pages.map((page) => resolve(srcDir, page));
}

export function clientOnlyRouteInputs(nuxt: NuxtManifestHost) {
  const { _layers, _installedModules } = nuxt.options;
  if (_layers?.length !== 1 || !_installedModules) return;
  if (
    _installedModules.some(
      ({ meta, entryPath }) =>
        meta?.name !== "vite-doctor" &&
        !(
          entryPath &&
          entryPath === meta?.name &&
          ["@nuxt/devtools", "@nuxt/devtools-onboard", "@nuxt/telemetry"].includes(entryPath)
        ) &&
        (entryPath || !meta?.name?.startsWith("nuxt:")),
    )
  )
    return;
  // A Nuxt with layers is a real instance, so the options below exist.
  const { rootDir, srcDir, dir, extensions } = asNuxt(nuxt).options;
  return captureClientOnlyRouteInputs(
    rootDir,
    resolve(srcDir, dir.modules || "modules"),
    extensions,
  );
}

export async function flattenResolvedPages(
  pages: NuxtApp["pages"],
  nuxt: Nuxt,
  parentFile: string | null = null,
  parentPath: string | null = "",
): Promise<NonNullable<NuxtDoctorManifest["pages"]>> {
  const flattened: NonNullable<NuxtDoctorManifest["pages"]> = [];
  for (const page of toArray(pages)) {
    const { path, file, name, mode } = page;
    const override = file ? await runtimePathOverride(file, nuxt) : undefined;
    const effectivePath = override === null ? null : (override ?? path);
    const fullPath =
      effectivePath === null || (!effectivePath.startsWith("/") && parentPath === null)
        ? null
        : effectivePath.startsWith("/") || !parentPath
          ? effectivePath
          : `${parentPath}${effectivePath && !parentPath.endsWith("/") ? "/" : ""}${effectivePath}`;
    flattened.push({ path, fullPath: fullPath ?? undefined, file, name, mode, parentFile });
    flattened.push(
      ...(await flattenResolvedPages(page.children, nuxt, file ?? parentFile, fullPath)),
    );
  }
  return flattened;
}

function isDefinePageMetaCall(node: Node | null | undefined): node is NodeOf<"CallExpression"> {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "definePageMeta"
  );
}

async function runtimePathOverride(file: string, nuxt: Nuxt): Promise<string | null | undefined> {
  try {
    const source = nuxt.vfs[file] ?? readFileSync(file, "utf8");
    const program = await parsePageMetaScript(file, source);
    if (!program) return program;
    const calls = program.body
      .filter((statement) => statement.type === "ExpressionStatement")
      .map((statement) => unwrapExpression(statement.expression, TYPE_AND_PARENS))
      .filter(isDefinePageMetaCall);
    if (calls.length !== 1) return null;
    const meta = unwrapExpression(calls.at(0)?.arguments.at(0), TYPE_AND_PARENS);
    if (meta?.type !== "ObjectExpression") return null;
    let override: string | null | undefined;
    for (const property of meta.properties) {
      if (property.type !== "Property" || property.computed) {
        override = null;
      } else if (propertyKey(property.key, false) === "path") {
        const value = unwrapExpression(property.value, TYPE_AND_PARENS);
        if (value.type !== "Literal") override = null;
        else if (value.value === null) override = undefined;
        else if (typeof value.value !== "string") override = null;
        else override = nuxt.options.experimental.scanPageMeta ? undefined : value.value;
      }
    }
    return override;
  } catch {
    return null;
  }
}

async function parsePageMetaScript(file: string, source: string) {
  let result: ReturnType<typeof parseScriptResult>;
  if (file.endsWith(".vue")) {
    if (!/\bdefinePageMeta\b|<script\b[^>]*\bsrc\s*=/.test(source)) return undefined;
    const { descriptor, errors } = await parseSfcFile(file, source);
    if (errors.length || descriptor.script?.src || descriptor.scriptSetup?.src) return null;
    result = parseVueScriptsResult(file, descriptor, source);
  } else {
    if (!/\.[cm]?[jt]sx?$/.test(file)) return null;
    if (!/\bdefinePageMeta\b/.test(source)) return undefined;
    result = parseScriptResult(file, source);
  }
  return result.errors.length ? null : result.ast;
}

const routeFields = new Set(["path", "name", "alias", "redirect"]);

export async function dynamicRouteFields(file: string, source: string): Promise<string[]> {
  try {
    const program = await parsePageMetaScript(file, source);
    if (program === undefined) return [];
    if (!program) return [...routeFields];
    const dynamic = new Set<string>();
    walkAstFacts(program, (node) => {
      if (!isDefinePageMetaCall(node)) return;
      const meta = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
      if (meta?.type !== "ObjectExpression") {
        for (const key of routeFields) dynamic.add(key);
        return;
      }
      for (const property of meta.properties) {
        if (property.type !== "Property") {
          for (const key of routeFields) dynamic.add(key);
          continue;
        }
        const key = unwrapExpression(property.key, TYPE_AND_PARENS);
        if (property.computed && key.type !== "Literal") {
          for (const field of routeFields) dynamic.add(field);
          continue;
        }
        const name = propertyKey(key, property.computed);
        if (
          name !== undefined &&
          routeFields.has(name) &&
          (property.computed || !isSerializablePageMeta(property.value))
        )
          dynamic.add(name);
      }
    });
    return [...dynamic];
  } catch {
    return [...routeFields];
  }
}

function isSerializablePageMeta(expression: Node | null | undefined): boolean {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  switch (node?.type) {
    case "Literal":
      return node.value === null || ["string", "number", "boolean"].includes(typeof node.value);
    case "UnaryExpression":
      return (
        ["+", "-"].includes(node.operator) &&
        isNodeOf(node.argument, "Literal") &&
        typeof node.argument.value === "number"
      );
    case "ArrayExpression":
      return node.elements.every((element) => isSerializablePageMeta(element));
    case "ObjectExpression":
      return node.properties.every(
        (property) =>
          property.type === "Property" &&
          !property.computed &&
          property.kind === "init" &&
          !property.method &&
          isSerializablePageMeta(property.value),
      );
    default:
      return false;
  }
}

export function serializeMiddleware(
  rootDir: string,
  middleware: NuxtMiddleware[] = [],
): NuxtResolvedMiddleware[] {
  return middleware.flatMap((entry) =>
    typeof entry.name === "string" && typeof entry.path === "string"
      ? [{ name: entry.name, path: resolve(rootDir, entry.path), global: entry.global === true }]
      : [],
  );
}

// vue-router joins a relative child path onto its parent's full path.
export function serializeRoutes(
  rootDir: string,
  pages: NuxtPage[],
  sources: Map<string, ResolvedPageSource>,
  parentPath?: string,
  parentFiles: string[] = [],
): NuxtResolvedRoute[] {
  return pages.flatMap((page) => {
    const own = typeof page.path === "string" ? page.path : "";
    const path =
      parentPath === undefined || own.startsWith("/")
        ? own
        : parentPath + (own && (parentPath.endsWith("/") ? "" : "/") + own);
    let dynamic: string[] = [];
    const alias = [page.alias].flat().filter(Boolean);
    const route: NuxtResolvedRoute = { path, parentFiles };
    if (typeof page.name === "string") route.name = page.name;
    if (typeof page.file === "string") {
      route.file = resolve(rootDir, page.file);
      const source = sources.get(route.file);
      route.sourceHash = source?.hash;
      dynamic = source?.dynamic ?? [];
    }
    if (page.redirect !== undefined) route.redirect = page.redirect;
    if (alias.length) route.alias = alias;
    if (dynamic.length) route.dynamic = [...dynamic];
    const ancestors = route.file ? [...parentFiles, route.file] : parentFiles;
    return [route, ...serializeRoutes(rootDir, page.children ?? [], sources, path, ancestors)];
  });
}

export function flattenPages<Page extends { children?: readonly Page[] }>(
  pages: readonly Page[],
): Page[] {
  return pages.flatMap((page) => [page, ...flattenPages(page.children ?? [])]);
}

export function capturePageInputs(nuxt: NuxtManifestHost, evidence: NuxtDoctorEvidence) {
  const root = nuxt.options.rootDir ?? process.cwd();
  evidence.routeRulePageMtimes = Object.fromEntries(
    (evidence.pages ?? []).flatMap(({ file }) => {
      if (!file) return [];
      const path = resolve(root, file);
      return [[relative(root, path), statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null]];
    }),
  );
  const pageDirectories = nuxt.options._layers
    ? getLayerDirectories(asNuxt(nuxt)).map(({ appPages }) => appPages)
    : [];
  evidence.routeRulePageInventory = Object.fromEntries(
    pageDirectories.map((directory) => [relative(root, directory), nuxtServerInventory(directory)]),
  );
}

export function pageDiscoveryPatterns(nuxt: Nuxt): string[] {
  return [
    (typeof nuxt.options.pages === "object" ? nuxt.options.pages.pattern : undefined) ??
      `**/*{${nuxt.options.extensions.join(",")}}`,
  ].flat();
}

export function captureRouteDiscoveryInputs(
  nuxt: Nuxt,
  pages: NonNullable<NuxtDoctorManifest["pages"]>,
) {
  const root = nuxt.options.rootDir;
  const layers = getLayerDirectories(nuxt);
  const extensions = nuxt.options.extensions;
  const patterns = pageDiscoveryPatterns(nuxt);
  const routerEntries = new Set([
    ...layers.map(({ app }) => join(app, "router.options")),
    ...nuxt.options._layers.map(({ config }) =>
      resolve(config.srcDir, config.dir?.app || "app", "router.options"),
    ),
  ]);
  const files = new Set([
    ...layers.map(({ root }) => join(root, ".nuxtignore")),
    ...pages.flatMap(({ file }) => (file ? [resolve(root, file)] : [])),
    ...[...routerEntries].flatMap((entry) => [
      entry,
      ...extensions.flatMap((extension) => [entry + extension, join(entry, "index" + extension)]),
    ]),
  ]);
  const inputs = {
    directories: layers.map(({ appPages }) => ({ directory: relative(root, appPages), patterns })),
    files: [...files].map((file) => relative(root, file)),
    ignore: {
      roots: layers.map((layer) => relative(root, layer.root)),
      patterns: resolveIgnorePatterns(),
      options: nuxt.options.ignoreOptions,
    },
  };
  const signature = nuxtAppInputSignature(root, inputs);
  return signature ? { ...inputs, signature } : undefined;
}
