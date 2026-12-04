import { isAbsolute, resolve } from "pathe";
import { coerce, gte } from "semver";
import type {
  ComponentNode,
  ComponentFacts,
  ComponentUsageEdge,
  ComponentUsageFact,
  ComponentUsageGraph,
  FileFacts,
  ImportFact,
  NuxtProjectInfo,
  RuleFileSystem,
} from "../primitives.js";
import { isNode, staticString, walk, type NodeOf } from "../ast.js";
import { camelize, pascalCase, tagCandidates } from "./component-facts.js";
import { sourceFacts } from "./facts.js";
import type { ScanSession } from "./scan-session.js";
import { exportedName } from "./shared-state-sources.js";
import { NUXT_CLIENT_ONLY_TAG, nuxtDefaultSlotSsr } from "./sfc.js";
import { createGraphIndex, type GraphIndex } from "./workspace-graph-index.js";

const graphs = new WeakMap<ScanSession, Promise<ComponentUsageGraph>>();
type LookupRegistry = ReadonlyMap<string, { server: string[]; browser: string[] }>;
type ResolveSfc = (from: FileFacts, source: string, imported: string) => string | undefined;
type ComponentImport = ComponentFacts["imports"][number];
type SlotEvidence = Pick<ComponentUsageEdge, "clientOnlySlot" | "unknownSsrSlot">;
type Components = Map<string, ComponentNode>;
const LAZY_HYDRATION_PROPS = new Set([
  "hydrateOnIdle",
  "hydrateOnVisible",
  "hydrateOnInteraction",
  "hydrateOnMediaQuery",
  "hydrateAfter",
  "hydrateWhen",
  "hydrateNever",
]);

/** The run's component usage graph, built once from File Facts. */
export function componentUsageGraph(session: ScanSession): Promise<ComponentUsageGraph> {
  let graph = graphs.get(session);
  if (!graph) {
    graph = buildComponentUsageGraph(session);
    graphs.set(session, graph);
  }
  return graph;
}

async function buildComponentUsageGraph(session: ScanSession): Promise<ComponentUsageGraph> {
  session.facts = await sourceFacts(session);
  const { facts } = session;
  const fs = session.ruleInputs.frame().fs;
  const index = createGraphIndex(session, fs);
  const byId = new Map(facts.map((fact) => [fact.fileId, fact]));
  const resolveSfc: ResolveSfc = (from, source, imported) =>
    resolveImportedSfc(index, byId, from, source, imported);
  const components = componentNodes(session, facts, resolveSfc);
  const unresolved: ComponentUsageEdge[] = [];
  const prunedLookups = new Map<string, Set<number>>();
  for (const fact of facts) {
    const node = components.get(fact.path);
    if (!node) continue;
    const usage = usageContext(session, fs, fact, node);
    const ssrDynamicBindings = linkDynamicRenders(usage, components, resolveSfc);
    prunedLookups.set(fact.path, prunedLookupOffsets(node, ssrDynamicBindings));
    linkStaticUsages(usage, components, unresolved);
  }
  linkIndirectImporters(session, facts, components, prunedLookups, resolveSfc);
  return { components, unresolved };
}

/** One node per SFC with component facts, with its imports resolved and no edges yet. */
function componentNodes(
  session: ScanSession,
  facts: readonly FileFacts[],
  resolveSfc: ResolveSfc,
): Components {
  const components: Components = new Map();
  for (const fact of facts) {
    if (!fact.component) continue;
    const nuxt = session.handlesByPath.get(fact.path)?.project.nuxt;
    const setupNames = new Set([
      ...fact.component.setupBindings,
      ...fact.component.imports.map(({ local }) => local),
    ]);
    const registeredImports = fact.component.registeredComponentImports.filter(
      ({ local }) => !tagCandidates(local).some((name) => setupNames.has(name)),
    );
    components.set(fact.path, {
      file: fact.path,
      relativePath: fact.relativePath,
      sourceKind: fact.sourceKind,
      facts: readsNuxtAttrs(fact.component, nuxt)
        ? { ...fact.component, readsAttrs: true }
        : fact.component,
      renders: [],
      callers: [],
      indirectImporters: [],
      importedComponents: new Map(
        [...registeredImports, ...fact.component.imports].map(({ local, source, imported }) => [
          local,
          resolveSfc(fact, source, imported),
        ]),
      ),
    });
  }
  return components;
}

/** What linking one component's usages needs to know about it and its Nuxt project. */
interface UsageContext {
  session: ScanSession;
  fact: FileFacts;
  node: ComponentNode;
  nuxt: NuxtProjectInfo | undefined;
  registry: NuxtProjectInfo["components"] | undefined;
  /** Whether Nuxt's component transform skips this file; `undefined` without a Nuxt exclusion list. */
  excludedFromComponentTransform: boolean | undefined;
  usesLazyHydration: boolean;
  compilerResolution: boolean | null;
  /** The default-slot SSR result Nuxt's compiler produced, read only where the transform is off. */
  compiledSlots: Map<number, "pruned" | "retained"> | undefined;
}

function usageContext(
  session: ScanSession,
  fs: RuleFileSystem,
  fact: FileFacts,
  node: ComponentNode,
): UsageContext {
  const handle = session.handlesByPath.get(fact.path);
  const nuxt = handle?.project.nuxt;
  const nuxtVersion = coerce(nuxt?.version);
  const excludedFromComponentTransform = componentTransformExcluded(fact.path, nuxt);
  const { compilerComponentResolution = true } = nuxt ?? {};
  const hasClientOnlyDefaultSlot = [...node.facts.usages, ...node.facts.dynamicRenders].some(
    (usage) =>
      usage.wrappers.some(
        ({ renderTag, defaultSlot }) => defaultSlot && NUXT_CLIENT_ONLY_TAG.test(renderTag),
      ),
  );
  return {
    session,
    fact,
    node,
    nuxt,
    registry: nuxt?.components,
    excludedFromComponentTransform,
    usesLazyHydration:
      !excludedFromComponentTransform &&
      (nuxt?.lazyHydration === true || nuxt?.lazyHydration === undefined) &&
      nuxtVersion !== null &&
      gte(nuxtVersion, "3.16.0"),
    compilerResolution:
      nuxtVersion !== null && gte(nuxtVersion, "4.7.0") ? compilerComponentResolution : false,
    compiledSlots:
      handle && excludedFromComponentTransform && hasClientOnlyDefaultSlot
        ? nuxtDefaultSlotSsr(handle.path, handle.text, fs)
        : undefined,
  };
}

function findBinding({ node }: UsageContext, tag: string): ComponentImport | undefined {
  const candidates = tagCandidates(tag);
  return node.facts.imports.find((item) => candidates.includes(item.local));
}

/** Whether a wrapper makes its default slot client-only, or leaves its server render unknown. */
function wrapperSlot(
  usage: UsageContext,
  { renderTag: tag, offset, defaultSlot, shadowed }: ComponentUsageFact["wrappers"][number],
): "client-only" | "unknown" | undefined {
  const { node, nuxt, registry, compiledSlots, excludedFromComponentTransform } = usage;
  if (!defaultSlot) return undefined;
  if (compiledSlots?.get(offset) === "pruned") return "client-only";
  if (shadowed) return undefined;
  const binding = findBinding(usage, tag);
  if (!binding && excludedFromComponentTransform)
    return NUXT_CLIENT_ONLY_TAG.test(tag) && !compiledSlots?.has(offset) ? "unknown" : undefined;
  const name = binding?.source === "#components" ? binding.imported : pascalCase(tag);
  if (binding?.source === "vue-client-only" || binding?.source === "#app/components/client-only")
    return "client-only";
  if (!nuxt || name !== "ClientOnly" || (binding && binding.source !== "#components"))
    return undefined;
  const registered = registry?.get(name);
  const locallyRegistered = node.facts.localComponents?.some((localName) =>
    tagCandidates(tag).includes(localName),
  );
  if (!binding && locallyRegistered && excludedFromComponentTransform !== false) return undefined;
  if (registered)
    return /(?:^|\/)nuxt\/dist\/app\/components\/client-only(?:\.[^/]+)?$/.test(registered.file)
      ? "client-only"
      : undefined;
  return binding || !locallyRegistered ? "client-only" : undefined;
}

function slotEvidence(usage: UsageContext, wrappers: ComponentUsageFact["wrappers"]): SlotEvidence {
  let unknownSsrSlot = false;
  for (const wrapper of wrappers) {
    const slot = wrapperSlot(usage, wrapper);
    if (slot === "client-only") return { clientOnlySlot: true };
    if (slot === "unknown") unknownSsrSlot = true;
  }
  return unknownSsrSlot ? { unknownSsrSlot: true } : {};
}

/**
 * Links `<component :is>` renders to the SFCs they resolve to. Returns the bindings that can render
 * on the server, so that the lookups that only feed other bindings are known to be pruned.
 */
function linkDynamicRenders(
  usage: UsageContext,
  components: Components,
  resolveSfc: ResolveSfc,
): Set<string> {
  const { session, fact, node, registry } = usage;
  const ssrDynamicBindings = new Set<string>();
  for (const render of node.facts.dynamicRenders) {
    const slot = slotEvidence(usage, render.wrappers);
    if (!slot.clientOnlySlot && render.binding) ssrDynamicBindings.add(render.binding);
    const binding = node.facts.imports.find((item) => item.local === render.binding);
    const entry =
      binding?.source === "#components"
        ? (registry?.get(binding.imported) ??
          registry?.get(binding.imported.replace(/^Lazy(?=[A-Z])/, "")))
        : render.name === undefined
          ? undefined
          : resolveRuntimeComponent(node.facts, registry, render.name);
    const target = entry?.file
      ? resolve(session.root, entry.file)
      : binding && resolveSfc(fact, binding.source, binding.imported);
    const callee = target ? components.get(target) : undefined;
    if (target && callee) {
      (node.dynamicRenders ??= []).push({
        target,
        ...slot,
        ...(entry?.mode && { nuxtMode: entry.mode }),
      });
      if (callee !== node && !callee.indirectImporters.includes(fact.path))
        callee.indirectImporters.push(fact.path);
    } else if (!slot.clientOnlySlot && !slot.unknownSsrSlot && render.name === undefined) {
      node.hasUnresolvedDynamicRender = true;
    } else if (!slot.clientOnlySlot && !slot.unknownSsrSlot && render.name !== undefined) {
      (node.unresolvedDynamicNames ??= []).push(
        pascalCase(render.name).replace(/^Lazy(?=[A-Z])/, ""),
      );
    }
  }
  return ssrDynamicBindings;
}

/** Offsets of the script lookups whose binding is only rendered where the server prunes it. */
function prunedLookupOffsets(node: ComponentNode, ssrDynamicBindings: ReadonlySet<string>) {
  const offsets = new Set<number>();
  for (const { binding, offset } of node.facts.templateOnlyDynamicLookups ?? [])
    if (!ssrDynamicBindings.has(binding)) offsets.add(offset);
  return offsets;
}

/** An edge for every static usage in the template, resolved to a callee where Doctor can. */
function linkStaticUsages(
  usage: UsageContext,
  components: Components,
  unresolved: ComponentUsageEdge[],
): void {
  const { fact, node } = usage;
  for (const componentUsage of node.facts.usages) {
    const edge: ComponentUsageEdge = {
      from: fact.path,
      usage: componentUsage,
      ...slotEvidence(usage, componentUsage.wrappers),
    };
    resolveUsageEdge(usage, edge);
    node.renders.push(edge);
    const callee = edge.target ? components.get(edge.target) : undefined;
    if (callee) callee.callers.push(edge);
    else {
      delete edge.target;
      delete edge.resolvedBy;
      delete edge.nuxtMode;
      delete edge.nuxtLazyHydration;
      delete edge.nuxtRuntimeBinding;
      unresolved.push(edge);
    }
  }
}

/** Sets `target` and how it was resolved: by a script import or by Nuxt's component registry. */
function resolveUsageEdge(usage: UsageContext, edge: ComponentUsageEdge): void {
  const { session, node, nuxt, registry, excludedFromComponentTransform } = usage;
  const tag = edge.usage.tag;
  const binding = tag.includes(".") ? undefined : findBinding(usage, tag);
  if (binding && binding.source !== "#components") {
    const target = node.importedComponents.get(binding.local);
    if (target) {
      edge.target = target;
      edge.resolvedBy = "import";
    }
    return;
  }
  const name = (binding?.imported ?? pascalCase(tag)).replace(/^Lazy(?=[A-Z])/, "");
  const candidates = tag.includes(".") ? [] : tagCandidates(tag);
  const implicit =
    candidates.length > 0 &&
    !candidates.some((candidate) => node.facts.setupBindings.includes(candidate));
  const runtimeEntry = binding
    ? registry?.get(name)
    : !implicit
      ? undefined
      : excludedFromComponentTransform
        ? resolveRuntimeComponent(node.facts, registry, tag)
        : registry?.get(name);
  const entry = runtimeEntry ?? registry?.get(name);
  const shadowedLocally = candidates.some(
    (candidate) =>
      edge.usage.scope.includes(candidate) || node.facts.localComponents?.includes(candidate),
  );
  if (typeof entry?.file === "string") {
    edge.target = isAbsolute(entry.file) ? entry.file : resolve(session.root, entry.file);
    edge.resolvedBy = "nuxt-components";
    edge.nuxtMode = entry.mode;
    if (runtimeEntry) edge.nuxtRuntimeBinding = true;
    if (
      usage.usesLazyHydration &&
      runtimeEntry &&
      !binding &&
      entry.mode !== "server" &&
      /^(?:lazy-|Lazy(?=[A-Z]))/.test(tag) &&
      !shadowedLocally
    ) {
      const prop = lazyHydrationProp(edge.usage, usage.compilerResolution);
      if (prop) edge.nuxtLazyHydration = { prop };
    }
  } else if (nuxt && candidates.length > 0 && !shadowedLocally) {
    edge.unresolvedNuxtName = name;
  }
}

/**
 * Marks the SFCs a file reaches outside the template usage edges: imports its template does not
 * render as tags, and `resolveComponent` and `#components` lookups in its script.
 */
function linkIndirectImporters(
  session: ScanSession,
  facts: readonly FileFacts[],
  components: Components,
  prunedLookups: ReadonlyMap<string, ReadonlySet<number>>,
  resolveSfc: ResolveSfc,
): void {
  const lookupRegistries = new Map<NuxtProjectInfo, LookupRegistry>();
  for (const fact of facts) {
    const handle = session.handlesByPath.get(fact.path);
    const nuxt = handle?.project.nuxt;
    const ssrTargets = new Set(indirectSfcImports(fact, resolveSfc));
    const browserTargets = new Set<string>();
    if (
      handle &&
      nuxt &&
      (handle.text.includes("#components") || handle.text.includes("resolveComponent"))
    ) {
      const transformsLiteralLookups =
        /\.(?:vue|[tj]sx)$/.test(fact.path) && !componentTransformExcluded(fact.path, nuxt);
      collectUntrackedRegistryReferences(
        fact,
        handle.scriptAst,
        nuxt.components,
        session.root,
        ssrTargets,
        browserTargets,
        transformsLiteralLookups ? lookupRegistryOf(nuxt, lookupRegistries) : undefined,
        prunedLookups.get(fact.path),
      );
    }
    for (const target of new Set([...ssrTargets, ...browserTargets])) {
      const node = components.get(target);
      if (!node) continue;
      if (ssrTargets.has(target)) node.hasUntrackedImporter = true;
      if (!node.indirectImporters.includes(fact.path)) node.indirectImporters.push(fact.path);
    }
  }
}

/** The manifest's resolved components by name, split by where each file runs. */
function lookupRegistryOf(
  nuxt: NuxtProjectInfo,
  cache: Map<NuxtProjectInfo, LookupRegistry>,
): LookupRegistry {
  let registry = cache.get(nuxt);
  if (!registry) {
    const entries = new Map<string, { server: string[]; browser: string[] }>();
    for (const { name, file, mode } of nuxt.manifest?.resolvedComponents ?? []) {
      const entry = entries.get(name) ?? { server: [], browser: [] };
      if (mode === "server" || mode === "all") entry.server.push(file);
      if (mode === "client" || mode === "all") entry.browser.push(file);
      entries.set(name, entry);
    }
    cache.set(nuxt, (registry = entries));
  }
  return registry;
}

function lazyHydrationProp(
  usage: ComponentUsageFact,
  compilerResolution: boolean | null,
): string | undefined {
  const props = [
    ...usage.attributes.map(({ name, range }) => ({ name, rawName: name, range })),
    ...usage.bindings.filter(({ model }) => !model),
  ].sort((a, b) => a.range.start - b.range.start);
  const select = (compiler: boolean) =>
    props
      .map(({ name, rawName }) =>
        compiler
          ? camelize(name)
          : camelize((rawName ?? "").replace(/^:/, "").replace(/[._/]/g, "-")).replace(
              /^[A-Z]/,
              (initial) => initial.toLowerCase(),
            ),
      )
      .find((name) => LAZY_HYDRATION_PROPS.has(name));
  const prop = select(compilerResolution === true);
  return compilerResolution === null && prop !== select(true) ? undefined : prop;
}

function readsNuxtAttrs(facts: ComponentFacts, nuxt: NuxtProjectInfo | undefined): boolean {
  if (facts.readsAttrs || !nuxt?.autoImportsAuthoritative) return false;
  return facts.nuxtAttrsReferences.some(({ name, explicit }) => {
    if (!explicit && !nuxt.autoImportEnabled) return false;
    const entry = nuxt.autoImports.get(name);
    return (
      entry?.from === "vue" &&
      !entry.type &&
      (entry.name === "useAttrs" || entry.name === "getCurrentInstance")
    );
  });
}

function resolveRuntimeComponent(
  facts: ComponentNode["facts"],
  registry: NuxtProjectInfo["components"] | undefined,
  name: string,
) {
  const candidates = tagCandidates(name);
  if (
    !facts.localComponentLookupKnown ||
    candidates.some(
      (candidate) =>
        candidate === facts.runtimeComponentName || facts.localComponents?.includes(candidate),
    )
  )
    return undefined;
  for (const candidate of candidates) {
    const exact = registry?.get(candidate);
    const base = candidate.startsWith("Lazy") ? registry?.get(candidate.slice(4)) : undefined;
    const global = exact?.global && exact.name === candidate ? exact : undefined;
    const lazy = base?.global && `Lazy${base.name}` === candidate ? base : undefined;
    if (global && lazy) return undefined;
    if (global || lazy) return global ?? lazy;
  }
  return undefined;
}

function resolveImportedSfc(
  index: GraphIndex,
  byId: Map<number, FileFacts>,
  from: FileFacts,
  source: string,
  imported: string,
): string | undefined {
  const target = byIdOf(byId, index.resolveImport(from, source));
  if (!target) return undefined;
  if (target.path.endsWith(".vue")) return imported === "default" ? target.path : undefined;
  if (imported === "default" || imported === "*") return undefined;
  const reexport = target.exports.find((item) => item.name === imported && item.source);
  if (!reexport?.source || (reexport.localName ?? reexport.name) !== "default") return undefined;
  const sfc = byIdOf(byId, index.resolveImport(target, reexport.source));
  return sfc?.path.endsWith(".vue") ? sfc.path : undefined;
}

function byIdOf(byId: Map<number, FileFacts>, id: number | undefined): FileFacts | undefined {
  return id === undefined ? undefined : byId.get(id);
}

/**
 * SFCs a file reaches other than through a `<script setup>` binding that its template only uses
 * as a tag, so their usages are not visible as component usage edges.
 */
function indirectSfcImports(fact: FileFacts, resolveSfc: ResolveSfc): string[] {
  const targets: string[] = [];
  const add = (target: string | undefined) => {
    if (target && target !== fact.path) targets.push(target);
  };
  const setupImports = fact.component?.imports ?? [];
  const referenced = new Set(fact.component?.bindingReferences ?? []);
  for (const item of fact.imports) {
    if (item.kind === "type") continue;
    const setup = setupImports.filter((binding) => binding.source === item.source);
    if (setup.length && isSetupImport(item, setup)) {
      for (const binding of setup)
        if (referenced.has(binding.local)) add(resolveSfc(fact, binding.source, binding.imported));
      continue;
    }
    add(resolveSfc(fact, item.source, "default"));
    for (const specifier of item.specifiers) add(resolveSfc(fact, item.source, specifier));
  }
  for (const item of fact.exports) {
    if (!item.source || item.kind === "type") continue;
    add(resolveSfc(fact, item.source, item.localName ?? item.name));
    add(resolveSfc(fact, item.source, "default"));
  }
  for (const item of fact.dynamicImports)
    if (item.source !== null) add(resolveSfc(fact, item.source, "default"));
  return targets;
}

function componentTransformExcluded(path: string, nuxt: NuxtProjectInfo | undefined) {
  return nuxt?.componentTransformExclude?.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(path);
  });
}

/**
 * Adds the SFCs a script reaches through `#components` imports and `resolveComponent` lookups to
 * `ssrTargets`, or to `browserTargets` where the server prunes the lookup.
 */
function collectUntrackedRegistryReferences(
  fact: FileFacts,
  ast: unknown,
  registry: NuxtProjectInfo["components"],
  root: string,
  ssrTargets: Set<string>,
  browserTargets: Set<string>,
  lookupRegistry?: LookupRegistry,
  prunedLookups?: ReadonlySet<number>,
): void {
  const resolverNames = new Set(["resolveComponent"]);
  const calls: NodeOf<"CallExpression">[] = [];
  const add = (name?: string, lookup?: "runtime" | "transformed", pruned = false) => {
    const globalOnly = lookup === "runtime";
    if (!name) {
      for (const entry of registry.values())
        if (entry.file && (!globalOnly || entry.global)) ssrTargets.add(resolve(root, entry.file));
      return;
    }
    const normalized = pascalCase(name);
    for (const candidate of new Set([normalized, normalized.replace(/^Lazy(?=[A-Z])/, "")])) {
      const modes = lookup === "transformed" ? lookupRegistry?.get(candidate) : undefined;
      for (const file of modes?.browser ?? []) browserTargets.add(resolve(root, file));
      const entry = registry.get(candidate);
      const fallback = entry?.file && (!globalOnly || entry.global) ? entry.file : undefined;
      const serverFiles = modes?.server.length ? modes.server : fallback ? [fallback] : [];
      for (const file of serverFiles)
        (pruned ? browserTargets : ssrTargets).add(resolve(root, file));
    }
  };
  const component = fact.component;
  if (isNode(ast))
    walk(ast, (node) => {
      if (node.type === "ImportDeclaration" && node.importKind !== "type") {
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
          const name =
            specifier.type === "ImportSpecifier" ? exportedName(specifier.imported) : undefined;
          const local = specifier.local.name;
          if (name === "resolveComponent" && ["vue", "#imports"].includes(node.source.value))
            resolverNames.add(local);
          if (node.source.value !== "#components") continue;
          const templateBinding = component?.imports.some(
            (binding) => binding.source === "#components" && binding.local === local,
          );
          if (!name || !templateBinding || component?.bindingReferences.includes(local)) add(name);
        }
      } else if (node.type === "CallExpression") {
        calls.push(node);
      } else if (
        node.type === "ImportExpression" &&
        node.source.type === "Literal" &&
        node.source.value === "#components"
      ) {
        add();
      } else if (
        (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
        node.exportKind !== "type" &&
        node.source?.value === "#components"
      ) {
        if (node.type === "ExportAllDeclaration") {
          add();
        } else {
          for (const specifier of node.specifiers)
            if (specifier.exportKind !== "type") add(exportedName(specifier.local));
        }
      }
    });
  for (const { callee, arguments: args, start } of calls) {
    if (
      !(callee.type === "Identifier" && resolverNames.has(callee.name)) &&
      !(
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.name === "resolveComponent"
      )
    )
      continue;
    const staticName = staticString(args.at(0));
    const transformed =
      staticName &&
      lookupRegistry &&
      callee.type === "Identifier" &&
      callee.name === "resolveComponent";
    add(
      staticName,
      transformed ? "transformed" : "runtime",
      !!staticName && prunedLookups?.has(start),
    );
  }
}

function isSetupImport(item: ImportFact, setup: Array<{ local: string }>): boolean {
  return item.specifiers.every((name) => setup.some((binding) => binding.local === name));
}
