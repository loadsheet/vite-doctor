import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, normalize, resolve } from "pathe";
import { minVersion, validRange } from "semver";
import { parse } from "yaml";
import type { RuleContext } from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import {
  findDefaultNuxtModuleDefinition,
  packageModuleCandidates,
} from "../../../core/internal/nuxt-module-inventory.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { parseScript, parseScriptResult } from "../../../core/internal/script.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import { isRecord } from "../../../core/internal/utils.js";
import {
  scopeProgram,
  memberName,
  propertyKey,
  propertyName,
  scopeNode,
  staticString,
  walk,
  type Node,
} from "../../../core/ast.js";
import type {
  Declaration,
  ExportAllDeclaration,
  ExportNamedDeclaration,
  ExportSpecifier,
  Expression,
  ImportDeclaration,
  ImportDeclarationSpecifier,
  ModuleExportName,
} from "oxc-parser";

export interface PackageManifest {
  name?: string;
  private?: boolean;
  main?: string;
  module?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface OwningPackage {
  /** Absolute package directory. */
  dir: string;
  /** The file's path inside the package. */
  path: string;
  framework: string;
  manifest: PackageManifest;
}

const RUNTIME_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

/** Tests, fixtures, examples and scripts run in the package's own workspace, not in a Nitro app. */
const NON_RUNTIME_DIR =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures?|examples?|playground|e2e|bench|scripts)\//;
const NON_RUNTIME_FILE =
  /(?:\.(?:test|spec|bench|test-d)\.[cm]?[jt]sx?|\.d\.[cm]?ts|\.config\.[cm]?[jt]s)$/;

export function owningPackage(ctx: RuleContext): OwningPackage | undefined {
  const relativePath = ctx.file.relativePath.replace(/\\/g, "/");
  const packages = projectWorkspacePackages(ctx.project);
  const root = owningWorkspacePackage(packages, relativePath);
  const dir = resolve(ctx.project.root, root);
  const manifest = ctx.fs.readJson(join(dir, "package.json"));
  if (!isRecord(manifest)) return undefined;
  return {
    dir,
    path: root === "." ? relativePath : relativePath.slice(root.length + 1),
    framework: packages.find((item) => item.root === root)?.framework ?? ctx.project.framework,
    manifest,
  };
}

/** A file the package ships to its consumers, as opposed to its tests, examples, or config. */
export function isPackageRuntimeSource(owner: OwningPackage): boolean {
  return !NON_RUNTIME_DIR.test(owner.path) && !NON_RUNTIME_FILE.test(owner.path);
}

export function isLibrary(manifest: PackageManifest): boolean {
  return manifest.exports !== undefined || !!manifest.main || !!manifest.module;
}

/** Where the manifest declares `name`, runtime fields first. */
export function declaredIn(manifest: PackageManifest, name: string) {
  return [...RUNTIME_FIELDS, "devDependencies" as const].filter(
    (field) => typeof manifest[field]?.[name] === "string",
  );
}

export function runtimeDeclaration(manifest: PackageManifest, name: string): string | undefined {
  for (const field of RUNTIME_FIELDS) {
    const value = manifest[field]?.[name];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Whether a declared `nitro` range admits only Nitro 3 or later. `catalog:` ranges resolve through
 * `pnpm-workspace.yaml`; opaque declarations do not prove a minimum supported version.
 */
export function declaresOnlyNitro3(ctx: RuleContext, declaration: string): boolean {
  return declaresAtLeastMajor(ctx, "nitro", declaration, 3);
}

function declaresAtLeastMajor(ctx: RuleContext, name: string, declaration: string, major: number) {
  const range = resolveCatalog(ctx, name, declaration)?.replace(/^npm:(?:@[^/]+\/)?[^@]+@/, "");
  if (!range || !validRange(range)) return false;
  const lowest = minVersion(range);
  return lowest !== null && lowest.major >= major;
}

/**
 * Whether the package declares a runtime that excludes Nitro 2: a `nitro` range of Nitro 3 or
 * later, or, without one, a `nuxt` range of Nuxt 5 or later. Nuxt 4 runs Nitro 2.
 */
export function declaresNitro3Host(ctx: RuleContext, manifest: PackageManifest): boolean {
  if (runtimeDeclaration(manifest, "nitropack") !== undefined) return false;
  const nitro = runtimeDeclaration(manifest, "nitro");
  if (nitro !== undefined) return declaresOnlyNitro3(ctx, nitro);
  const nuxt = runtimeDeclaration(manifest, "nuxt");
  return nuxt !== undefined && declaresAtLeastMajor(ctx, "nuxt", nuxt, 5);
}

const SERVER_HANDLERS = new Set(["addServerHandler", "addDevServerHandler"]);
const SERVER_PLUGINS = new Set(["addServerPlugin", "addNitroPlugin"]);
const NITRO_HANDLER_VARIANTS = ["nitro3", "nuxt", "nitro2"];
const NITRO_PLUGIN_VARIANTS = ["nitro3", "nitro2"];
const SCRIPT_EXTENSIONS = [".ts", ".mts", ".js", ".mjs"];

/**
 * Whether `file` is server runtime that a Nuxt module package in `owner` adds to the app's Nitro:
 * a file in its module's `runtime/server` directory, or one its module entry passes to
 * `addServerHandler`, `addDevServerHandler`, `addNitroPlugin` or `addServerPlugin` through `createResolver` or
 * `new URL(..., import.meta.url)`.
 */
export function moduleServerRuntime(
  ctx: RuleContext,
  owner: OwningPackage,
): "server" | "unselected" | undefined {
  const entry = packageModuleEntry(ctx, owner);
  if (!entry) return undefined;
  const file = ctx.file.path;
  const { selected, unselected } = registeredServerFiles(ctx, entry);
  if (selected.has(file)) return "server";
  if (unselected.has(file)) return "unselected";
  if (isInside(join(entry, "..", "runtime", "server"), file)) return "server";
  return undefined;
}

/**
 * The source file of the Nuxt module a package ships: its main entry, as Project Inventory reads
 * it, or a subpath export such as `./nuxt` whose `dist` target builds from a `src` file that
 * default-exports `defineNuxtModule`.
 */
function packageModuleEntry(ctx: RuleContext, owner: OwningPackage): string | undefined {
  const key = `nitro:package-module:${owner.dir}`;
  const cached = ctx.cache.get<string | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const isModule = (source: string) => {
    const text = ctx.fs.readText(source);
    return Boolean(
      text?.includes("defineNuxtModule") &&
      findDefaultNuxtModuleDefinition(parseScript(source, text)),
    );
  };
  let entry = packageModuleCandidates(owner.dir, owner.manifest).find(isModule);
  const exports = owner.manifest.exports;
  if (!entry && isRecord(exports)) {
    for (const [subpath, target] of Object.entries(exports)) {
      if (subpath === "." || !subpath.startsWith("./")) continue;
      let value: unknown = target;
      while (isRecord(value)) value = value.import ?? value.default;
      const built =
        typeof value === "string" ? value.match(/^\.\/dist\/(.+)\.[cm]?js$/)?.[1] : undefined;
      const source = built && sourceFile(ctx, join(owner.dir, "src", `${built}.js`));
      if (!source || !isModule(source)) continue;
      entry = source;
      break;
    }
  }
  ctx.cache.set(key, entry ?? null);
  return entry;
}

interface RegisteredServerFiles {
  selected: Set<string>;
  unselected: Set<string>;
}

/** The module entry being read and the scope references of its source. */
interface ModuleEntry {
  ctx: RuleContext;
  file: string;
  references: ScriptScope["references"];
}

function registeredServerFiles(ctx: RuleContext, file: string): RegisteredServerFiles {
  const key = `nitro:module-server-files:${file}`;
  const cached = ctx.cache.get<RegisteredServerFiles>(key);
  if (cached) return cached;
  const text = ctx.fs.readText(file);
  const scope =
    text && /\badd(?:(?:Dev)?ServerHandler|(?:Nitro|Server)Plugin)\b/.test(text)
      ? analyzeScript(text, scopeDialect(file))
      : null;
  const files: RegisteredServerFiles = { selected: new Set(), unselected: new Set() };
  if (scope) {
    const program = scopeProgram(scope);
    const entry: ModuleEntry = { ctx, file, references: scope.references };
    walk(program, (node) => {
      if (node.type !== "CallExpression") return;
      const name = kitImport(entry, node.callee);
      if (!name) return;
      const argument = node.arguments.at(0);
      if (SERVER_PLUGINS.has(name)) addRegistration(entry, files, argument, NITRO_PLUGIN_VARIANTS);
      if (SERVER_HANDLERS.has(name))
        addRegistration(entry, files, objectProperty(argument, "handler"), NITRO_HANDLER_VARIANTS);
    });
  }
  ctx.cache.set(key, files);
  return files;
}

function singleDefinition(entry: ModuleEntry, node: Node | undefined) {
  const defs = entry.references.get(node)?.resolved?.defs;
  return defs?.length === 1 ? defs.at(0) : undefined;
}

/** The name `node` imports from one of `sources`: `name` or `namespace.name`. */
function importedNameFrom(
  entry: ModuleEntry,
  node: Node | undefined,
  sources: string[],
): string | undefined {
  const member = node?.type === "MemberExpression" ? node : undefined;
  const def = singleDefinition(entry, member ? member.object : node);
  if (
    def?.type !== "ImportBinding" ||
    def.parent.type !== "ImportDeclaration" ||
    !sources.includes(def.parent.source.value) ||
    def.parent.importKind === "type"
  )
    return;
  if (!member)
    return def.node.type === "ImportSpecifier" && def.node.importKind !== "type"
      ? propertyKey(scopeNode(def.node.imported), false)
      : undefined;
  if (!member.computed && def.node.type === "ImportNamespaceSpecifier") return memberName(member);
}

function kitImport(entry: ModuleEntry, node: Node | undefined) {
  return importedNameFrom(entry, node, ["@nuxt/kit", "nuxt/kit"]);
}

/** The URL `import.meta.url` or `new URL("path", base)` evaluates to in the module entry. */
function staticUrl(entry: ModuleEntry, node: Node | undefined): URL | undefined {
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property.name === "url" &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta"
  )
    return pathToFileURL(entry.file);
  if (
    node?.type !== "NewExpression" ||
    node.callee.type !== "Identifier" ||
    node.callee.name !== "URL" ||
    entry.references.get(node.callee)?.resolved?.defs.length ||
    node.arguments.length !== 2
  )
    return;
  const base = staticUrl(entry, node.arguments.at(1));
  const path = staticString(node.arguments.at(0));
  if (base && path !== undefined) return new URL(path, base);
}

function urlPath(entry: ModuleEntry, node: Node | undefined) {
  try {
    const value = staticUrl(entry, node);
    return value?.protocol === "file:" ? normalize(fileURLToPath(value)) : undefined;
  } catch {
    return undefined;
  }
}

/** The `url` of `fileURLToPath(url)`, imported from `node:url`. */
function fileUrlToPathArgument(entry: ModuleEntry, node: Node | undefined): Node | undefined {
  if (
    node?.type === "CallExpression" &&
    importedNameFrom(entry, node.callee, ["node:url", "url"]) === "fileURLToPath" &&
    node.arguments.length === 1
  )
    return node.arguments.at(0);
}

/** The directory `createResolver(...)` resolves from. */
function resolverBase(entry: ModuleEntry, node: Node | null | undefined) {
  if (
    node?.type !== "CallExpression" ||
    kitImport(entry, node.callee) !== "createResolver" ||
    node.arguments.length !== 1
  )
    return;
  const argument = node.arguments.at(0);
  const fileUrl = fileUrlToPathArgument(entry, argument);
  if (fileUrl) return urlPath(entry, fileUrl);
  const path = urlPath(entry, argument);
  return path && dirname(path);
}

/** The path a registration names: a URL, or a `resolve(...)` call of a `createResolver` result. */
function registeredPath(entry: ModuleEntry, node: Node | undefined): string | undefined {
  if (node?.type !== "CallExpression") return urlPath(entry, node);
  const fileUrl = fileUrlToPathArgument(entry, node);
  if (fileUrl) return urlPath(entry, fileUrl);
  const callee = node.callee;
  const resolveCall =
    callee.type === "MemberExpression" && !callee.computed && callee.property.name === "resolve"
      ? callee
      : undefined;
  const receiver = resolveCall ? resolveCall.object : callee;
  const directBase = resolveCall && resolverBase(entry, receiver);
  const def = singleDefinition(entry, receiver);
  const variable = def?.type === "Variable" && def.parent.kind === "const" ? def : undefined;
  const declarator = variable && scopeNode(variable.node);
  const declared = declarator?.type === "VariableDeclarator" ? declarator : undefined;
  const destructured =
    declared?.id.type === "ObjectPattern" &&
    declared.id.properties.some(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        propertyName(property) === "resolve" &&
        property.value === scopeNode(variable?.name),
    );
  const base =
    directBase ||
    ((resolveCall ? declared?.id.type === "Identifier" : destructured)
      ? resolverBase(entry, declared?.init)
      : undefined);
  const paths = node.arguments.map((argument) => staticString(argument));
  if (base && paths.length && paths.every((path) => path !== undefined))
    return resolve(base, ...paths);
}

function addRegisteredFile(entry: ModuleEntry, value: Node | undefined, into: Set<string>) {
  const path = registeredPath(entry, value);
  const file = path && sourceFile(entry.ctx, path);
  if (file) into.add(file);
}

/** A path, or an object of per-runtime variants where the first of `precedence` wins. */
function addRegistration(
  entry: ModuleEntry,
  files: RegisteredServerFiles,
  value: Node | undefined,
  precedence: string[],
) {
  if (value?.type !== "ObjectExpression") {
    addRegisteredFile(entry, value, files.selected);
    return;
  }
  if (
    value.properties.some(
      (property) =>
        property.type !== "Property" ||
        property.computed ||
        !precedence.includes(propertyName(property) ?? ""),
    )
  )
    return;
  const [selected, ...unselected] = precedence
    .map((name) => objectProperty(value, name))
    .filter((variant) => variant !== undefined);
  addRegisteredFile(entry, selected, files.selected);
  for (const variant of unselected) addRegisteredFile(entry, variant, files.unselected);
}

export function objectProperty(
  node: Node | null | undefined,
  name: string,
): Expression | undefined {
  if (node?.type !== "ObjectExpression") return undefined;
  const property = node.properties.findLast(
    (property) =>
      property.type === "SpreadElement" || property.computed || propertyName(property) === name,
  );
  return property?.type === "Property" && !property.computed ? property.value : undefined;
}

/** The source file a registered path names; the module builder emits `.js` for `.ts` sources. */
export function sourceFile(ctx: RuleContext, path: string): string | undefined {
  const base = path.replace(/\.[cm]?js$/, "");
  const candidates = [
    path,
    ...SCRIPT_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...SCRIPT_EXTENSIONS.map((extension) => join(path, `index${extension}`)),
  ];
  return candidates.find((candidate) => ctx.fs.stat(candidate)?.isFile());
}

// Unlike the `relative`-based copies in nitro-config and require-absolute-generated-paths, this
// compares the raw prefix, so `dir` must already be normalized.
function isInside(dir: string, file: string) {
  return file.startsWith(`${dir}/`);
}

function resolveCatalog(ctx: RuleContext, name: string, declaration: string) {
  if (!declaration.startsWith("catalog:")) return declaration;
  const workspace = ctx.cache.get<unknown>("nitro:pnpm-workspace") ?? readWorkspace(ctx);
  const catalogName = declaration.slice("catalog:".length) || "default";
  const catalogs = isRecord(workspace) && isRecord(workspace.catalogs) ? workspace.catalogs : {};
  const catalog =
    catalogName === "default" && isRecord(workspace) && isRecord(workspace.catalog)
      ? workspace.catalog
      : catalogs[catalogName];
  const value = isRecord(catalog) ? catalog[name] : undefined;
  return typeof value === "string" ? value : undefined;
}

function readWorkspace(ctx: RuleContext): unknown {
  const text = ctx.fs.readText(join(ctx.project.root, "pnpm-workspace.yaml"));
  let value: unknown = null;
  try {
    value = text === undefined ? null : parse(text);
  } catch {
    value = null;
  }
  ctx.cache.set("nitro:pnpm-workspace", value);
  return value;
}

export interface NitroH3Exports {
  /** Names `nitro/h3` exports at runtime. */
  names: Set<string>;
  /** `nitro/h3` re-exports every name of an h3 package, so namespaces and types carry over. */
  reexportsH3: boolean;
}

/**
 * The runtime exports of `nitro/h3` in the Nitro installed for `dir`, read from the installed
 * files. `undefined` when Nitro is not installed or its `h3` entry cannot be read statically.
 */
export function installedNitroH3Exports(ctx: RuleContext, dir: string): NitroH3Exports | undefined {
  const key = `nitro:h3-exports:${dir}`;
  const cached = ctx.cache.get<NitroH3Exports | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const nitro = resolvePackage(ctx, "nitro", dir);
  const entry = nitro && packageEntry(nitro.manifest, "./h3");
  const result = nitro && entry ? moduleExports(ctx, join(nitro.dir, entry), 0) : undefined;
  const value =
    result && result.names.size
      ? { names: result.names, reexportsH3: result.starSources.has("h3") }
      : undefined;
  ctx.cache.set(key, value ?? null);
  return value;
}

interface ModuleExports {
  names: Set<string>;
  /** Bare package names re-exported with `export *`. */
  starSources: Set<string>;
}

function moduleExports(ctx: RuleContext, file: string, depth: number): ModuleExports | undefined {
  const text = ctx.fs.readText(file);
  const ast = text === undefined ? null : parseScriptResult(file, text).ast;
  if (!ast || depth > 3) return undefined;
  const names = new Set<string>();
  const starSources = new Set<string>();
  for (const statement of ast.body) {
    if (statement.type === "ExportDefaultDeclaration") names.add("default");
    if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind === "type") continue;
        names.add(moduleExportName(specifier.exported));
      }
      for (const name of declarationNames(statement.declaration)) names.add(name);
    }
    if (statement.type !== "ExportAllDeclaration" || statement.exportKind === "type") continue;
    const source = statement.source.value;
    if (statement.exported) {
      names.add(moduleExportName(statement.exported));
      continue;
    }
    let target: string | undefined;
    if (source.startsWith(".")) target = resolve(file, "..", source);
    else {
      const pkg = resolvePackage(ctx, source, resolve(file, ".."));
      const entry = pkg && packageEntry(pkg.manifest, ".");
      target = pkg && entry ? join(pkg.dir, entry) : undefined;
      if (target) starSources.add(source);
    }
    const nested = target ? moduleExports(ctx, target, depth + 1) : undefined;
    if (!nested) return undefined;
    for (const name of nested.names) if (name !== "default") names.add(name);
    for (const name of nested.starSources) starSources.add(name);
  }
  return { names, starSources };
}

/** The name an import or export specifier spells: `a` or `"a"`. */
export function moduleExportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

// Unlike require-default-handler's copy, destructured `export const { a } = x` names are skipped.
function declarationNames(declaration: Declaration | null): string[] {
  if (!declaration) return [];
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item) =>
      item.id.type === "Identifier" ? [item.id.name] : [],
    );
  return declaration.id?.type === "Identifier" ? [declaration.id.name] : [];
}

/** Node resolution of `name/package.json` from `from`, through the run's tracked file system. */
function resolvePackage(ctx: RuleContext, name: string, from: string) {
  let dir = ctx.fs.realpath(from) ?? from;
  for (;;) {
    if (!dir.endsWith("/node_modules")) {
      const candidate = join(dir, "node_modules", name);
      const manifest = ctx.fs.readJson(join(candidate, "package.json"));
      if (isRecord(manifest)) return { dir: ctx.fs.realpath(candidate) ?? candidate, manifest };
    }
    const parent = resolve(dir, "..");
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function packageEntry(manifest: Record<string, unknown>, subpath: string): string | undefined {
  const exports = manifest.exports;
  let target: unknown =
    isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."))
      ? exports[subpath]
      : subpath === "."
        ? (exports ?? manifest.module ?? manifest.main)
        : undefined;
  while (isRecord(target)) target = target.default ?? target.import ?? target.node;
  return typeof target === "string" ? target : undefined;
}

export type ModuleReference = ImportDeclaration | ExportNamedDeclaration | ExportAllDeclaration;

/** The import and re-export declarations: the statements that name a module `source`. */
export function isModuleReference(node: Node): node is ModuleReference {
  return (
    node.type === "ImportDeclaration" ||
    node.type === "ExportNamedDeclaration" ||
    node.type === "ExportAllDeclaration"
  );
}

/** A specifier written `type a` inside the braces. */
export function isTypeSpecifier(specifier: ImportDeclarationSpecifier | ExportSpecifier): boolean {
  if (specifier.type === "ImportSpecifier") return specifier.importKind === "type";
  return specifier.type === "ExportSpecifier" && specifier.exportKind === "type";
}

/** An import or re-export that loads no runtime value: `import type`, or only `type` specifiers. */
export function isTypeOnlyModuleReference(node: ModuleReference): boolean {
  if ((node.type === "ImportDeclaration" ? node.importKind : node.exportKind) === "type")
    return true;
  if (node.type === "ExportAllDeclaration") return false;
  const specifiers: (ImportDeclarationSpecifier | ExportSpecifier)[] = node.specifiers;
  // `export {} from "h3"` and `import "h3"` still load the module.
  return specifiers.length > 0 && specifiers.every(isTypeSpecifier);
}
