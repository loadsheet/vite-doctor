import type {
  ImportGraph,
  ImportGraphEdge,
  SourceRange,
  RuleContext,
} from "../../../../../core/index.js";
import { isFrameworkApiReference } from "../../../../../core/internal/doctor-helpers/framework-calls.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { type AnyNode } from "../../../../../core/rule-authoring.js";
import { isClientOnlyPath, isClientPluginRegistration } from "../client-only-files.js";
import { isExplicitPlugin, isNuxtSsrEntryPath, isNuxtStoryPath } from "../file-classification.js";
import { escapeRegExp } from "../../../../../core/internal/utils.js";
import { parentOf } from "../../../../../core/ast.js";
import { ssrCallSite } from "./call-sites.js";
import {
  autoImportNames,
  hasNamespaceReference,
  importedNames,
  reexportedName,
  resolvesTo,
} from "./module-links.js";
import {
  callerNuxt,
  MAX_DEPTH,
  moduleName,
  type Owner,
  parsedSource,
  registeredLayerRoots,
  type Source,
  sourceFiles,
  sourceRoot,
  type Trace,
  type Use,
} from "./sources.js";
import {
  declares,
  functionOwner,
  isComposableName,
  isReference,
  localEvidence,
  outermostFunction,
  pluginProperty,
  pluginPropertyName,
  topLevelDeclarations,
  walk,
} from "./syntax.js";
import { usesOf } from "./uses.js";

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

export function provenBrowserGlobalSsrCaller(ctx: RuleContext, node: AnyNode, graph?: ImportGraph) {
  if (!ctx.file.scriptAst) return undefined;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: ctx.file.templateAst ?? null,
    isModule: !ctx.file.isVueSfc,
  };
  return ssrCallSite(ctx, { source, node, callee: "" }, new Set(), 0, false, graph, true);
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

export function clientPluginEntryOwner(
  ctx: RuleContext,
  source: Source,
  fn: AnyNode,
): Owner | null {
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

export function findSsrCaller(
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
    (parentOf(fn)?.type === "ExportDefaultDeclaration"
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
        const parent = parentOf(node);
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
