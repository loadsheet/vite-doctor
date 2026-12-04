import type { CallExpression, Node } from "oxc-parser";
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
} from "../primitives.js";
import { camelize, pascalCase, tagCandidates } from "./component-facts.js";
import { sourceFacts, walkAstFacts } from "./facts.js";
import type { ScanSession } from "./scan-session.js";
import { NUXT_CLIENT_ONLY_TAG, nuxtDefaultSlotSsr } from "./sfc.js";
import { createGraphIndex, type GraphIndex } from "./workspace-graph-index.js";

const graphs = new WeakMap<ScanSession, Promise<ComponentUsageGraph>>();
type LookupRegistry = ReadonlyMap<string, { server: string[]; browser: string[] }>;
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
  const facts = session.facts;
  const fs = session.ruleInputs.frame().fs;
  const index = createGraphIndex(session, fs);
  const byId = new Map(facts.map((fact) => [fact.fileId, fact]));
  const components = new Map<string, ComponentNode>();
  const resolveSfc = (from: FileFacts, source: string, imported: string) =>
    resolveImportedSfc(index, byId, from, source, imported);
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
  const unresolved: ComponentUsageEdge[] = [];
  const prunedLookups = new Map<string, Set<number>>();
  for (const fact of facts) {
    const node: ComponentNode | undefined = components.get(fact.path);
    if (!node) continue;
    const handle = session.handlesByPath.get(fact.path);
    const nuxt = handle?.project.nuxt;
    const registry = nuxt?.components;
    const nuxtVersion = coerce(nuxt?.version);
    const excludedFromComponentTransform = componentTransformExcluded(fact.path, nuxt);
    const usesLazyHydration =
      !excludedFromComponentTransform &&
      (nuxt?.lazyHydration === true || nuxt?.lazyHydration === undefined) &&
      nuxtVersion !== null &&
      gte(nuxtVersion, "3.16.0");
    const { compilerComponentResolution = true } = nuxt ?? {};
    const compilerResolution =
      nuxtVersion !== null && gte(nuxtVersion, "4.7.0") ? compilerComponentResolution : false;
    const findBinding = (tag: string) => {
      const candidates = tagCandidates(tag);
      return node.facts.imports.find((item) => candidates.includes(item.local));
    };
    const compiledSlots =
      handle &&
      excludedFromComponentTransform &&
      [...node.facts.usages, ...node.facts.dynamicRenders].some((usage) =>
        usage.wrappers.some(
          ({ renderTag, defaultSlot }) => defaultSlot && NUXT_CLIENT_ONLY_TAG.test(renderTag),
        ),
      )
        ? nuxtDefaultSlotSsr(handle.path, handle.text, fs)
        : undefined;
    const slotEvidence = (
      wrappers: ComponentUsageFact["wrappers"],
    ): Pick<ComponentUsageEdge, "clientOnlySlot" | "unknownSsrSlot"> => {
      let unknownSsrSlot = false;
      const clientOnlySlot = wrappers.some(({ renderTag: tag, offset, defaultSlot, shadowed }) => {
        if (!defaultSlot) return false;
        if (compiledSlots?.get(offset) === "pruned") return true;
        if (shadowed) return false;
        const binding = findBinding(tag);
        if (!binding && excludedFromComponentTransform) {
          if (NUXT_CLIENT_ONLY_TAG.test(tag) && !compiledSlots?.has(offset)) unknownSsrSlot = true;
          return false;
        }
        const name = binding?.source === "#components" ? binding.imported : pascalCase(tag);
        if (
          binding?.source === "vue-client-only" ||
          binding?.source === "#app/components/client-only"
        )
          return true;
        if (!nuxt || name !== "ClientOnly" || (binding && binding.source !== "#components"))
          return false;
        const registered = registry?.get(name);
        const locallyRegistered = node.facts.localComponents?.some((localName) =>
          tagCandidates(tag).includes(localName),
        );
        if (!binding && locallyRegistered && excludedFromComponentTransform !== false) return false;
        if (registered)
          return /(?:^|\/)nuxt\/dist\/app\/components\/client-only(?:\.[^/]+)?$/.test(
            registered.file,
          );
        return !!binding || !locallyRegistered;
      });
      return clientOnlySlot
        ? { clientOnlySlot: true }
        : unknownSsrSlot
          ? { unknownSsrSlot: true }
          : {};
    };
    const ssrDynamicBindings = new Set<string>();
    for (const render of node.facts.dynamicRenders) {
      const slot = slotEvidence(render.wrappers);
      if (!slot.clientOnlySlot && render.binding) ssrDynamicBindings.add(render.binding);
      const binding: ComponentNode["facts"]["imports"][number] | undefined =
        node.facts.imports.find((item) => item.local === render.binding);
      const entry: { file: string; mode?: ComponentUsageEdge["nuxtMode"] } | undefined =
        binding?.source === "#components"
          ? (registry?.get(binding.imported) ??
            registry?.get(binding.imported.replace(/^Lazy(?=[A-Z])/, "")))
          : render.name === undefined
            ? undefined
            : resolveRuntimeComponent(node.facts, registry, render.name);
      const target: string | undefined = entry?.file
        ? resolve(session.root, entry.file)
        : binding && resolveSfc(fact, binding.source, binding.imported);
      const callee: ComponentNode | undefined = target ? components.get(target) : undefined;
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
    for (const { binding, offset } of node.facts.templateOnlyDynamicLookups ?? []) {
      if (ssrDynamicBindings.has(binding)) continue;
      const offsets = prunedLookups.get(fact.path) ?? new Set<number>();
      offsets.add(offset);
      prunedLookups.set(fact.path, offsets);
    }
    for (const usage of node.facts.usages) {
      const edge: ComponentUsageEdge = { from: fact.path, usage, ...slotEvidence(usage.wrappers) };
      const binding = usage.tag.includes(".") ? undefined : findBinding(usage.tag);
      if (binding && binding.source !== "#components") {
        const target = node.importedComponents.get(binding.local);
        if (target) Object.assign(edge, { target, resolvedBy: "import" });
      } else {
        const name = (binding?.imported ?? pascalCase(usage.tag)).replace(/^Lazy(?=[A-Z])/, "");
        const candidates = usage.tag.includes(".") ? [] : tagCandidates(usage.tag);
        const implicit =
          candidates.length > 0 &&
          !candidates.some((tag) => node.facts.setupBindings.includes(tag));
        const runtimeEntry = binding
          ? registry?.get(name)
          : !implicit
            ? undefined
            : excludedFromComponentTransform
              ? resolveRuntimeComponent(node.facts, registry, usage.tag)
              : registry?.get(name);
        const entry = runtimeEntry ?? registry?.get(name);
        if (typeof entry?.file === "string") {
          const target = isAbsolute(entry.file) ? entry.file : resolve(session.root, entry.file);
          Object.assign(edge, { target, resolvedBy: "nuxt-components", nuxtMode: entry.mode });
          if (runtimeEntry) edge.nuxtRuntimeBinding = true;
          if (
            usesLazyHydration &&
            runtimeEntry &&
            !binding &&
            entry.mode !== "server" &&
            /^(?:lazy-|Lazy(?=[A-Z]))/.test(usage.tag) &&
            !candidates.some(
              (tag) => usage.scope.includes(tag) || node.facts.localComponents?.includes(tag),
            )
          ) {
            const prop = lazyHydrationProp(usage, compilerResolution);
            if (prop) edge.nuxtLazyHydration = { prop };
          }
        } else if (
          nuxt &&
          candidates.length > 0 &&
          !candidates.some(
            (tag) => usage.scope.includes(tag) || node.facts.localComponents?.includes(tag),
          )
        ) {
          edge.unresolvedNuxtName = name;
        }
      }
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
      let registry = transformsLiteralLookups ? lookupRegistries.get(nuxt) : undefined;
      if (transformsLiteralLookups && !registry) {
        const entries = new Map<string, { server: string[]; browser: string[] }>();
        for (const { name, file, mode } of nuxt.manifest?.resolvedComponents ?? []) {
          const entry = entries.get(name) ?? { server: [], browser: [] };
          if (mode === "server" || mode === "all") entry.server.push(file);
          if (mode === "client" || mode === "all") entry.browser.push(file);
          entries.set(name, entry);
        }
        registry = entries;
        lookupRegistries.set(nuxt, registry);
      }
      collectUntrackedRegistryReferences(
        fact,
        handle.scriptAst,
        nuxt.components,
        session.root,
        ssrTargets,
        browserTargets,
        registry,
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
  return { components, unresolved };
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
function indirectSfcImports(
  fact: FileFacts,
  resolveSfc: (from: FileFacts, source: string, imported: string) => string | undefined,
): string[] {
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
  const calls: CallExpression[] = [];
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
  walkAstFacts(ast, (value) => {
    const node = value as Node;
    if (node.type === "ImportDeclaration" && node.importKind !== "type") {
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        const name =
          specifier.type === "ImportSpecifier"
            ? specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value
            : undefined;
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
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type")
            add(
              specifier.local.type === "Identifier" ? specifier.local.name : specifier.local.value,
            );
        }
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
    const name = args[0];
    const staticName =
      name?.type === "Literal" && typeof name.value === "string"
        ? name.value
        : name?.type === "TemplateLiteral" && name.expressions.length === 0
          ? (name.quasis[0]?.value.cooked ?? undefined)
          : undefined;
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
