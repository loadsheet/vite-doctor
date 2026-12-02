import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import type {
  ComponentUsageGraph,
  ImportGraph,
  ImportGraphEdge,
  SourceRange,
  RuleContext,
  NuxtProjectInfo,
  TemplateAstNode,
  TemplateRootNode,
} from "../../../../core/index.js";
// oxlint-disable-next-line no-restricted-imports -- callers must respect the authored source exclusions.
import { DEFAULT_EXCLUDE } from "../../../../core/internal/source-inventory.js";
import {
  isClientGuardedExecution,
  isClientOnlyNuxtHookCallback,
  isDeferredVueWatcherCallback,
  isDeferredVueUseWatcherCallback,
  isFrameworkApiReference,
} from "../../../../core/internal/doctor-helpers.js";
import { createLocalEvidence, expression } from "../../../typescript/rules/local-evidence.js";
import { loadVueCompilerSfc } from "../../../../core/internal/lazy-parsers.js";
import { parseVueScripts } from "../../../../core/internal/sfc.js";
import {
  parseTemplateExpression,
  parseTemplateParameter,
  SFC_TEMPLATE_PARSE_OPTIONS,
  templateAstFromDescriptor,
} from "../../../../core/internal/template.js";
import { parseScript } from "../../../../core/internal/script.js";
import {
  autoRegisteredNuxtLayers,
  readExportedNuxtOption,
} from "../../../../core/internal/runtime-graph.js";
import { getNodeVisitorKeys } from "../../../../core/internal/visitor-keys.js";
import { tagCandidates } from "../../../../core/internal/component-facts.js";
import {
  nearestFunctionOrProgram,
  TemplateNodeType,
  templateExpressionReferences,
  type AnyNode,
} from "../../../../core/rule-authoring.js";
import {
  requestImportName,
  staticRequestString,
} from "../../../../core/internal/request-values.js";
import { isClientOnlyPath, isClientPluginRegistration } from "./client-only-files.js";
import { pageNeverRendersOnServer } from "../../../../core/internal/route-rules.js";
import {
  NUXT_CONFIG_FILES,
  readNuxtAppSourceDirectory,
  readNuxtConfigFile,
} from "./app-source-directory.js";
import {
  isExplicitPlugin,
  isNuxtSsrEntryPath,
  isNuxtStoryPath,
  nuxtSourcePath,
} from "./file-classification.js";
import { isVueUseClientCallbackRegistration } from "./vueuse-callback-evidence.js";
import { initiallyInactiveTemplateBranches, isRenderedTemplateName } from "./execution-evidence.js";

const SOURCE_GLOB = "**/*.{vue,ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const SOURCE_EXCLUDE = [...DEFAULT_EXCLUDE, "**/*.config.*", "**/{scripts,build}/**"];
// Nuxt runs these callbacks while it renders a request on the server.
const SSR_CALLBACK_CALLEES = new Set(["defineNuxtPlugin", "defineNuxtRouteMiddleware"]);
const AUTO_IMPORTED_PATH = /(?:^|\/)(?:utils|composables)\/(?:[^/]+|[^/]+\/index)\.[cm]?[jt]sx?$/;
const MAX_DEPTH = 4;

interface Source {
  file: string;
  text: string;
  program: AnyNode;
  template: TemplateRootNode | null;
  isModule: boolean;
  setupRange?: readonly [number, number];
}

/** Where a function runs or escapes: a call, an argument, a template render call, or a binding. */
interface Use {
  source: Source;
  node: AnyNode;
  callee: string;
  rendered?: boolean;
  passed?: boolean;
}

/** A name in scope whose value holds the traced function at `path`: `[]` is the function itself. */
interface Root {
  name: string;
  path: string[];
}

/** Shared across one trace, so following consumers terminates. */
interface Trace {
  ctx: RuleContext;
  seen: Set<string>;
  hops: number;
  registrationReferences?: Set<AnyNode>;
  positive?: boolean;
}

interface Owner {
  name: string;
  target?: AnyNode;
  /** Names other modules import it by, `default` included. */
  exports: string[];
  exportPaths?: { name: string; paths: string[][] };
  registrationReferences?: Set<AnyNode>;
}

/** A call that runs the function holding a browser global while Nuxt renders on the server. */
export interface SsrCaller {
  file: string;
  line: number;
  callee: string;
  range: SourceRange;
  via?: SsrCaller[];
  imports?: readonly ImportGraphEdge[];
}

/**
 * The call that runs the plain function holding this browser global during SSR, `null` when no
 * call does, or `undefined` when the global is not inside such a function. A function passed as an
 * argument or bound to a component prop counts as used there; one stored in an object, exposed, or
 * provided is not SSR evidence, because Doctor cannot resolve who calls it.
 */
export function browserGlobalSsrCaller(
  ctx: RuleContext,
  node: AnyNode,
  graph?: ImportGraph,
  initialRender = false,
): SsrCaller | null | undefined {
  if (!ctx.file.scriptAst) return undefined;
  const fn = outermostFunction(node);
  if (!fn) return undefined;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: ctx.file.templateAst ?? null,
    isModule: !ctx.file.isVueSfc,
  };
  const entry = clientPluginEntryOwner(ctx, source, fn);
  const owner = entry ?? functionOwner(fn);
  if (
    !owner ||
    (!entry && isComposableName(owner.name) && !requiresNuxtSsrProof(ctx)) ||
    (!source.isModule && owner.exports.length)
  )
    return undefined;
  const caller = findSsrCaller(ctx, source, owner, new Set(), 0, initialRender, graph);
  return entry ? (caller ?? null) : caller;
}

export function provenBrowserGlobalSsrCaller(ctx: RuleContext, node: AnyNode) {
  if (!ctx.file.scriptAst) return undefined;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: ctx.file.templateAst ?? null,
    isModule: !ctx.file.isVueSfc,
  };
  return ssrCallSite(ctx, { source, node, callee: "" }, new Set(), 0, false, undefined, true);
}

export function requiresNuxtSsrProof(ctx: RuleContext) {
  return (
    isClientPluginRegistration(ctx, ctx.file.path) ||
    (isNuxtStoryPath(ctx.file.relativePath) && !isExplicitPlugin(ctx))
  );
}

export function ssrImportPath(
  ctx: RuleContext,
  file: string,
  graph?: ImportGraph,
): ImportGraphEdge[] | undefined {
  const pending = [file];
  const nextEdge = new Map<string, ImportGraphEdge | undefined>([[file, undefined]]);
  for (const path of pending) {
    if (isClientOnlyPath(path)) continue;
    if (isNuxtSsrEntryPath(ctx, path)) {
      const imports = [];
      for (let edge = nextEdge.get(path); edge; edge = nextEdge.get(edge.to!)) imports.push(edge);
      return imports;
    }
    for (const edge of graph?.importersOf(path) ?? []) {
      if (
        edge.typeOnly ||
        edge.kind === "dynamic-import" ||
        edge.autoImportBundle === "nitro" ||
        nextEdge.has(edge.from)
      )
        continue;
      nextEdge.set(edge.from, edge);
      pending.push(edge.from);
    }
  }
  return undefined;
}

/**
 * Whether anything can call the top-level plain function of a script module that holds `node`.
 * It is `false` only when nothing else in the module names the function and no source file of its
 * app or package imports or auto-imports it. Tests, scripts and config files are not source files
 * here, so a helper only they call has no caller. `undefined` means `node` is not directly inside
 * such a function, so the caller decides from the file alone.
 */
export function topLevelFunctionHasCaller(ctx: RuleContext, node: AnyNode): boolean | undefined {
  if (ctx.file.isVueSfc || !ctx.file.scriptAst) return undefined;
  const fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return undefined;
  const declaration = fn.type === "FunctionDeclaration" ? fn : fn.__doctorParent?.__doctorParent;
  const parent = declaration?.__doctorParent;
  if (
    parent?.type !== "Program" &&
    !(parent?.type === "ExportNamedDeclaration" && parent.__doctorParent?.type === "Program")
  )
    return undefined;
  const owner = functionOwner(fn);
  if (!owner) return undefined;
  if (namedOutsideDeclaration(ctx.file.scriptAst, owner.name)) return true;
  if (!owner.exports.length) return false;
  const target = ctx.file.path;
  const root = sourceRoot(ctx, target);
  const publicNames = owner.exports.flatMap((name) => autoImportNames(ctx, target, root, name));
  const names = new Set([
    owner.name,
    ...owner.exports.filter((name) => name !== "default"),
    ...publicNames,
  ]);
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names].map(escapeRegExp).join("|")})(?![\\w$])`,
    "g",
  );
  const moduleStem = moduleName(target);
  for (const file of sourceFiles(ctx, root)) {
    if (file === target) continue;
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const mentionedNames = new Set(Array.from(text.matchAll(mentions), ([name]) => name));
    if (!mentionedNames.size && !/\b(?:import|export)\b/.test(text)) continue;
    const caller = parsedSource(ctx, file, text);
    if (!caller) {
      if (mentionedNames.size || text.includes(moduleStem)) return true;
      continue;
    }
    const callerInventory = callerNuxt(ctx, file);
    const matchesImport = (specifier: string) =>
      resolvesTo(ctx, specifier, file, target, callerInventory);
    if (
      owner.exports.some((name) => importedNames(caller.program, name, matchesImport).length) ||
      publicNames.some(
        (name) => importedNames(caller.program, name, (id) => id === "#imports").length,
      ) ||
      moduleExposesFunction(caller.program, owner.exports, matchesImport) ||
      [...mentionedNames].some((name) => !declares(caller.program, name))
    )
      return true;
  }
  return false;
}

function namedOutsideDeclaration(program: AnyNode, name: string): boolean {
  let found = false;
  const visit = (node: AnyNode, parent: AnyNode) => {
    if (found || !node || typeof node.type !== "string") return;
    if (node.type === "Identifier" && node.name === name && !isBindingName(node, parent)) {
      found = true;
      return;
    }
    for (const key of getNodeVisitorKeys(node)) {
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) visit(child, node);
    }
  };
  visit(program, null);
  return found;
}

function isBindingName(node: AnyNode, parent: AnyNode): boolean {
  switch (parent?.type) {
    case "FunctionDeclaration":
    case "VariableDeclarator":
      return parent.id === node;
    case "ExportSpecifier":
      return true;
    case "MemberExpression":
      return parent.property === node && !parent.computed;
    case "Property":
      return parent.key === node && !parent.computed && !parent.shorthand;
    default:
      return false;
  }
}

function moduleExposesFunction(
  program: AnyNode,
  names: string[],
  matchesImport: (specifier: string) => boolean,
): boolean {
  return (program.body ?? []).some((statement: AnyNode) => {
    if (statement.importKind === "type" || statement.exportKind === "type") return false;
    if (!matchesImport(String(statement.source?.value ?? ""))) return false;
    switch (statement.type) {
      case "ImportDeclaration":
        return statement.specifiers?.some(
          (item: AnyNode) => item.type === "ImportNamespaceSpecifier",
        );
      case "ExportAllDeclaration":
        return statement.exported || names.some((name) => name !== "default");
      case "ExportNamedDeclaration":
        return statement.specifiers?.some(
          (item: AnyNode) =>
            item.exportKind !== "type" && names.includes(item.local?.name ?? item.local?.value),
        );
      default:
        return false;
    }
  });
}

export function hasOnlyClientCallers(ctx: RuleContext, node: AnyNode): boolean {
  if (ctx.file.isVueSfc || !ctx.file.scriptAst) return false;
  const fn = outermostFunction(node);
  const owner = fn ? functionOwner(fn) : null;
  if (!owner?.exports.length) return false;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: null,
    isModule: true,
  };
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  const declaration = topLevelDeclarations(source.program).find(
    (item) => item?.name === owner.name,
  );
  let localUse = false;
  walk(source.program, (reference) => {
    if (reference.type !== "Identifier" || reference.name !== owner.name) return;
    const parent = reference.__doctorParent;
    if (
      reference !== declaration &&
      parent?.type !== "ExportSpecifier" &&
      parent?.type !== "ExportDefaultDeclaration"
    )
      localUse = true;
  });
  if (localUse) return false;
  const root = resolve(ctx.project.root);
  const autoImported = AUTO_IMPORTED_PATH.test(relative(sourceRoot(ctx, source.file), source.file));
  const names = [owner.name, ...owner.exports.filter((name) => name !== "default")];
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names, moduleName(source.file)].map(escapeRegExp).join("|")})(?![\\w$])`,
  );
  let clientUse = false;
  for (const file of sourceFiles(ctx, root)) {
    if (file === source.file) continue;
    const text = ctx.fs.readText(file);
    if (!text || !mentions.test(text)) continue;
    if (!isIsolatedClientPlugin(ctx, file, root)) return false;
    const caller = parsedSource(ctx, file, text);
    if (!caller) continue;
    const callerInventory = callerNuxt(ctx, file);
    const matchesImport = (specifier: string) =>
      resolvesTo(ctx, specifier, file, source.file, callerInventory);
    for (const name of owner.exports) {
      const locals = importedNames(caller.program, name, matchesImport);
      if (!locals.length && autoImported && name === owner.name && !declares(caller.program, name))
        locals.push(name);
      if (locals.some((local) => usesOf(trace, caller, local).length)) clientUse = true;
    }
  }
  return clientUse;
}

function isIsolatedClientPlugin(ctx: RuleContext, file: string, root: string): boolean {
  const key = `nuxt:browser-global-callers:isolated-client-plugin:${file}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const registered =
    isClientPluginRegistration(ctx, file) ||
    (!ctx.project.nuxt?.manifest?.resolvedPlugins &&
      /^plugins\/(?:[^/]+|[^/]+\/index)\.client\.[cm]?[jt]sx?$/.test(
        nuxtSourcePath(ctx, file) ?? "",
      ));
  const isolated = registered && !hasDirectModuleReference(ctx, file, root);
  ctx.cache.set(key, isolated);
  return isolated;
}

function hasDirectModuleReference(ctx: RuleContext, target: string, root: string): boolean {
  const names = [moduleName(target), dirname(target).split("/").at(-1) ?? ""];
  for (const file of sourceFiles(ctx, root)) {
    if (file === target) continue;
    const text = ctx.fs.readText(file);
    if (!text || (!names.some((name) => text.includes(name)) && !text.includes("\\"))) continue;
    const source = parsedSource(ctx, file, text);
    if (!source) return true;
    const callerInventory = callerNuxt(ctx, file);
    let referencesPlugin = false;
    walk(source.program, (node) => {
      if (
        (node.type === "ImportDeclaration" && node.importKind === "type") ||
        ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
          node.exportKind === "type")
      )
        return;
      const request =
        node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression"
          ? node.source
          : node.type === "CallExpression" && node.callee?.name === "require"
            ? node.arguments[0]
            : null;
      const specifier = staticRequestString(request);
      if (specifier && resolvesTo(ctx, specifier, file, target, callerInventory))
        referencesPlugin = true;
    });
    if (referencesPlugin) return true;
  }
  return false;
}

function outermostFunction(node: AnyNode): AnyNode {
  let fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return null;
  for (
    let outer = nearestFunctionOrProgram(fn.__doctorParent);
    outer && outer.type !== "Program";
    outer = nearestFunctionOrProgram(outer.__doctorParent)
  )
    fn = outer;
  return fn;
}

function clientPluginEntryOwner(ctx: RuleContext, source: Source, fn: AnyNode): Owner | null {
  if (!source.isModule) return null;
  const exported = source.program.body.find(
    (node: AnyNode) => node.type === "ExportDefaultDeclaration",
  );
  const entry = expression(exported?.declaration, true);
  const wrapped =
    entry?.type === "CallExpression" &&
    isFrameworkApiReference(
      entry.callee,
      "defineNuxtPlugin",
      /^(?:#app(?:\/nuxt)?|nuxt\/app)$/,
      callerNuxt(ctx, source.file),
    );
  const plugin = wrapped ? expression(entry.arguments[0], true) : entry;
  const setup =
    plugin?.type === "ObjectExpression" && wrapped ? pluginProperty(plugin, "setup") : plugin;
  const owner = functionOwner(fn);
  const matches = (value: AnyNode) => {
    const callback = expression(value, true);
    if (callback === fn) return true;
    if (callback?.type !== "Identifier" || !owner?.target) return false;
    const binding = localEvidence(source.program).binding(callback);
    return binding !== null && binding.node === owner.target && !binding.written;
  };
  const paths: string[][] = [];
  const registrationReferences = new Set<AnyNode>();
  const register = (callback: AnyNode, ...exportPaths: string[][]) => {
    if (!matches(callback)) return;
    paths.push(...exportPaths);
    const reference = expression(callback, true);
    if (reference?.type === "Identifier") registrationReferences.add(reference);
  };
  const objectPlugin = wrapped && plugin?.type === "ObjectExpression";
  if (objectPlugin) {
    register(setup, [], ["setup"]);
    const hooks = pluginProperty(plugin, "hooks");
    if (hooks?.type === "ObjectExpression") {
      for (const property of hooks.properties) {
        const name = pluginPropertyName(property);
        if (name !== null && pluginProperty(hooks, name) === property.value)
          register(property.value, ["hooks", name]);
      }
    }
  } else {
    register(setup, []);
  }
  if (!paths.length || !isClientPluginRegistration(ctx, source.file)) return null;
  return {
    name: owner?.name ?? fn.id?.name ?? "default",
    target: owner?.target ?? fn.id ?? fn,
    exports: [...new Set([...(owner?.exports ?? []), "default"])],
    exportPaths: { name: "default", paths },
    registrationReferences,
  };
}

function pluginPropertyName(property: AnyNode): string | null {
  return property.type === "Property" && (!property.computed || property.key?.type === "Literal")
    ? propertyName(property.key)
    : null;
}

function pluginProperty(object: AnyNode, name: string): AnyNode {
  for (const property of [...object.properties].reverse()) {
    const key = pluginPropertyName(property);
    if (key === null) return null;
    if (key === name) return property.kind === "init" ? property.value : null;
  }
  return null;
}

function findSsrCaller(
  ctx: RuleContext,
  source: Source,
  owner: Owner,
  visited: Set<string>,
  depth: number,
  initialRender: boolean,
  graph?: ImportGraph,
  positive = false,
): SsrCaller | null | undefined {
  const key = `${source.file}#${owner.target?.start ?? owner.name}`;
  if (depth > MAX_DEPTH) return undefined;
  if (visited.has(key)) return null;
  visited.add(key);
  const trace: Trace = {
    ctx,
    seen: new Set(),
    hops: 0,
    registrationReferences: owner.registrationReferences,
    positive,
  };
  let unresolved = false;
  for (const use of usesOf(trace, source, owner.name, owner.target)) {
    const found = ssrCallSite(ctx, use, visited, depth, initialRender, graph, positive);
    if (found) return found;
    unresolved ||= found === undefined;
  }
  for (const consumer of exportedFunctionConsumers(ctx, source, owner)) {
    const paths = owner.exportPaths?.name === consumer.name ? owner.exportPaths.paths : [[]];
    if (consumer.reexported) {
      const found = findSsrCaller(
        ctx,
        consumer.source,
        {
          name: `${consumer.reexported}#${consumer.name}`,
          exports: [consumer.reexported],
          exportPaths: { name: consumer.reexported, paths },
        },
        visited,
        depth + 1,
        initialRender,
        graph,
        positive,
      );
      if (found) return found;
      unresolved ||= found === undefined;
    }
    for (const local of consumer.locals) {
      for (const path of paths) {
        for (const use of usesOf(trace, consumer.source, local, undefined, path)) {
          const found = ssrCallSite(ctx, use, visited, depth, initialRender, graph, positive);
          if (found) return found;
          unresolved ||= found === undefined;
        }
      }
    }
  }
  return unresolved ? undefined : null;
}

function* exportedFunctionConsumers(
  ctx: RuleContext,
  source: Source,
  owner: Owner,
  includeUntraced = false,
) {
  if (!owner.exports.length || !source.isModule) return;
  const root = sourceRoot(ctx, source.file);
  const nuxt = callerNuxt(ctx, source.file);
  const publicNames = new Map(
    owner.exports.map((name) => [name, autoImportNames(ctx, source.file, root, name)]),
  );
  const names = owner.exports.filter((name) => name !== "default");
  const hasPublicNames = [...publicNames.values()].some((names) => names.length > 0);
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names, ...[...publicNames.values()].flat(), moduleName(source.file)].map(escapeRegExp).join("|")})(?![\\w$])`,
  );
  const roots = new Set([root, ...registeredLayerRoots(ctx, nuxt)]);
  for (const file of new Set([...roots].flatMap((dir) => sourceFiles(ctx, dir)))) {
    if (file === source.file) continue;
    const text = ctx.fs.readText(file);
    if (
      !text ||
      !(mentions.test(text) || (includeUntraced && hasPublicNames && text.includes("#imports")))
    )
      continue;
    const caller = parsedSource(ctx, file, text);
    if (!caller) continue;
    const callerInventory = callerNuxt(ctx, file);
    const matchesImport = (specifier: string) =>
      resolvesTo(ctx, specifier, file, source.file, callerInventory);
    for (const name of owner.exports) {
      const reexported = caller.isModule && reexportedName(caller.program, name, matchesImport);
      const locals = importedNames(caller.program, name, matchesImport);
      let untraced = includeUntraced && hasNamespaceReference(caller, name, matchesImport);
      if (nuxt ? callerInventory === nuxt : sourceRoot(ctx, file) === root) {
        const matchesAutoImports = (id: string) => id === "#imports";
        for (const publicName of publicNames.get(name) ?? []) {
          locals.push(...importedNames(caller.program, publicName, matchesAutoImports));
          if (callerInventory?.autoImportEnabled && !declares(caller.program, publicName))
            locals.push(publicName);
          untraced ||=
            includeUntraced && hasNamespaceReference(caller, publicName, matchesAutoImports);
        }
      }
      if (reexported || locals.length || untraced)
        yield { source: caller, name, reexported, locals, untraced };
    }
  }
}

export function storageComposableCallSites(ctx: RuleContext, fn: AnyNode) {
  const owner =
    functionOwner(fn) ??
    (fn.__doctorParent?.type === "ExportDefaultDeclaration"
      ? { name: "default", exports: ["default"] }
      : null);
  if (!owner?.exports.length || !ctx.file.scriptAst) return undefined;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: null,
    isModule: true,
  };
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  const sites = new Map<string, Use>();
  let partial = owner.target ? usesOf(trace, source, owner.name, owner.target).length > 0 : false;
  for (const consumer of exportedFunctionConsumers(ctx, source, owner, true)) {
    partial ||= Boolean(consumer.reexported || consumer.untraced) || consumer.source.isModule;
    for (const local of consumer.locals) {
      const { source: caller } = consumer;
      const binding =
        topLevelDeclarations(caller.program).find((node) => node?.name === local) ?? null;
      const evidence = localEvidence(caller.program);
      walk(caller.program, (node) => {
        if (
          node.type !== "Identifier" ||
          node.name !== local ||
          node === binding ||
          !isReference(node)
        )
          return;
        if ((evidence.binding(node)?.node ?? null) !== binding) return;
        const parent = node.__doctorParent;
        if (caller.isModule || parent?.type !== "CallExpression" || parent.callee !== node) {
          partial = true;
          return;
        }
        sites.set(`${caller.file}:${parent.start}`, {
          source: caller,
          node: parent,
          callee: local,
        });
      });
    }
  }
  return { sites: [...sites.values()], partial };
}

export function componentOnlyRendersOnClient(
  ctx: RuleContext,
  file: string,
  clientOnlyPage: (file: string, program: AnyNode) => boolean,
): boolean {
  const seen = new Set<string>();
  function visit(component: Source, depth: number): boolean {
    if (isClientOnlyPath(component.file) || clientOnlyPage(component.file, component.program))
      return true;
    if (
      depth > MAX_DEPTH ||
      seen.has(component.file) ||
      !nuxtComponentNames(ctx, component.file).size
    )
      return false;
    seen.add(component.file);
    try {
      let found = false;
      for (const consumer of componentConsumers(ctx, component, true)) {
        const registrations = optionsComponentRegistrations(
          consumer,
          callerNuxt(ctx, consumer.file),
        );
        const match = (tag: string) =>
          componentRenderMatch(ctx, consumer, { tag, tagType: COMPONENT }, component.file);
        const renders = (tag: string) => match(tag) !== undefined;
        const declarations = topLevelDeclarations(consumer.program);
        const registeredTags = new Set(
          [...registrations]
            .filter(([, binding]) =>
              rendersDeclaration(
                ctx,
                consumer,
                binding.name,
                declarations.find(
                  (node: AnyNode) => node?.name === binding.name && !isTypeImport(node),
                ),
                component.file,
              ),
            )
            .map(([tag]) => tag),
        );
        const setupBindings = componentSetupBindings(consumer);
        let serverUse = scriptUsesComponent(
          ctx,
          consumer,
          component.file,
          new Set(registrations.values()),
        );
        walkTemplate(consumer.template?.children ?? [], false, (node, skipped) => {
          if (node.type !== TemplateNodeType.ELEMENT || node.tagType !== COMPONENT) return;
          if (node.tag === "component" || node.tag === "Component") {
            const target = node.props.find((prop) =>
              prop.type === TemplateNodeType.ATTRIBUTE
                ? prop.name === "is"
                : prop.name === "bind" && prop.arg?.isStatic && prop.arg.content === "is",
            );
            const bound = target?.type === TemplateNodeType.DIRECTIVE ? target.exp : undefined;
            const value = bound && parseTemplateExpression(bound);
            const name =
              target?.type === TemplateNodeType.ATTRIBUTE
                ? (target.value?.content ?? null)
                : value?.type === "Literal" && typeof value.value === "string"
                  ? value.value
                  : null;
            if (name === null) {
              if (
                bound &&
                (registeredTags.size ||
                  bound.content
                    .split(/[^\w-]/)
                    .some(
                      (token) =>
                        nuxtComponentNames(ctx, component.file).has(normalizeTag(token)) ||
                        renders(token),
                    ))
              )
                serverUse ||= !skipped;
              return;
            }
            const tag = normalizeTag(name);
            if (!registeredTags.has(tag)) {
              if (!registrations.has(tag) && nuxtComponentNames(ctx, component.file).has(tag))
                serverUse ||= !skipped;
              return;
            }
          } else {
            const tag = normalizeTag(node.tag);
            const setupBinding = tagCandidates(node.tag).some((name) => setupBindings.has(name));
            if (registrations.has(tag) && !setupBinding) {
              if (!registeredTags.has(tag)) return;
            } else {
              const rendered = match(node.tag);
              if (!rendered) return;
              // A possible render can rule out the proof but never complete it.
              if (rendered === "possible") {
                serverUse ||= !skipped;
                return;
              }
            }
          }
          found = true;
          serverUse ||= !skipped;
        });
        if (serverUse && !visit(consumer, depth + 1)) return false;
      }
      return found;
    } finally {
      seen.delete(component.file);
    }
  }
  const source = readSource(ctx, file);
  return source !== null && visit(source, 0);
}

function componentSetupBindings(source: Source): Set<string> {
  const range = source.setupRange;
  if (!range) return new Set();
  return new Set(
    topLevelDeclarations(source.program).flatMap((node) => {
      if (node?.type !== "Identifier") return [];
      const specifier = node.__doctorParent;
      const statement = specifier?.__doctorParent;
      if (statement?.type === "ImportDeclaration")
        return statement.importKind !== "type" && specifier.importKind !== "type"
          ? [node.name]
          : [];
      return node.start >= range[0] && node.end <= range[1] ? [node.name] : [];
    }),
  );
}

function optionsComponentRegistrations(
  source: Source,
  nuxt?: NuxtProjectInfo,
): Map<string, AnyNode> {
  const registrations = new Map<string, AnyNode>();
  if (!source.template) return registrations;
  const exported = source.program.body.find(
    (node: AnyNode) => node.type === "ExportDefaultDeclaration",
  );
  let options = expression(exported?.declaration, true);
  if (
    options?.type === "CallExpression" &&
    isFrameworkApiReference(options.callee, "defineComponent", /^vue$/, nuxt)
  )
    options = expression(options.arguments[0], true);
  if (options?.type !== "ObjectExpression") return registrations;
  if (
    options.properties.some((property: AnyNode) => {
      const name = pluginPropertyName(property);
      return name === null || name === "render";
    })
  )
    return registrations;
  const components = pluginProperty(options, "components");
  if (components?.type !== "ObjectExpression") return registrations;
  for (const property of components.properties) {
    const name = pluginPropertyName(property);
    if (name === null) return new Map();
    const tag = normalizeTag(name);
    if (registrations.has(tag) || property.kind !== "init" || property.value?.type !== "Identifier")
      return new Map();
    registrations.set(tag, property.value);
  }
  return registrations;
}

function scriptUsesComponent(
  ctx: RuleContext,
  consumer: Source,
  file: string,
  registrations: Set<AnyNode>,
) {
  const evidence = localEvidence(consumer.program);
  const nuxt = callerNuxt(ctx, consumer.file);
  return (consumer.program.body as AnyNode[]).some((statement) => {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") return false;
    const path = statement.source?.value;
    const direct = typeof path === "string" && resolvesTo(ctx, path, consumer.file, file, nuxt);
    return statement.specifiers.some((specifier: AnyNode) => {
      if (specifier.importKind === "type") return false;
      if (
        !direct &&
        !(
          path === "#components" &&
          rendersComponent(ctx, consumer, { tag: specifier.local.name, tagType: COMPONENT }, file)
        )
      )
        return false;
      return evidence
        .references(specifier.local)
        .some((node) => !registrations.has(node) && isReference(node));
    });
  });
}

function autoImportNames(ctx: RuleContext, file: string, root: string, exported: string) {
  const nuxt = callerNuxt(ctx, file);
  if (nuxt?.autoImportsAuthoritative) {
    const entries = nuxt.runtimeAutoImportEntries ?? [...nuxt.autoImports.values()];
    return entries.flatMap((entry) =>
      !entry.type && entry.name === exported && sameSource(ctx, entry.from, file)
        ? [entry.as ?? entry.name]
        : [],
    );
  }
  if (isNuxtStoryPath(file) && !isExplicitPlugin(ctx, file)) return [];
  return AUTO_IMPORTED_PATH.test(relative(root, file))
    ? [exported === "default" ? camelize(moduleName(file)) : exported]
    : [];
}

function sameSource(ctx: RuleContext, left: string, right: string) {
  return (
    withoutExtension(resolve(ctx.project.root, left)) ===
    withoutExtension(resolve(ctx.project.root, right))
  );
}

function moduleName(file: string): string {
  const name = file.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  return name === "index" ? dirname(file).replace(/^.*\//, "") : name;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ssrCallSite(
  ctx: RuleContext,
  use: Use,
  visited: Set<string>,
  depth: number,
  initialRender: boolean,
  graph?: ImportGraph,
  positive = false,
): SsrCaller | null | undefined {
  const { source, node } = use;
  if (positive && use.passed) return undefined;
  if (
    isClientOnlyPath(source.file) ||
    ctx.helpers.isNuxtServerFile(relative(ctx.project.root, source.file))
  )
    return null;
  const site = () => ({
    file: source.file,
    line: source.text.slice(0, node.start).split("\n").length,
    callee: use.callee,
    range: {
      start: node.start,
      end: node.end,
      line: source.text.slice(0, node.start).split("\n").length,
      column: node.start - source.text.lastIndexOf("\n", node.start - 1),
    },
  });
  const clientPlugin = isClientPluginRegistration(ctx, source.file);
  const requiresProof = graph !== undefined && (requiresNuxtSsrProof(ctx) || clientPlugin);
  const reachableSite = () => {
    if (!requiresProof) return site();
    const imports = ssrImportPath(ctx, source.file, graph);
    return imports ? { ...site(), imports } : null;
  };
  if (use.rendered) return reachableSite();
  const nuxt = callerNuxt(ctx, source.file);
  if (
    positive &&
    isClientGuardedExecution(
      node,
      { source: source.text, nuxt, vueSfc: !source.isModule },
      (test) => isFrameworkApiReference(test, "isClient", /^@vueuse\/(?:core|shared)$/, nuxt),
    )
  )
    return null;
  if (
    !initialRender &&
    !source.isModule &&
    node.type === "Identifier" &&
    isDeferredVueUseWatcherCallback(node, source.text, nuxt)
  )
    return null;
  if (
    !positive &&
    ctx.helpers.isClientOnlyExecutionContext(node, source.text, {
      initialRender,
      vueSfc: !source.isModule,
      nuxt,
      emptyOnServer: stateEmptyOnServer(ctx, source.file),
    })
  )
    return null;
  let fn = nearestFunctionOrProgram(node.__doctorParent);
  while (fn && fn.type !== "Program") {
    if (positive && fn.generator) return undefined;
    if (isRouterScrollBehavior(source, fn)) return null;
    if (isVueUseClientCallbackRegistration(ctx, source, fn)) return null;
    if (positive && isClientOnlyNuxtHookCallback(fn, nuxt)) return null;
    const pluginEntry = clientPluginEntryOwner(ctx, source, fn);
    if (pluginEntry) {
      const caller = findSsrCaller(
        ctx,
        source,
        pluginEntry,
        visited,
        depth + 1,
        initialRender,
        graph,
        positive,
      );
      return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : null;
    }
    const holder = objectHolding(fn);
    const parent = holder.__doctorParent;
    if (positive) {
      let callee = fn;
      while (expression(callee.__doctorParent, true) === fn) callee = callee.__doctorParent;
      const invocation = callee.__doctorParent;
      const directCall =
        (invocation?.type === "CallExpression" || invocation?.type === "NewExpression") &&
        invocation.callee === callee;
      if (directCall) {
        fn = nearestFunctionOrProgram(invocation);
        continue;
      }
      if (!clientPlugin && isSsrPluginSetup(ctx, source, fn, holder, nuxt)) return reachableSite();
      if (!source.isModule && isSsrComponentSetup(fn, holder, nuxt)) return reachableSite();
      if (hasRenderedComputedGetter(ctx, source, fn, nuxt)) return reachableSite();
      break;
    }
    if (
      (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
      (parent.arguments?.includes(holder) || parent.callee === fn)
    ) {
      if (parent.callee?.type === "Identifier" && SSR_CALLBACK_CALLEES.has(parent.callee.name))
        return !clientPlugin && (!requiresProof || isNuxtSsrEntryPath(ctx, source.file))
          ? site()
          : null;
      fn = nearestFunctionOrProgram(parent);
      continue;
    }
    // An Options API component's `setup()` or `data()`.
    if (holder !== fn && parent?.type === "ExportDefaultDeclaration" && !source.isModule)
      return reachableSite();
    break;
  }
  if (!fn) return undefined;
  if (fn.type === "Program") return reachableSite();
  const owner = functionOwner(fn);
  if (!owner) return undefined;
  if (!positive && isComposableName(owner.name) && !requiresProof) return site();
  const caller = findSsrCaller(
    ctx,
    source,
    owner,
    visited,
    depth + 1,
    initialRender,
    graph,
    positive,
  );
  return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : caller;
}

function isSsrPluginSetup(
  ctx: RuleContext,
  source: Source,
  fn: AnyNode,
  holder: AnyNode,
  nuxt?: NuxtProjectInfo,
) {
  if (!source.isModule || !isNuxtSsrEntryPath(ctx, source.file)) return false;
  const call = holder.__doctorParent;
  if (call?.type !== "CallExpression" || call.__doctorParent?.type !== "ExportDefaultDeclaration")
    return false;
  if (call.arguments[0] !== holder || (fn !== holder && pluginProperty(holder, "setup") !== fn))
    return false;
  return (
    isFrameworkApiReference(
      call.callee,
      "defineNuxtPlugin",
      /^(?:#app(?:\/nuxt)?|nuxt\/app)$/,
      nuxt,
    ) ||
    (call.callee?.name === "defineNuxtPlugin" &&
      !!nuxt?.autoImportEnabled &&
      !nuxt.autoImportsAuthoritative &&
      !nuxt.autoImports.has("defineNuxtPlugin") &&
      !localEvidence(source.program).binding(call.callee))
  );
}

function isSsrComponentSetup(fn: AnyNode, holder: AnyNode, nuxt?: NuxtProjectInfo) {
  if (fn === holder || !["setup", "data"].some((name) => pluginProperty(holder, name) === fn))
    return false;
  const parent = holder.__doctorParent;
  if (parent?.type === "ExportDefaultDeclaration") return true;
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === holder &&
    parent.__doctorParent?.type === "ExportDefaultDeclaration" &&
    (isFrameworkApiReference(
      parent.callee,
      "defineComponent",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
      isFrameworkApiReference(
        parent.callee,
        "defineNuxtComponent",
        /^(?:#app(?:\/composables\/component)?|nuxt\/app)$/,
        nuxt,
      ))
  );
}

function hasRenderedComputedGetter(
  ctx: RuleContext,
  source: Source,
  fn: AnyNode,
  nuxt?: NuxtProjectInfo,
) {
  if (source.file !== ctx.file.path || source.isModule) return false;
  const call = fn.__doctorParent;
  const declaration = call?.__doctorParent;
  return (
    call?.type === "CallExpression" &&
    call.arguments[0] === fn &&
    (isFrameworkApiReference(
      call.callee,
      "computed",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
      (call.callee?.name === "computed" &&
        !!nuxt?.autoImportEnabled &&
        !nuxt.autoImportsAuthoritative &&
        !nuxt.autoImports.has("computed") &&
        !localEvidence(source.program).binding(call.callee))) &&
    declaration?.type === "VariableDeclarator" &&
    declaration.init === call &&
    declaration.id?.type === "Identifier" &&
    declaration.__doctorParent?.kind === "const" &&
    declaration.__doctorParent.__doctorParent?.type === "Program" &&
    isRenderedTemplateName(
      ctx,
      declaration.id.name,
      undefined,
      initiallyInactiveTemplateBranches(ctx),
    )
  );
}

function isRouterScrollBehavior(source: Source, fn: AnyNode): boolean {
  if (!/(?:^|\/)router\.options\.[cm]?[jt]s$/.test(source.file)) return false;
  const property = fn.__doctorParent;
  if (
    property?.type !== "Property" ||
    property.kind !== "init" ||
    property.computed ||
    property.value !== fn ||
    propertyName(property.key) !== "scrollBehavior"
  )
    return false;
  let value = property.__doctorParent;
  while (
    ["TSAsExpression", "TSTypeAssertion", "TSSatisfiesExpression"].includes(
      value?.__doctorParent?.type,
    )
  )
    value = value.__doctorParent;
  return value?.__doctorParent?.type === "ExportDefaultDeclaration";
}

/** The outermost object literal a function sits in as a property value, or the function. */
function objectHolding(fn: AnyNode): AnyNode {
  let holder = fn;
  for (
    let property = holder.__doctorParent;
    property?.type === "Property" &&
    property.value === holder &&
    property.__doctorParent?.type === "ObjectExpression";
    property = holder.__doctorParent
  )
    holder = property.__doctorParent;
  return holder;
}

function functionOwner(fn: AnyNode): Owner | null {
  let declaration = fn;
  let target: AnyNode;
  if (fn.type === "FunctionDeclaration") target = fn.id;
  else if (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") {
    const declarator = fn.__doctorParent;
    if (declarator?.type !== "VariableDeclarator" || declarator.id?.type !== "Identifier")
      return null;
    declaration = declarator.__doctorParent;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
    target = declarator.id;
  }
  if (!target?.name) return null;
  const name = target.name;
  const parent = declaration.__doctorParent;
  if (parent?.type === "ExportNamedDeclaration" && parent.__doctorParent?.type === "Program")
    return { name, target, exports: [name, ...exportNames(parent.__doctorParent, name)] };
  if (parent?.type === "ExportDefaultDeclaration") return { name, target, exports: ["default"] };
  return { name, target, exports: parent?.type === "Program" ? exportNames(parent, name) : [] };
}

/** `export { name as alias }` and `export default name`. */
function exportNames(program: AnyNode, name: string): string[] {
  const names: string[] = [];
  for (const statement of program.body ?? []) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source)
      for (const specifier of statement.specifiers ?? [])
        if (specifier.local?.name === name)
          names.push(specifier.exported?.name ?? specifier.exported?.value ?? name);
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "Identifier" &&
      statement.declaration.name === name
    )
      names.push("default");
  }
  return names;
}

function isComposableName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

function usesOf(
  trace: Trace,
  source: Source,
  name: string,
  declaration?: AnyNode,
  path: string[] = [],
): Use[] {
  const target =
    declaration ??
    topLevelDeclarations(source.program).find((declaration: AnyNode) => declaration?.name === name);
  const uses: Use[] = [];
  bindingUses(trace, source, { name, path }, target ?? null, uses);
  return uses;
}

function topLevelDeclarations(program: AnyNode): AnyNode[] {
  return (program.body ?? []).flatMap((statement: AnyNode) => {
    const declaration = statement.declaration ?? statement;
    if (declaration.type === "ImportDeclaration")
      return declaration.specifiers.map((item: AnyNode) => item.local);
    if (declaration.type === "VariableDeclaration")
      return declaration.declarations.map((item: AnyNode) => item.id);
    return [declaration.id];
  });
}

const evidenceByProgram = new WeakMap<AnyNode, ReturnType<typeof createLocalEvidence>>();

/**
 * Uses of a binding whose value holds the traced function at `root.path`. `target` is its
 * declaration, or `null` for a global such as a Nuxt auto-import.
 */
function bindingUses(trace: Trace, source: Source, root: Root, target: AnyNode, uses: Use[]) {
  const key = `${source.file}#${target?.start ?? "global"}:${root.name}.${root.path.join(".")}`;
  if (trace.seen.has(key)) return;
  trace.seen.add(key);
  const { program } = source;
  const evidence = localEvidence(program);
  walk(program, (node) => {
    if (node.type !== "Identifier" || node.name !== root.name || node === target) return;
    if (trace.registrationReferences?.has(node) || !isReference(node)) return;
    const binding = evidence.binding(node);
    if (target ? binding && binding.node === target && !binding.written : !binding)
      valueUses(trace, source, node, root, uses);
  });
  if (source.template && (!target || declaredAtTopLevel(target)))
    templateUses(trace, source, source.template.children, [root], false, uses);
}

export function localEvidence(program: AnyNode) {
  let evidence = evidenceByProgram.get(program);
  if (!evidence) evidenceByProgram.set(program, (evidence = createLocalEvidence(program)));
  return evidence;
}

function isReference(node: AnyNode): boolean {
  const parent = node.__doctorParent;
  switch (parent?.type) {
    case "MemberExpression":
      return parent.object === node || parent.computed;
    case "Property":
      return parent.value === node || (parent.computed && parent.key === node);
    case "VariableDeclarator":
      return parent.init === node;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return parent.body === node;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
    case "MethodDefinition":
    case "PropertyDefinition":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    default:
      return !parent?.type?.startsWith("TS");
  }
}

/** Follow an expression whose value holds the traced function at `root.path`. */
function valueUses(trace: Trace, source: Source, expression: AnyNode, root: Root, uses: Use[]) {
  let value = expression;
  let path = root.path;
  for (;;) {
    const parent = value.__doctorParent;
    if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
      value = parent;
      continue;
    }
    if (parent?.type !== "MemberExpression" || parent.object !== value) break;
    if (!path.length || staticMemberName(parent) !== path[0]) return;
    value = parent;
    path = path.slice(1);
  }
  const parent = value.__doctorParent;
  if (!path.length && isClientOnlyNuxtHookCallback(value, trace.ctx.project.nuxt)) return;
  if (!path.length && isVueUseClientCallbackRegistration(trace.ctx, source, value)) return;
  if ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent) {
    if (parent.callee === value) {
      if (!path.length)
        uses.push({ source, node: parent, callee: [root.name, ...root.path].join(".") });
      return;
    }
    if (!parent.arguments?.includes(value)) return;
    if (
      !path.length &&
      isDeferredVueWatcherCallback(value, source.text, callerNuxt(trace.ctx, source.file))
    )
      return;
    const callee = calleeName(parent);
    if (callee === "defineExpose") return;
    if (callee === "provide" && parent.arguments[1] === value) {
      if (!injectUses(trace, source, parent.arguments[0], path, uses))
        uses.push({ source, node: value, callee, passed: true });
      return;
    }
    // The wrapper only calls the function when its own result is called.
    if (callee && RATE_LIMITERS.has(callee) && !path.length) {
      valueUses(trace, source, parent, { name: root.name, path }, uses);
      return;
    }
    uses.push({ source, node: value, callee: callee ?? root.name, passed: true });
    return;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === value) {
    const declaration = parent.__doctorParent;
    if (parent.id?.type === "Identifier") {
      if (declaration?.kind === "const")
        bindingUses(trace, source, { name: parent.id.name, path }, parent.id, uses);
      return;
    }
    const local = destructured(parent.id, path[0]);
    if (local) bindingUses(trace, source, { name: local.name, path: path.slice(1) }, local, uses);
    return;
  }
  if (
    parent?.type === "Property" &&
    parent.value === value &&
    !parent.computed &&
    parent.__doctorParent?.type === "ObjectExpression"
  ) {
    const key = propertyName(parent.key);
    if (key)
      valueUses(
        trace,
        source,
        parent.__doctorParent,
        { name: root.name, path: [key, ...path] },
        uses,
      );
  }
}

function propertyName(node: AnyNode): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function staticMemberName(node: AnyNode): string | null {
  return !node.computed || node.property?.type === "Literal" ? propertyName(node.property) : null;
}

/** The local a `{ key }` or `{ key: local }` pattern binds, or `null`. */
function destructured(pattern: AnyNode, key: string | undefined): AnyNode {
  if (pattern?.type !== "ObjectPattern" || !key) return null;
  for (const property of pattern.properties ?? []) {
    if (property.type !== "Property" || property.computed || propertyName(property.key) !== key)
      continue;
    const value =
      property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
    return value?.type === "Identifier" ? value : null;
  }
  return null;
}

function calleeName(call: AnyNode): string | null {
  const callee = call.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name ?? null;
  return null;
}

/** `inject(key)` calls that receive what `provide(key, value)` provides. */
function injectUses(trace: Trace, source: Source, key: AnyNode, path: string[], uses: Use[]) {
  const wanted = injectionKey(trace.ctx, source, key);
  if (!wanted || !consumerHop(trace)) return false;
  for (const consumer of sourcesMentioning(trace.ctx, source.file, /\binject\s*[(<]/)) {
    walk(consumer.program, (node) => {
      if (node.type !== "CallExpression" || calleeName(node) !== "inject") return;
      const actual = injectionKey(trace.ctx, consumer, node.arguments?.[0]);
      if (!actual || actual === wanted)
        valueUses(trace, consumer, node, { name: path[0] ?? "inject", path }, uses);
    });
  }
  trace.hops--;
  return true;
}

function injectionKey(ctx: RuleContext, source: Source, node: AnyNode, depth = 0): string | null {
  if (depth > MAX_DEPTH) return null;
  if (node?.type === "Literal" && typeof node.value === "string") return `string:${node.value}`;
  if (node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression")
    return injectionKey(ctx, source, node.expression, depth + 1);
  if (
    node?.type === "CallExpression" &&
    node.callee?.type === "Identifier" &&
    node.callee.name === "Symbol" &&
    !localEvidence(source.program).binding(node.callee)
  )
    return `symbol:${resolve(ctx.project.root, source.file)}:${node.start}`;
  if (node?.type !== "Identifier") return null;
  const binding = localEvidence(source.program).binding(node);
  if (!binding || binding.written) return null;
  if (binding.kind === "const") return injectionKey(ctx, source, binding.init, depth + 1);
  const specifier = binding.node.__doctorParent;
  if (specifier?.type !== "ImportSpecifier" && specifier?.type !== "ImportDefaultSpecifier")
    return null;
  const imported =
    specifier.type === "ImportDefaultSpecifier" ? "default" : propertyName(specifier.imported);
  const target = resolveSourceImport(ctx, source, specifier.__doctorParent?.source?.value);
  if (!target || !imported) return null;
  for (const statement of target.program.body ?? []) {
    if (statement.type === "ExportDefaultDeclaration" && imported === "default")
      return injectionKey(ctx, target, statement.declaration, depth + 1);
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    for (const declaration of statement.declaration?.declarations ?? [])
      if (statement.declaration.kind === "const" && declaration.id?.name === imported)
        return injectionKey(ctx, target, declaration.init, depth + 1);
    for (const specifier of statement.specifiers ?? [])
      if (propertyName(specifier.exported) === imported)
        return injectionKey(ctx, target, specifier.local, depth + 1);
  }
  return null;
}

function consumerHop(trace: Trace): boolean {
  if (trace.hops >= MAX_DEPTH) return false;
  trace.hops++;
  return true;
}

const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);
const RATE_LIMITERS = new Set(["debounce", "throttle", "useDebounceFn", "useThrottleFn"]);
const COMPONENT = 1;
const SLOT = 2;

/** Each element with whether SSR skips it: inside `<ClientOnly>` and outside its fallback. */
function walkTemplate(
  nodes: TemplateAstNode[],
  clientOnly: boolean,
  visit: (node: TemplateAstNode, clientOnly: boolean) => boolean | void,
) {
  for (const node of nodes) {
    if (visit(node, clientOnly) === false) continue;
    if (node.type !== TemplateNodeType.ELEMENT) continue;
    if (CLIENT_ONLY_TAGS.has(node.tag)) {
      for (const child of node.children)
        walkTemplate(
          [child],
          clientOnly || child.type !== TemplateNodeType.ELEMENT || !isServerFallbackSlot(child),
          visit,
        );
    } else walkTemplate(node.children, clientOnly, visit);
  }
}

/** Template expressions that run the traced function during SSR or hand it on. */
function templateUses(
  trace: Trace,
  source: Source,
  nodes: TemplateAstNode[],
  roots: Root[],
  clientOnly: boolean,
  uses: Use[],
) {
  walkTemplate(nodes, clientOnly, (node, skipped) => {
    if (skipped) return;
    if (node.type === TemplateNodeType.INTERPOLATION)
      expressionUses(trace, source, node.content, roots, null, uses);
    if (node.type !== TemplateNodeType.ELEMENT) return;
    for (const prop of node.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
      const arg = prop.arg;
      if (
        arg &&
        "isStatic" in arg &&
        !arg.isStatic &&
        (prop.name !== "on" || node.tagType === COMPONENT)
      )
        expressionUses(trace, source, arg, roots, null, uses);
      if (prop.name === "slot" || (prop.name === "on" && (arg || node.tagType !== COMPONENT)))
        continue;
      const expression = prop.name === "for" ? (prop as AnyNode).forParseResult?.source : prop.exp;
      if (expression)
        expressionUses(
          trace,
          source,
          expression,
          roots,
          prop.name === "bind" ? { node, prop } : null,
          uses,
        );
    }
  });
}

function expressionUses(
  trace: Trace,
  source: Source,
  expression: AnyNode,
  roots: Root[],
  binding: { node: AnyNode; prop: AnyNode } | null,
  uses: Use[],
) {
  const parsed = parseTemplateExpression(expression);
  if (!parsed) return;
  const parents = new Map<AnyNode, AnyNode>();
  walkWithParent(parsed, null, (node, parent) => parent && parents.set(node, parent));
  for (const { id } of templateExpressionReferences(parsed)) {
    const root = roots.find((item) => item.name === id.name);
    if (!root) continue;
    let value: AnyNode = id;
    let path = root.path;
    for (;;) {
      const parent = parents.get(value);
      if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
        value = parent;
        continue;
      }
      if (parent?.type !== "MemberExpression" || parent.object !== value) break;
      if (!path.length || staticMemberName(parent) !== path[0]) {
        value = null;
        break;
      }
      value = parent;
      path = path.slice(1);
    }
    if (!value) continue;
    const parent = parents.get(value);
    const rendered = (node: AnyNode) =>
      uses.push({ source, node, callee: root.name, rendered: true });
    if (
      parent?.type === "CallExpression" &&
      (parent.callee === value || parent.arguments?.includes(value))
    ) {
      if (parent.callee === value && path.length) continue;
      if (trace.positive && parent.callee !== value) continue;
      // A call inside an inline function runs only when something calls that function.
      const fn = outermostTemplateFunction(value, parents);
      if (!fn) {
        rendered(parent.callee === value ? parent : value);
        continue;
      }
      const fnParent = parents.get(fn);
      if (
        fnParent?.type === "CallExpression" &&
        (fnParent.callee === fn || (!trace.positive && fnParent.arguments?.includes(fn)))
      )
        rendered(fn);
      else if (binding && fn === parsed) boundUses(fn, [], rendered);
      continue;
    }
    if (binding && value === parsed) boundUses(value, path, rendered);
  }

  function boundUses(value: AnyNode, path: string[], rendered: (node: AnyNode) => void) {
    const element = binding!.node;
    const arg = binding!.prop.arg;
    const key = arg?.isStatic ? camelize(arg.content) : null;
    if (element.tagType === SLOT) {
      if (key) slotUses(trace, source, slotName(element), [key, ...path], value, uses);
      else rendered(value);
    } else if (element.tagType === COMPONENT) {
      if (key) propUses(trace, source, element, key, path, value, uses);
      else rendered(value);
    }
  }
}

function outermostTemplateFunction(node: AnyNode, parents: Map<AnyNode, AnyNode>): AnyNode | null {
  let fn = null;
  for (let current = parents.get(node); current; current = parents.get(current))
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression")
      fn = current;
  return fn;
}

function camelize(name: string) {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

function slotName(element: AnyNode): string {
  const name = element.props.find(
    (prop: AnyNode) => prop.type === TemplateNodeType.ATTRIBUTE && prop.name === "name",
  );
  return name?.value?.content ?? "default";
}

/**
 * A slot prop runs during SSR when a parent's slot content calls it. Parents that pass no slot
 * props, or none Doctor finds, never call it.
 */
function slotUses(
  trace: Trace,
  source: Source,
  name: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
) {
  if (!consumerHop(trace)) {
    uses.push({ source, node: bound, callee: path[0]!, rendered: true });
    return;
  }
  for (const consumer of componentConsumers(trace.ctx, source)) {
    if (!consumer.template) continue;
    walkTemplate(consumer.template.children, false, (node, skipped) => {
      if (
        skipped ||
        node.type !== TemplateNodeType.ELEMENT ||
        !rendersComponent(trace.ctx, consumer, node, source.file)
      )
        return;
      for (const element of [node, ...node.children] as AnyNode[]) {
        const slot = element.props?.find(
          (prop: AnyNode) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
        );
        if (!slot?.exp || (slot.arg?.isStatic && slot.arg.content !== name)) continue;
        if (!slot.arg && name !== "default") continue;
        const roots = slotRoots(parseTemplateParameter(slot.exp), path);
        if (roots) templateUses(trace, consumer, element.children, roots, false, uses);
        else
          uses.push({
            source: consumer,
            node: templateNode(element),
            callee: path[0]!,
            rendered: true,
          });
      }
    });
  }
  trace.hops--;
}

function templateNode(element: AnyNode): AnyNode {
  return { start: element.loc.start.offset, end: element.loc.end.offset };
}

function slotRoots(pattern: AnyNode, path: string[]): Root[] | null {
  if (pattern?.type === "AssignmentPattern") return slotRoots(pattern.left, path);
  if (pattern?.type === "Identifier") return [{ name: pattern.name, path }];
  if (pattern?.type !== "ObjectPattern") return null;
  const roots: Root[] = [];
  for (const property of pattern.properties ?? []) {
    if (property.type !== "Property" || property.computed) return null;
    if (propertyName(property.key) !== path[0]) continue;
    const value =
      property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
    if (value?.type !== "Identifier") return null;
    roots.push({ name: value.name, path: path.slice(1) });
  }
  return roots;
}

/**
 * A component prop runs during SSR when the child calls it while it sets up or renders. A child
 * Doctor can't resolve, or one that doesn't declare the prop, counts as calling it.
 */
function propUses(
  trace: Trace,
  source: Source,
  element: AnyNode,
  key: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
) {
  if (reusableTemplateUses(trace, source, element, key, path, bound, uses)) return;
  const child = resolveComponent(trace.ctx, source, element.tag);
  const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  if (
    !child ||
    !/\bdefineProps\b/.test(child.text) ||
    !new RegExp(`\\b(?:${key}|${kebab})\\b`).test(child.text) ||
    !consumerHop(trace)
  ) {
    uses.push({ source, node: bound, callee: key, rendered: true });
    return;
  }
  const roots: Root[] = [
    { name: key, path },
    { name: "$props", path: [key, ...path] },
  ];
  walk(child.program, (node) => {
    if (node.type !== "VariableDeclarator" || !isDefinePropsCall(node.init)) return;
    if (node.id?.type === "Identifier")
      bindingUses(trace, child, { name: node.id.name, path: [key, ...path] }, node.id, uses);
    const local = destructured(node.id, key);
    if (local) bindingUses(trace, child, { name: local.name, path }, local, uses);
  });
  if (child.template) templateUses(trace, child, child.template.children, roots, false, uses);
  trace.hops--;
}

/**
 * VueUse's `createReusableTemplate()` renders the `Define` slot where `Reuse` is used, passing
 * Reuse's props as slot props.
 */
function reusableTemplateUses(
  trace: Trace,
  source: Source,
  element: AnyNode,
  key: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
): boolean {
  const wanted = normalizeTag(element.tag);
  const defines: string[] = [];
  walk(source.program, (node) => {
    if (node.type !== "VariableDeclarator" || node.init?.type !== "CallExpression") return;
    if (calleeName(node.init) !== "createReusableTemplate") return;
    const [first, second] = node.id?.type === "ArrayPattern" ? node.id.elements : [];
    if (first?.type === "Identifier" && second?.type === "Identifier")
      if (normalizeTag(second.name) === wanted) defines.push(normalizeTag(first.name));
  });
  const define = defines[0];
  if (!define || !source.template) return false;
  walkTemplate(source.template.children, false, (node) => {
    if (node.type !== TemplateNodeType.ELEMENT || normalizeTag(node.tag) !== define) return;
    const slot = (node as AnyNode).props.find(
      (prop: AnyNode) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
    );
    if (!slot?.exp) return false;
    const roots = slotRoots(parseTemplateParameter(slot.exp), [key, ...path]);
    if (roots) templateUses(trace, source, node.children, roots, false, uses);
    else uses.push({ source, node: bound, callee: key, rendered: true });
    return false;
  });
  return true;
}

function isDefinePropsCall(node: AnyNode): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = calleeName(node);
  return (
    callee === "defineProps" ||
    (callee === "withDefaults" && isDefinePropsCall(node.arguments?.[0]))
  );
}

/** Use only explicit imports and current Nuxt registrations to prove a prop is unused. */
function resolveComponent(
  ctx: RuleContext,
  source: Source,
  tag: string,
  local: AnyNode = declarationForTag(source.program, tag),
): Source | null {
  const specifier = local?.__doctorParent;
  const statement = specifier?.__doctorParent;
  if (local && (statement?.type !== "ImportDeclaration" || statement.importKind === "type"))
    return null;
  const path = statement?.source?.value;
  if (path && path !== "#components") {
    if (specifier.type !== "ImportDefaultSpecifier") return null;
    const child = resolveSourceImport(ctx, source, path);
    return child?.file.endsWith(".vue") ? child : null;
  }
  const name = path === "#components" ? propertyName(specifier.imported) : tag;
  if (!name || specifier?.importKind === "type") return null;
  const matches = registeredComponentFiles(ctx, name);
  return matches.length === 1 ? readSource(ctx, matches[0]!) : null;
}

function resolveSourceImport(ctx: RuleContext, source: Source, specifier: unknown): Source | null {
  if (typeof specifier !== "string") return null;
  const root = sourceRoot(ctx, source.file);
  const nuxt = ctx.project.nuxt;
  const alias = /^([^/]+)\/(.+)$/.exec(specifier);
  const aliasRoot =
    alias &&
    (nuxt?.manifest?.aliases[alias[1]!] ??
      (["~", "@"].includes(alias[1]!) ? nuxt?.appDir : undefined) ??
      (["~~", "@@"].includes(alias[1]!) ? root : undefined));
  const path = specifier.startsWith(".")
    ? resolve(dirname(resolve(ctx.project.root, source.file)), specifier)
    : aliasRoot && resolve(root, aliasRoot, alias![2]!);
  if (!path) return null;
  const matches = sourceFiles(ctx, root).filter((file) => {
    const candidate = resolve(ctx.project.root, file);
    return (
      candidate === path ||
      (withoutExtension(path) === path &&
        [path, `${path}/index`].includes(withoutExtension(candidate)))
    );
  });
  return matches.length === 1 ? readSource(ctx, matches[0]!) : null;
}

function readSource(ctx: RuleContext, file: string) {
  const text = ctx.fs.readText(file);
  return text ? parsedSource(ctx, file, text) : null;
}

function registeredComponentFiles(ctx: RuleContext, tag: string): string[] {
  const wanted = normalizeTag(tag);
  const entries = ctx.project.nuxt?.manifest?.resolvedComponents ?? [];
  return [
    ...new Set(
      entries.flatMap(({ name, file, mode }) =>
        !file.endsWith(".vue") ||
        mode === "client" ||
        ![normalizeTag(name), `lazy${normalizeTag(name)}`].includes(wanted)
          ? []
          : [resolve(ctx.project.root, file)],
      ),
    ),
  ];
}

/**
 * The declaration Vue's compiler binds to `tag`. Vue checks binding kinds before spellings, so a
 * constant binding wins over a ref or `let` whose name is a closer spelling of the tag. When the
 * kinds do not single one out, the result is an unresolved local rather than a guess.
 */
function declarationForTag(program: AnyNode, tag: string): AnyNode {
  const names = tagCandidates(tag);
  const matches = topLevelDeclarations(program).filter(
    (node: AnyNode) => names.includes(node?.name) && !isTypeImport(node),
  );
  if (matches.length < 2) return matches[0];
  const kinds = matches.map((node: AnyNode) => bindingKind(program, node));
  if (kinds.includes("unknown")) return unresolvedBinding(matches);
  const constant = matches.filter((_: AnyNode, index: number) => kinds[index] === "constant");
  const tier = constant.length ? constant : matches;
  return tier.length > 1 ? unresolvedBinding(tier) : tier[0];
}

/** A tag Vue could bind to any of `candidates`: it proves neither a render nor its absence. */
function unresolvedBinding(candidates: AnyNode[]) {
  return { type: "UnresolvedBinding", candidates };
}
const NEVER_REF = new Set([
  "Literal",
  "TemplateLiteral",
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
]);

/** Whether Vue compiles `local` as a constant setup binding, a possible ref or `let`, or neither is known. */
function bindingKind(program: AnyNode, local: AnyNode): "constant" | "variable" | "unknown" {
  const parent = local.__doctorParent;
  const statement = parent?.__doctorParent;
  if (statement?.type === "ImportDeclaration") {
    const source = String(statement.source?.value ?? "");
    const imported = parent.type === "ImportSpecifier" ? propertyName(parent.imported) : "default";
    return parent.type === "ImportNamespaceSpecifier" ||
      source === "vue" ||
      (imported === "default" && source.endsWith(".vue"))
      ? "constant"
      : "variable";
  }
  if (["FunctionDeclaration", "ClassDeclaration"].includes(parent?.type)) return "constant";
  if (parent?.type !== "VariableDeclarator" || parent.id !== local) return "unknown";
  if (statement?.kind !== "const") return "variable";
  let init = parent.init;
  while (/^TS(?:As|Satisfies|NonNull)Expression$/.test(init?.type ?? "")) init = init.expression;
  if (NEVER_REF.has(init?.type)) return "constant";
  if (init?.type !== "CallExpression" || init.callee?.type !== "Identifier") return "unknown";
  // Vue recognizes `reactive` and `ref` only through their import from `vue`.
  const fromVue = topLevelDeclarations(program).find(
    (node: AnyNode) =>
      node?.name === init.callee.name &&
      node.__doctorParent?.__doctorParent?.source?.value === "vue",
  );
  if (!fromVue) return "unknown";
  return propertyName(fromVue.__doctorParent.imported) === "reactive" ? "constant" : "variable";
}

function isTypeImport(local: AnyNode) {
  const specifier = local.__doctorParent;
  return specifier?.importKind === "type" || specifier?.__doctorParent?.importKind === "type";
}

function rendersComponent(ctx: RuleContext, consumer: Source, element: AnyNode, file: string) {
  return componentRenderMatch(ctx, consumer, element, file) !== undefined;
}

/** Whether `element` renders `file`: for certain, possibly through an unresolved tag, or not. */
function componentRenderMatch(
  ctx: RuleContext,
  consumer: Source,
  element: AnyNode,
  file: string,
): "definite" | "possible" | undefined {
  if (element.tagType !== COMPONENT) return undefined;
  const local = declarationForTag(consumer.program, element.tag);
  if (local?.type !== "UnresolvedBinding")
    return rendersDeclaration(ctx, consumer, element.tag, local, file) ? "definite" : undefined;
  return local.candidates.some((candidate: AnyNode) =>
    rendersDeclaration(ctx, consumer, element.tag, candidate, file),
  )
    ? "possible"
    : undefined;
}

function rendersDeclaration(
  ctx: RuleContext,
  consumer: Source,
  tag: string,
  local: AnyNode,
  file: string,
) {
  const child = resolveComponent(ctx, consumer, tag, local);
  if (child) return sameSource(ctx, child.file, file);
  const specifier = local?.__doctorParent;
  if (local && specifier?.__doctorParent?.source?.value !== "#components") return false;
  const name = local ? propertyName(specifier.imported) : tag;
  if (!name) return false;
  const registered = registeredComponentFiles(ctx, name);
  if (ctx.project.nuxt?.manifest?.resolvedComponents)
    return registered.some((entry) => sameSource(ctx, entry, file));
  return nuxtComponentNames(ctx, file).has(normalizeTag(name));
}

/** SFCs whose source names the component: by Nuxt name, file name, or import path. */
function componentConsumers(ctx: RuleContext, component: Source, includeModules = false): Source[] {
  const names = [
    ...nuxtComponentNames(ctx, component.file),
    ...(ctx.project.nuxt?.manifest?.resolvedComponents ?? []).flatMap(({ name, file }) =>
      sameSource(ctx, file, component.file) ? [normalizeTag(name)] : [],
    ),
    moduleName(component.file).toLowerCase(),
  ];
  const files = includeModules
    ? sourceFiles(ctx, sourceRoot(ctx, component.file))
    : vueFiles(ctx, component.file);
  return files.flatMap((file) => {
    if (file === component.file) return [];
    const text = ctx.fs.readText(file);
    if (!text) return [];
    const flat = text.toLowerCase().replace(/-/g, "");
    if (!names.some((name) => flat.includes(name))) return [];
    const source = parsedSource(ctx, file, text);
    return source ? [source] : [];
  });
}

function normalizeTag(tag: string) {
  return tag.replace(/-/g, "").toLowerCase();
}

/** Names Nuxt registers for a file under `components/`, normalized, with `Lazy` variants. */
function nuxtComponentNames(ctx: RuleContext, file: string): Set<string> {
  const key = `nuxt:browser-global-callers:component-names:${file}`;
  const cached = ctx.cache.get<Set<string>>(key);
  if (cached) return cached;
  const names = new Set<string>();
  const app = ctx.project.nuxt?.appDir ?? ctx.project.root;
  const match = /^components\/(.+)\.vue$/.exec(relative(app, resolve(ctx.project.root, file)));
  if (match) {
    const parts = match[1]!
      .replace(/(?:\.(?:client|server|global))+$/, "")
      .split("/")
      .map(normalizeTag);
    if (parts.length > 1 && parts.at(-1) === "index") parts.pop();
    const base = parts.pop()!;
    for (let index = 0; index <= parts.length; index++) {
      const prefix = parts.slice(index).join("");
      if (index === parts.length || base.startsWith(prefix))
        names.add(parts.slice(0, index).join("") + base);
    }
    for (const name of Array.from(names)) names.add(`lazy${name}`);
  }
  ctx.cache.set(key, names);
  return names;
}

function vueFiles(ctx: RuleContext, file: string): string[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).filter((candidate) => candidate.endsWith(".vue"));
}

function sourcesMentioning(ctx: RuleContext, file: string, pattern: RegExp): Source[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).flatMap((candidate) => {
    const text = ctx.fs.readText(candidate);
    if (!text || !pattern.test(text)) return [];
    const source = parsedSource(ctx, candidate, text);
    return source ? [source] : [];
  });
}

function importedNames(
  program: AnyNode,
  name: string,
  matchesImport: (specifier: string) => boolean,
): string[] {
  const locals: string[] = [];
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    if (!matchesImport(String(statement.source?.value ?? ""))) continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.importKind === "type") continue;
      if (specifier.type === "ImportDefaultSpecifier" && name === "default")
        locals.push(specifier.local.name);
      if (
        specifier.type === "ImportSpecifier" &&
        (specifier.imported?.name ?? specifier.imported?.value) === name
      )
        locals.push(specifier.local.name);
    }
  }
  return locals;
}

function hasNamespaceReference(
  source: Source,
  name: string,
  matchesImport: (specifier: string) => boolean,
): boolean {
  return (source.program.body as AnyNode[]).some((statement) => {
    const path = statement.source?.value;
    if (typeof path !== "string" || !matchesImport(path)) return false;
    return (
      (statement.type === "ExportAllDeclaration" &&
        statement.exportKind !== "type" &&
        Boolean(statement.exported)) ||
      (statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.specifiers.some((specifier: AnyNode) => {
          if (specifier.type !== "ImportNamespaceSpecifier") return false;
          if (templateMentionsNamespace(source.template, specifier.local.name)) return true;
          return localEvidence(source.program)
            .references(specifier.local)
            .some((node) => {
              const parent = node.__doctorParent;
              if (parent?.type !== "MemberExpression" || parent.object !== node) return true;
              const member = staticMemberName(parent);
              return member === null || member === name;
            });
        }))
    );
  });
}

function templateMentionsNamespace(template: TemplateRootNode | null, name: string): boolean {
  if (!template) return false;
  const mentions = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
  let found = false;
  walkTemplate(template.children, false, (node) => {
    if (found) return false;
    if (node.type === TemplateNodeType.INTERPOLATION)
      found = mentions.test(node.content.loc.source);
    if (node.type === TemplateNodeType.ELEMENT)
      found =
        node.tag.startsWith(`${name}.`) ||
        node.props.some(
          (prop) =>
            prop.type === TemplateNodeType.DIRECTIVE &&
            (mentions.test(prop.exp?.loc.source ?? "") ||
              (prop.arg && !prop.arg.isStatic && mentions.test(prop.arg.loc.source))),
        );
  });
  return found;
}

/** The name a barrel re-exports `name` from `target` under, such as `export { x as y } from`. */
function reexportedName(
  program: AnyNode,
  name: string,
  matchesImport: (specifier: string) => boolean,
): string | null {
  for (const statement of program.body ?? []) {
    if (statement.exportKind === "type") continue;
    if (statement.type !== "ExportNamedDeclaration" && statement.type !== "ExportAllDeclaration")
      continue;
    if (!statement.source || !matchesImport(String(statement.source.value))) continue;
    if (statement.type === "ExportAllDeclaration")
      return statement.exported || name === "default" ? null : name;
    for (const specifier of statement.specifiers ?? [])
      if ((specifier.local?.name ?? specifier.local?.value) === name)
        return specifier.exported?.name ?? specifier.exported?.value ?? name;
  }
  return null;
}

function declares(program: AnyNode, name: string): boolean {
  let found = false;
  walk(program, (node) => {
    if (found) return;
    if (
      (node.type === "VariableDeclarator" ||
        node.type === "FunctionDeclaration" ||
        node.type === "ImportSpecifier" ||
        node.type === "ImportDefaultSpecifier" ||
        node.type === "ImportNamespaceSpecifier") &&
      (node.id ?? node.local)?.name === name
    )
      found = true;
  });
  return found;
}

function resolvesTo(
  ctx: RuleContext,
  specifier: string,
  from: string,
  target: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const file = resolve(ctx.project.root, target);
  let resolved: string;
  if (isAbsolute(specifier)) {
    resolved = resolve(specifier);
  } else if (specifier.startsWith(".")) {
    resolved = resolve(ctx.project.root, dirname(from), specifier);
  } else {
    const alias = /^(~~|@@|~|@)\/(.+)$/.exec(specifier);
    if (!alias) return false;
    const base = nuxtAliasBase(ctx, from, alias[1]!, nuxt);
    if (!base) return false;
    resolved = resolve(base, alias[2]!);
  }
  if (resolved === file) return true;
  if (ctx.fs.stat(resolved)?.isFile()) return false;
  const jsExtension = /\.(?:js|mjs|cjs|jsx)$/.exec(resolved)?.[0];
  if (jsExtension) {
    const stem = resolved.slice(0, -jsExtension.length);
    const ts = stem + jsExtension.replace("js", "ts");
    return (
      file === ts || (jsExtension === ".js" && file === `${stem}.tsx` && !ctx.fs.stat(ts)?.isFile())
    );
  }
  if (withoutExtension(resolved) !== resolved) return false;
  const targetPath = withoutExtension(file);
  return resolved === targetPath || resolved === targetPath.replace(/\/index$/, "");
}

function nuxtAliasBase(ctx: RuleContext, from: string, alias: string, nuxt?: NuxtProjectInfo) {
  if (!nuxt) return;
  const key = `nuxt:browser-global-callers:alias:${from}:${alias}`;
  const cached = ctx.cache.get<string | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const base = resolveNuxtAliasBase(ctx, from, alias, nuxt);
  ctx.cache.set(key, base ?? null);
  return base;
}

function resolveNuxtAliasBase(
  ctx: RuleContext,
  from: string,
  alias: string,
  nuxt: NuxtProjectInfo,
) {
  const path = resolve(ctx.project.root, from);
  const current = nuxt.manifest?.isCurrent === true;
  const sources = aliasLayers(ctx, nuxt).map((layer) => {
    const root = resolve(ctx.project.root, layer.root);
    const config = readNuxtConfigFile(ctx, root);
    const option = (name: string, nested?: string) =>
      config ? readExportedNuxtOption(config.file, config.text, name, nested) : undefined;
    const src = layer.srcDir === undefined ? option("srcDir") : undefined;
    const srcDir =
      layer.srcDir !== undefined
        ? resolve(root, layer.srcDir)
        : typeof src?.value === "string"
          ? resolve(root, src.value)
          : src !== undefined
            ? undefined
            : current && layer.priority === 0 && nuxt.appDir
              ? resolve(ctx.project.root, nuxt.appDir)
              : readNuxtAppSourceDirectory(ctx, root, config);
    return { layer, root, srcDir, option };
  });
  const primary = sources.find(({ layer }) => layer.priority === 0);
  const localAliases = primary?.option("experimental", "localLayerAliases");
  const localLayers = sources.filter(({ layer }) => layer.priority !== 0);
  const local =
    (current ? nuxt.localLayerAliases : undefined) ??
    (localAliases === undefined ? true : localAliases?.value);
  if (
    local !== false &&
    localLayers.some(({ root, srcDir }) => !srcDir && path.startsWith(`${root}/`))
  )
    return;
  const owner = localLayers
    .map((source) => (source.srcDir && path.startsWith(`${source.srcDir}/`) ? source : undefined))
    .filter((source) => source !== undefined)
    .sort((left, right) => right.srcDir!.length - left.srcDir!.length)[0];
  if (owner && local !== true && local !== false) return;
  const source = local === true && owner ? owner : primary;
  if (!source) return;
  const configured =
    (current && source === primary ? nuxt.manifest?.aliases[alias] : undefined) ??
    source.layer.aliases?.[alias];
  if (configured !== undefined) return isAbsolute(configured) ? configured : undefined;
  const staticAlias = source.option("alias", alias);
  if (staticAlias !== undefined) {
    const value = staticAlias?.value;
    return typeof value === "string" && isAbsolute(value) ? value : undefined;
  }
  return alias.length === 2 ? source.root : source.srcDir;
}

function withoutExtension(path: string) {
  return path.replace(/\.(?:[cm]?[jt]sx?|vue)$/, "");
}

/**
 * Where callers of `file` live: the nearest Nuxt app or package around it. Doctor resolves relative
 * imports, Nuxt aliases, and auto-imports, which all stay inside one app or package.
 */
function sourceRoot(ctx: RuleContext, file: string): string {
  const projectRoot = resolve(ctx.project.root);
  let dir = dirname(resolve(projectRoot, file));
  while (dir.startsWith(projectRoot) && dir !== projectRoot) {
    if ([...NUXT_CONFIG_FILES, "package.json"].some((name) => ctx.fs.exists(join(dir, name))))
      return dir;
    dir = dirname(dir);
  }
  return projectRoot;
}

function callerNuxt(ctx: RuleContext, file: string) {
  if (file === ctx.file.path) return ctx.project.nuxt;
  const root = sourceRoot(ctx, file);
  const active = ctx.project.nuxt;
  if (belongsToRegisteredLayer(ctx, file, root, active)) return active;
  const workspaces = ctx.project.workspaceNuxt ?? [];
  const workspace = workspaces.find((entry) => resolve(ctx.project.root, entry.root) === root);
  return (
    workspace?.nuxt ??
    workspaces.find(({ nuxt }) => belongsToRegisteredLayer(ctx, file, root, nuxt))?.nuxt ??
    (root === sourceRoot(ctx, ctx.file.path) ? active : undefined)
  );
}

function registeredLayerRoots(ctx: RuleContext, nuxt?: NuxtProjectInfo): string[] {
  if (!nuxt) return [];
  return [
    ...new Set(
      [...nuxt.layers, ...aliasLayers(ctx, nuxt)].map(({ root }) =>
        resolve(ctx.project.root, root),
      ),
    ),
  ];
}

function aliasLayers(ctx: RuleContext, nuxt: NuxtProjectInfo): NuxtProjectInfo["layers"] {
  if (nuxt.manifest?.isCurrent) return nuxt.layers;
  const root = resolve(
    ctx.project.root,
    nuxt.layers.find((layer) => layer.priority === 0)?.root ?? ".",
  );
  const key = `nuxt:browser-global-callers:local-layers:${root}`;
  const cached = ctx.cache.get<NuxtProjectInfo["layers"]>(key);
  if (cached) return cached;
  const layers = [
    { root, priority: 0 },
    ...autoRegisteredNuxtLayers(root, ctx.fs).map((name, index) => ({
      root: join(root, "layers", name),
      priority: index + 1,
    })),
  ];
  ctx.cache.set(key, layers);
  return layers;
}

function belongsToRegisteredLayer(
  ctx: RuleContext,
  file: string,
  sourceRoot: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const path = resolve(ctx.project.root, file);
  return registeredLayerRoots(ctx, nuxt).some(
    (layer) =>
      (layer === sourceRoot || layer.startsWith(`${sourceRoot}/`)) && path.startsWith(`${layer}/`),
  );
}

function sourceFiles(ctx: RuleContext, root: string): string[] {
  const key = `nuxt:browser-global-callers:files:${root}`;
  let files = ctx.cache.get<string[]>(key);
  if (!files) {
    files = ctx.fs.glob(SOURCE_GLOB, { cwd: root, exclude: SOURCE_EXCLUDE }).sort();
    ctx.cache.set(key, files);
  }
  return files;
}

function parsedSource(ctx: RuleContext, file: string, text: string): Source | null {
  const key = `nuxt:browser-global-callers:source:${file}`;
  const cached = ctx.cache.get<Source | null>(key);
  if (cached !== undefined) return cached;
  const source = file.endsWith(".vue") ? parsedSfc(file, text) : parsedModule(file, text);
  ctx.cache.set(key, source);
  return source;
}

function parsedModule(file: string, text: string): Source | null {
  const program = parseScript(file, text);
  return program
    ? { file, text, program: withParents(program), template: null, isModule: true }
    : null;
}

function parsedSfc(file: string, text: string): Source | null {
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  if (errors.length) return null;
  const program = parseVueScripts(file, descriptor, text);
  const template = templateAstFromDescriptor(descriptor);
  if (!program && !template) return null;
  return {
    file,
    text,
    program: withParents(program ?? { type: "Program", body: [], start: 0, end: 0 }),
    template,
    isModule: false,
    setupRange: descriptor.scriptSetup
      ? [descriptor.scriptSetup.loc.start.offset, descriptor.scriptSetup.loc.end.offset]
      : undefined,
  };
}

function withParents(program: AnyNode): AnyNode {
  const visit = (node: AnyNode) => {
    for (const key of getNodeVisitorKeys(node)) {
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!child || typeof child.type !== "string") continue;
        Object.defineProperty(child, "__doctorParent", {
          value: node,
          configurable: true,
          enumerable: false,
        });
        visit(child);
      }
    }
  };
  visit(program);
  return program;
}

function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
  }
}

function walkWithParent(
  node: AnyNode,
  parent: AnyNode,
  visit: (node: AnyNode, parent: AnyNode) => void,
) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walkWithParent(child, node, visit);
  }
}

function isServerFallbackSlot(element: AnyNode): boolean {
  return element.props.some(
    (prop: AnyNode) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "slot" &&
      prop.arg?.isStatic &&
      ["fallback", "placeholder"].includes(prop.arg.content),
  );
}

function declaredAtTopLevel(target: AnyNode): boolean {
  for (let node = target.__doctorParent; node; node = node.__doctorParent) {
    if (node.type === "Program") return true;
    if (/Function/.test(node.type) && node.id !== target) return false;
  }
  return false;
}

const NUXT_STATE_SOURCE =
  /^(?:#app|nuxt\/app|nuxt)$|(?:^#app\/|(?:^|\/)nuxt\/dist\/app\/)composables\/state(?:\.[cm]?[jt]s)?$/;

/** The `useState()` behind a state access, and the composable that returns it, if any. */
interface SharedState {
  source: Source;
  binding: AnyNode;
  call: AnyNode;
  composable?: { fn: AnyNode; name: string; key: string };
}

/**
 * Whether `state.value` or `state.value.field` is falsy while Nuxt renders on the server: `state`
 * comes from `useState()` with a falsy initial value there, and every truthy write to it, in the
 * composable that returns it and in every caller of that composable, has no SSR caller.
 */
/**
 * A component that only `ssr: false` pages render, directly or through other components, never
 * runs during SSR. Any other consumer, such as a layout, `app.vue` or an SSR page, keeps it
 * universal.
 */
export async function rendersOnlyInClientOnlyPages(ctx: RuleContext): Promise<boolean> {
  if (
    !ctx.project.nuxt?.manifest?.clientOnlyRoutePages?.length ||
    !nuxtComponentNames(ctx, ctx.file.path).size
  )
    return false;
  const graph = await ctx.inventory.componentUsage();
  if (
    [...graph.components.values()].some(
      (component) =>
        component.hasUnresolvedDynamicRender &&
        !pageNeverRendersOnServer(ctx.project, component.file),
    )
  )
    return false;
  if (
    graph.unresolved.some(
      ({ from, usage, clientOnlySlot }) =>
        !clientOnlySlot && usage.tag.includes(".") && !pageNeverRendersOnServer(ctx.project, from),
    )
  )
    return false;
  return rendersOnlyInClientOnlyPagesFrom(ctx, graph, ctx.file.path, new Set());
}

function rendersOnlyInClientOnlyPagesFrom(
  ctx: RuleContext,
  graph: ComponentUsageGraph,
  file: string,
  seen: Set<string>,
): boolean {
  if (pageNeverRendersOnServer(ctx.project, file)) return true;
  if (seen.has(file) || seen.size > 8 || nuxtComponentNames(ctx, file).size === 0) return false;
  const component = graph.components.get(resolve(ctx.project.root, file));
  if (!component || component.hasUntrackedImporter || component.indirectImporters.length)
    return false;
  seen.add(file);
  const consumers = component.callers;
  const clientOnly =
    consumers.length > 0 &&
    consumers.every(({ from }) => rendersOnlyInClientOnlyPagesFrom(ctx, graph, from, seen));
  seen.delete(file);
  return clientOnly;
}

const provingEmptyState = new Set<string>();

export function stateEmptyOnServer(ctx: RuleContext, file = ctx.file.path) {
  return (node: AnyNode, initialRender = false) => {
    const program = nearestProgram(node);
    if (!program) return false;
    const source: Source = {
      file,
      text: file === ctx.file.path ? ctx.file.text : (ctx.fs.readText(file) ?? ""),
      program,
      template: null,
      isModule: !file.endsWith(".vue"),
    };
    const access = stateAccess(node);
    if (!access) return false;
    const state = resolveSharedState(ctx, source, access.ref);
    if (!state || !startsEmpty(state.call, access.field)) return false;
    const key = `nuxt:browser-global-callers:state-empty:${state.source.file}:${state.binding.start}:${access.field ?? ""}:${initialRender}`;
    const cached = ctx.cache.get<boolean>(key);
    if (cached !== undefined) return cached;
    // A write traced back to this same flag cannot prove the flag empty.
    if (provingEmptyState.has(key)) return false;
    provingEmptyState.add(key);
    let empty: boolean;
    try {
      empty =
        !sharesStateKey(ctx, state) && onlyClientWrites(ctx, state, access.field, initialRender);
    } finally {
      provingEmptyState.delete(key);
    }
    ctx.cache.set(key, empty);
    return empty;
  };
}

function nearestProgram(node: AnyNode): AnyNode {
  let current = node;
  while (current?.__doctorParent) current = current.__doctorParent;
  return current?.type === "Program" ? current : null;
}

function stateAccess(node: AnyNode): { ref: AnyNode; field: string | null } | null {
  if (node?.type !== "MemberExpression") return null;
  if (staticMemberName(node) === "value") return { ref: node.object, field: null };
  const field = staticMemberName(node);
  const value = node.object;
  if (!field || value?.type !== "MemberExpression" || staticMemberName(value) !== "value")
    return null;
  return { ref: value.object, field };
}

function resolveSharedState(ctx: RuleContext, source: Source, ref: AnyNode): SharedState | null {
  if (ref?.type === "MemberExpression") {
    const key = staticMemberName(ref);
    const holder = ref.object;
    if (!key || holder?.type !== "Identifier") return null;
    const binding = localEvidence(source.program).binding(holder);
    if (
      !binding ||
      binding.kind !== "const" ||
      binding.node.__doctorParent?.init?.type !== "CallExpression"
    )
      return null;
    return composableState(ctx, source, binding.node.__doctorParent.init, key);
  }
  if (ref?.type !== "Identifier") return null;
  const binding = localEvidence(source.program).binding(ref);
  if (!binding || binding.kind !== "const") return null;
  const declarator = binding.node.__doctorParent;
  if (declarator?.type === "VariableDeclarator" && declarator.id === binding.node)
    return localState(ctx, source, binding.node);
  const property = declarator?.type === "Property" ? declarator : null;
  const pattern = property?.__doctorParent;
  const outer = pattern?.__doctorParent;
  if (
    !property ||
    property.computed ||
    pattern?.type !== "ObjectPattern" ||
    outer?.type !== "VariableDeclarator" ||
    outer.id !== pattern ||
    outer.init?.type !== "CallExpression"
  )
    return null;
  const key = propertyName(property.key);
  return key ? composableState(ctx, source, outer.init, key) : null;
}

/** `const state = useState(...)`, returned or not by the composable that declares it. */
function localState(ctx: RuleContext, source: Source, binding: AnyNode): SharedState | null {
  const call = binding.__doctorParent.init;
  if (!isNuxtUseState(ctx, source, call)) return null;
  const fn = nearestFunctionOrProgram(binding);
  if (!fn || fn.type === "Program") return { source, binding, call };
  const owner = functionOwner(fn);
  if (!owner || !isComposableName(owner.name)) return null;
  const key = returnedKey(fn, binding);
  if (key === null) return { source, binding, call };
  return key ? { source, binding, call, composable: { fn, name: owner.name, key } } : null;
}

/** `useFoo().state`, destructured or read from a const, where `useFoo` returns its own useState. */
function composableState(
  ctx: RuleContext,
  source: Source,
  call: AnyNode,
  key: string,
): SharedState | null {
  if (call.callee?.type !== "Identifier" || call.arguments?.length) return null;
  const definition = composableDefinition(ctx, source, call.callee);
  if (!definition) return null;
  let binding: AnyNode = null;
  let unknown = definition.fn.body?.type !== "BlockStatement";
  const evidence = localEvidence(definition.source.program);
  walk(definition.fn.body, (node) => {
    if (node.type !== "ReturnStatement" || nearestFunctionOrProgram(node) !== definition.fn) return;
    const object = expression(node.argument, true);
    if (
      object?.type !== "ObjectExpression" ||
      object.properties.some((item: AnyNode) => item.type !== "Property" || item.computed)
    ) {
      unknown = true;
      return;
    }
    const property = object.properties.findLast((item: AnyNode) => propertyName(item.key) === key);
    const value = property?.kind === "init" && property.value;
    const resolved = value?.type === "Identifier" ? evidence.binding(value) : undefined;
    if (!resolved || resolved.kind !== "const" || (binding && binding !== resolved.node))
      unknown = true;
    else binding = resolved.node;
  });
  if (unknown || !binding || binding.__doctorParent?.id !== binding) return null;
  const state = localState(ctx, definition.source, binding);
  const composable = state?.composable;
  return composable && composable.fn === definition.fn && composable.key === key ? state : null;
}

/** The property a composable returns the binding under, `null` when it is not returned. */
function returnedKey(fn: AnyNode, binding: AnyNode): string | null | false {
  const evidence = localEvidence(nearestProgram(binding));
  let key: string | null | false = null;
  walk(fn.body, (node) => {
    if (node.type !== "Identifier" || node === binding || node.name !== binding.name) return;
    if (!isReference(node) || evidence.binding(node)?.node !== binding) return;
    const property = node.__doctorParent;
    const object = property?.__doctorParent;
    if (
      property?.type !== "Property" ||
      property.value !== node ||
      object?.type !== "ObjectExpression" ||
      object.__doctorParent?.type !== "ReturnStatement"
    )
      return;
    const name = !property.computed && propertyName(property.key);
    key = name && (key === null || key === name) ? name : false;
  });
  return key;
}

function composableDefinition(
  ctx: RuleContext,
  source: Source,
  callee: AnyNode,
): { source: Source; fn: AnyNode; name: string } | null {
  const binding = localEvidence(source.program).binding(callee);
  let target: Source | null = null;
  let name = callee.name;
  if (binding) {
    const specifier = binding.node.__doctorParent;
    if (specifier?.type === "ImportSpecifier") {
      name = propertyName(specifier.imported);
      target = resolveSourceImport(ctx, source, specifier.__doctorParent?.source?.value);
    } else if (binding.node.__doctorParent?.type === "FunctionDeclaration") target = source;
  } else {
    const nuxt = callerNuxt(ctx, source.file);
    if (nuxt && !nuxt.autoImportEnabled) return null;
    const entry = nuxt?.autoImportsAuthoritative ? nuxt.autoImports.get(callee.name) : undefined;
    if (nuxt?.autoImportsAuthoritative && (!entry || entry.type)) return null;
    if (entry) name = entry.name;
    const root = sourceRoot(ctx, source.file);
    const files = sourceFiles(ctx, root).filter((file) =>
      entry
        ? sameSource(ctx, entry.from, file)
        : AUTO_IMPORTED_PATH.test(relative(root, file)) &&
          ctx.fs.readText(file)?.includes(callee.name),
    );
    const candidates = files.flatMap((file) => {
      const parsed = readSource(ctx, file);
      return parsed && composableFunction(parsed.program, name) ? [parsed] : [];
    });
    target = candidates.length === 1 ? candidates[0]! : null;
  }
  const fn = target && name ? composableFunction(target.program, name) : null;
  return fn ? { source: target!, fn, name } : null;
}

function composableFunction(program: AnyNode, name: string): AnyNode {
  const id = topLevelDeclarations(program).find((node: AnyNode) => node?.name === name);
  const parent = id?.__doctorParent;
  const fn = parent?.type === "FunctionDeclaration" ? parent : parent?.init;
  if (!fn || !/Function/.test(fn.type)) return null;
  return functionOwner(fn)?.exports.includes(name) ? fn : null;
}

function isNuxtUseState(ctx: RuleContext, source: Source, call: AnyNode): boolean {
  if (call?.type !== "CallExpression") return false;
  const imported = requestImportName(
    call.callee,
    (path) => path === "#imports" || NUXT_STATE_SOURCE.test(path),
  );
  if (imported !== undefined) return imported === "useState";
  const nuxt = callerNuxt(ctx, source.file);
  if (nuxt?.autoImportEnabled === false) return false;
  const name = call.callee?.name;
  const entry = nuxt?.autoImports.get(name);
  return entry
    ? !entry.type &&
        entry.name === "useState" &&
        (NUXT_STATE_SOURCE.test(entry.from) || (entry.from === "#imports" && entry.kind === "nuxt"))
    : name === "useState" && !nuxt?.autoImportsAuthoritative;
}

function stateKey(source: Source, call: AnyNode): string | null | undefined {
  let first = expression(call.arguments?.[0], true);
  if (/^(?:ArrowFunctionExpression|FunctionExpression)$/.test(first?.type ?? "")) return null;
  const seen = new Set<AnyNode>();
  while (first?.type === "Identifier") {
    const binding = localEvidence(source.program).binding(first);
    if (
      !binding ||
      binding.kind !== "const" ||
      seen.has(binding.node) ||
      binding.node.__doctorParent?.id !== binding.node
    )
      return undefined;
    seen.add(binding.node);
    first = expression(binding.node.__doctorParent.init, true);
  }
  return staticRequestString(first);
}

function startsEmpty(call: AnyNode, field: string | null): boolean {
  const init = expression(call.arguments.at(-1), true);
  if (!/^(?:ArrowFunctionExpression|FunctionExpression)$/.test(init?.type ?? "")) return false;
  let value = init.body;
  if (value?.type === "BlockStatement") {
    const statement = value.body.length === 1 ? value.body[0] : null;
    value = statement?.type === "ReturnStatement" ? statement.argument : null;
  }
  value = expression(value, true);
  if (field === null) return isFalsyLiteral(value);
  if (value?.type !== "ObjectExpression") return false;
  if (value.properties.some((item: AnyNode) => item.type !== "Property" || item.computed))
    return false;
  const property = value.properties.findLast((item: AnyNode) => propertyName(item.key) === field);
  return property?.kind === "init" && isFalsyLiteral(expression(property.value, true));
}

function isFalsyLiteral(node: AnyNode): boolean {
  if (node?.type === "Literal") return !node.regex && !node.value;
  return node?.type === "Identifier" && node.name === "undefined";
}

/** Another `useState()` with the same key shares the value, and Doctor does not follow it. */
function sharesStateKey(ctx: RuleContext, state: SharedState): boolean {
  const key = stateKey(state.source, state.call);
  if (key === undefined) return true;
  if (key === null) return false;
  for (const file of stateSourceFiles(ctx, state.source.file)) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const other = file === state.source.file ? state.source : parsedSource(ctx, file, text);
    if (!other) return true;
    let shared = false;
    walk(other.program, (node) => {
      if (
        shared ||
        (file === state.source.file && node.start === state.call.start) ||
        !isNuxtUseState(ctx, other, node)
      )
        return;
      const otherKey = stateKey(other, node);
      if (otherKey === undefined || otherKey === key) shared = true;
    });
    if (shared) return true;
  }
  return false;
}

function stateSourceFiles(ctx: RuleContext, file: string): Set<string> {
  const roots = [sourceRoot(ctx, file), ...registeredLayerRoots(ctx, callerNuxt(ctx, file))];
  return new Set(roots.flatMap((root) => sourceFiles(ctx, root)));
}

function onlyClientWrites(
  ctx: RuleContext,
  state: SharedState,
  field: string | null,
  initialRender: boolean,
): boolean {
  const refs = bindingReferences(state.source.program, state.binding, state.composable?.fn);
  if (!refs.every((ref) => clientWritesOnly(ctx, state, state.source, ref, field, initialRender)))
    return false;
  if (!state.composable) return true;
  const calls = composableCalls(ctx, state.source, state.composable.name);
  if (!calls) return false;
  return calls.every(({ source, call }) => {
    const declarator = call.__doctorParent;
    if (declarator.id.type === "ObjectPattern") {
      const local = destructured(declarator.id, state.composable!.key);
      return (
        !local ||
        bindingReferences(source.program, local).every((ref) =>
          clientWritesOnly(ctx, state, source, ref, field, initialRender),
        )
      );
    }
    return bindingReferences(source.program, declarator.id).every((ref) => {
      const member = ref.__doctorParent;
      if (member?.type !== "MemberExpression" || member.object !== ref) return false;
      const name = staticMemberName(member);
      if (!name) return false;
      return (
        name !== state.composable!.key ||
        clientWritesOnly(ctx, state, source, member, field, initialRender)
      );
    });
  });
}

function bindingReferences(program: AnyNode, binding: AnyNode, scope = program): AnyNode[] {
  const evidence = localEvidence(program);
  const refs: AnyNode[] = [];
  walk(scope, (node) => {
    if (node.type !== "Identifier" || node === binding || node.name !== binding.name) return;
    if (isReference(node) && evidence.binding(node)?.node === binding) refs.push(node);
  });
  return refs;
}

/** Calls of the composable, each the initializer of a `const` the caller reads it through. */
function composableCalls(
  ctx: RuleContext,
  definition: Source,
  name: string,
): Array<{ source: Source; call: AnyNode }> | null {
  const root = sourceRoot(ctx, definition.file);
  const publicNames = autoImportNames(ctx, definition.file, root, name);
  const calls: Array<{ source: Source; call: AnyNode }> = [];
  for (const file of stateSourceFiles(ctx, definition.file)) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const source = file === definition.file ? definition : parsedSource(ctx, file, text);
    if (!source) return null;
    const nuxt = callerNuxt(ctx, file);
    const matchesDefinition = (specifier: string) =>
      resolvesTo(ctx, specifier, file, definition.file, nuxt);
    for (const statement of source.program.body ?? []) {
      if (statement.importKind === "type" || statement.exportKind === "type") continue;
      const path = statement.source?.value;
      if (typeof path !== "string") continue;
      if (matchesDefinition(path)) {
        if (
          statement.type.startsWith("Export") ||
          statement.specifiers?.some((item: AnyNode) => item.type === "ImportNamespaceSpecifier")
        )
          return null;
      } else if (
        path === "#imports" &&
        publicNames.length &&
        statement.specifiers?.some((item: AnyNode) => item.type === "ImportNamespaceSpecifier")
      )
        return null;
    }
    const locals =
      file === definition.file ? [name] : importedNames(source.program, name, matchesDefinition);
    if (file !== definition.file)
      for (const publicName of publicNames) {
        locals.push(
          ...importedNames(source.program, publicName, (specifier) => specifier === "#imports"),
        );
        if (!declares(source.program, publicName)) locals.push(publicName);
      }
    const evidence = localEvidence(source.program);
    let escaped = false;
    walk(source.program, (node) => {
      if (
        node.type === "ImportExpression" &&
        typeof node.source?.value === "string" &&
        matchesDefinition(node.source.value)
      )
        escaped = true;
      if (node.type !== "Identifier" || !locals.includes(node.name) || !isReference(node)) return;
      const binding = evidence.binding(node);
      if (binding && binding.node.__doctorParent?.type !== "FunctionDeclaration") {
        const specifier = binding.node.__doctorParent;
        if (specifier?.type !== "ImportSpecifier") return;
      }
      const call = node.__doctorParent;
      const declarator = call?.__doctorParent;
      if (
        call?.type !== "CallExpression" ||
        call.callee !== node ||
        declarator?.type !== "VariableDeclarator" ||
        declarator.init !== call ||
        declarator.__doctorParent?.kind !== "const" ||
        !(
          declarator.id.type === "Identifier" ||
          (declarator.id.type === "ObjectPattern" &&
            declarator.id.properties.every(
              (item: AnyNode) => item.type === "Property" && !item.computed,
            ))
        )
      )
        escaped = true;
      else calls.push({ source, call });
    });
    if (escaped) return null;
  }
  return calls;
}

/** Whether every write through this reference to the state is falsy or has no SSR caller. */
function clientWritesOnly(
  ctx: RuleContext,
  state: SharedState,
  source: Source,
  ref: AnyNode,
  field: string | null,
  initialRender: boolean,
): boolean {
  const value = ref.__doctorParent;
  if (value?.type === "Property" && value.value === ref && source === state.source)
    return value.__doctorParent?.__doctorParent?.type === "ReturnStatement";
  if (value?.type !== "MemberExpression" || value.object !== ref) return false;
  if (staticMemberName(value) !== "value") return false;
  let target = value;
  if (field !== null) {
    const member = value.__doctorParent;
    if (member?.type !== "MemberExpression" || member.object !== value)
      return member?.type === "SpreadElement";
    const name = staticMemberName(member);
    if (name === null) return !isAssigned(member);
    if (name !== field) return true;
    target = member;
  }
  const assignment = assignmentOf(target);
  if (!assignment) return true;
  if (
    assignment.type === "AssignmentExpression" &&
    assignment.left === target &&
    assignment.operator === "=" &&
    isFalsyLiteral(expression(assignment.right, true))
  )
    return true;
  return writeHasNoSsrCaller(ctx, state, source, target, initialRender);
}

function isAssigned(node: AnyNode): boolean {
  return Boolean(assignmentOf(node));
}

function assignmentOf(node: AnyNode): AnyNode {
  for (let child = node; child?.__doctorParent; child = child.__doctorParent) {
    const parent = child.__doctorParent;
    switch (parent.type) {
      case "AssignmentExpression":
      case "ForInStatement":
      case "ForOfStatement":
        return parent.left === child ? parent : null;
      case "UpdateExpression":
        return parent;
      case "UnaryExpression":
        return parent.operator === "delete" ? parent : null;
      case "Property":
        if (parent.value !== child || parent.__doctorParent?.type !== "ObjectPattern") return null;
        break;
      case "AssignmentPattern":
        if (parent.left !== child) return null;
        break;
      case "ObjectPattern":
      case "ArrayPattern":
      case "RestElement":
        break;
      default:
        return null;
    }
  }
  return null;
}

function writeHasNoSsrCaller(
  ctx: RuleContext,
  state: SharedState,
  source: Source,
  write: AnyNode,
  initialRender: boolean,
): boolean {
  const fn = state.composable && source === state.source ? state.composable.fn : null;
  let command: AnyNode = null;
  for (let node = write.__doctorParent; fn && node && node !== fn; node = node.__doctorParent)
    if (/Function/.test(node.type)) command = node;
  if (!command || commandDeclarator(command, fn) === null)
    return (
      ssrCallSite(ctx, { source, node: write, callee: "write" }, new Set(), 0, initialRender) ===
      null
    );
  return commandHasNoSsrCaller(ctx, state, command, initialRender, new Set());
}

/** The name a function declared directly in the composable's body is bound to. */
function commandDeclarator(command: AnyNode, fn: AnyNode): AnyNode {
  const holder = command.type === "FunctionDeclaration" ? command : command.__doctorParent;
  const id = command.type === "FunctionDeclaration" ? command.id : holder?.id;
  const statement = command.type === "FunctionDeclaration" ? command : holder?.__doctorParent;
  if (
    id?.type !== "Identifier" ||
    (command.type !== "FunctionDeclaration" &&
      (holder?.type !== "VariableDeclarator" || statement?.kind !== "const")) ||
    statement?.__doctorParent !== fn.body
  )
    return null;
  return id;
}

/**
 * A function the composable returns runs on the server when a caller calls it there; one it only
 * calls itself runs where those calls do.
 */
function commandHasNoSsrCaller(
  ctx: RuleContext,
  state: SharedState,
  command: AnyNode,
  initialRender: boolean,
  seen: Set<AnyNode>,
): boolean {
  if (seen.has(command)) return true;
  seen.add(command);
  const { fn, name } = state.composable!;
  const id = commandDeclarator(command, fn);
  if (!id) return false;
  const exported = new Set<string>();
  for (const ref of bindingReferences(state.source.program, id, fn.body)) {
    const parent = ref.__doctorParent;
    if (parent?.type === "CallExpression" && parent.callee === ref) {
      let caller: AnyNode = null;
      for (let node = parent.__doctorParent; node && node !== fn; node = node.__doctorParent)
        if (/Function/.test(node.type)) caller = node;
      const ok =
        caller && commandDeclarator(caller, fn)
          ? commandHasNoSsrCaller(ctx, state, caller, initialRender, seen)
          : ctx.helpers.isClientOnlyExecutionContext(parent, state.source.text, {
              initialRender,
              vueSfc: !state.source.isModule,
              nuxt: callerNuxt(ctx, state.source.file),
            });
      if (!ok) return false;
      continue;
    }
    const object = parent?.__doctorParent;
    if (
      parent?.type !== "Property" ||
      parent.value !== ref ||
      parent.computed ||
      object?.type !== "ObjectExpression" ||
      object.__doctorParent?.type !== "ReturnStatement"
    )
      return false;
    const key = propertyName(parent.key);
    if (!key) return false;
    exported.add(key);
  }
  if (!exported.size) return true;
  const calls = composableCalls(ctx, state.source, name);
  if (!calls) return false;
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  return calls.every(({ source, call }) => {
    const uses: Use[] = [];
    for (const key of exported) valueUses(trace, source, call, { name: key, path: [key] }, uses);
    return uses.every((use) => ssrCallSite(ctx, use, new Set(), 0, initialRender) === null);
  });
}
