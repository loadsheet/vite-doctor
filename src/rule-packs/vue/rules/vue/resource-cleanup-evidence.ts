import type { AnyNode } from "../../../../core/rule-authoring.js";
import { dirname, isAbsolute, resolve } from "pathe";
import picomatch from "picomatch";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { ImportGraph, NuxtProjectInfo, RuleContext } from "../../../../core/index.js";
import { isClientGuardedExecution } from "../../../../core/internal/doctor-helpers.js";
import { loadVueCompilerSfc } from "../../../../core/internal/lazy-parsers.js";
import { appAliases } from "../../../../core/internal/nuxt-import-paths.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import {
  analyzeScript,
  perFile,
  scriptMayName,
  scriptScope,
  type ScopeVariable as Variable,
} from "../../../../core/internal/script-scope.js";
import { parseVueScriptsResult } from "../../../../core/internal/sfc.js";
import { SFC_TEMPLATE_PARSE_OPTIONS } from "../../../../core/internal/template.js";
import { stateEmptyOnServer } from "../../../nuxt/rules/nuxt/browser-global-callers.js";
import { renderTemplateReads, templateHandlerReads } from "./template-reads.js";
import { namePattern } from "./shared.js";
import { setParent } from "../../../../core/ast.js";

type ResourceKind = "interval" | "timeout" | "observer" | "socket" | "listener";

interface Resource {
  node: AnyNode;
  kind: ResourceKind;
  handle?: string;
  owner: AnyNode;
  event?: {
    browser: boolean;
    target?: string;
    type?: string;
    listener?: string;
    capture?: boolean;
  };
}

type ConditionEvidence = Pick<Resource, "node" | "handle" | "event">;

/** What `createResourceEvidence` collects from a file, shared by the checks that read it. */
interface ResourceState {
  ctx: RuleContext;
  clientComponent: boolean;
  nodes: AnyNode[];
  parents: Map<AnyNode, AnyNode>;
  bindings: Map<AnyNode, Variable | null>;
  moduleBindings: Map<string, Variable>;
  variableIds: Map<Variable, number>;
  setupPrograms: Set<AnyNode>;
  descriptor: SFCDescriptor | undefined;
  emptyOnServer: ReturnType<typeof stateEmptyOnServer> | undefined;
  resources: Resource[];
  watchers: Map<AnyNode, AnyNode>;
  watcherCalls: Map<AnyNode, AnyNode[]>;
}

const GLOBAL_RECEIVERS = new Set(["window", "document", "globalThis", "self"]);
const LIFECYCLE_CLEANUP = new Set(["onUnmounted", "onBeforeUnmount", "onScopeDispose"]);
// VueUse's tryOn* helpers register the same Vue hook when a component or effect scope is active.
const VUEUSE_CLEANUP = new Set(["tryOnUnmounted", "tryOnBeforeUnmount", "tryOnScopeDispose"]);
const VUE_SOURCES = new Set(["vue"]);
const VUEUSE_SOURCES = new Set(["@vueuse/core", "@vueuse/shared"]);
const MOUNT_HOOKS = new Set(["onMounted", "onBeforeMount"]);
const OPTIONS_ACQUIRE = new Set(["beforeCreate", "created", "beforeMount", "mounted"]);
const OPTIONS_CLEANUP = new Set(["beforeUnmount", "unmounted"]);
const WATCHERS = new Set(["watch", "watchEffect", "watchPostEffect", "watchSyncEffect"]);
const RESOURCE_NAMES = namePattern([
  "setInterval",
  "setTimeout",
  "addEventListener",
  "ResizeObserver",
  "IntersectionObserver",
  "WebSocket",
]);
const WATCHER_NAMES = namePattern(["watch"]);

export function uncleanedLifecycleResources(
  ctx: RuleContext,
): Array<{ start: number; end: number }> {
  if (!fileMayAcquireResource(ctx)) return [];
  const evidence = resourceEvidence(ctx);
  return evidence.resources
    .filter(
      (resource) =>
        resource.kind !== "timeout" &&
        (!resource.event || resource.event.browser) &&
        evidence.hasVueOwner(resource) &&
        !evidence.transfers(resource) &&
        !evidence.cleans(resource) &&
        !evidence.cleansWatcher(resource),
    )
    .map((resource) => ({ start: resource.node.start, end: resource.node.end }));
}

export async function uncleanedWatcherResources(
  ctx: RuleContext,
): Promise<Array<{ start: number; end: number }>> {
  if (!scriptMayName(ctx, WATCHER_NAMES) || !fileMayAcquireResource(ctx)) return [];
  const evidence = resourceEvidence(ctx, await isNuxtClientComponent(ctx));
  return evidence.watcherResources
    .filter(
      (resource) =>
        (!resource.event || resource.event.browser) && !evidence.cleansWatcher(resource),
    )
    .map((resource) => ({ start: resource.node.start, end: resource.node.end }));
}

async function isNuxtClientComponent(ctx: RuleContext): Promise<boolean> {
  const nuxt = ctx.project.nuxt;
  if (
    ctx.project.framework !== "nuxt" ||
    !nuxt?.manifest?.isCurrent ||
    nuxt.ssr === false ||
    !ctx.file.path.endsWith(".client.vue")
  )
    return false;
  const entries = [...nuxt.components.values()].filter(
    (entry) => resolve(ctx.project.root, entry.file) === ctx.file.path,
  );
  if (!entries.length || entries.some((entry) => entry.mode !== "client")) return false;
  const graph = await ctx.inventory.importGraph();
  return (
    graph.files.includes(ctx.file.path) &&
    !graph
      .importersOf(ctx.file.path)
      .some((edge) => !edge.typeOnly && edge.specifier !== "#components") &&
    !globImportsFor(ctx, graph, nuxt).some((matches) => matches(ctx.file.path))
  );
}

const globImportsByGraph = new WeakMap<ImportGraph, Array<(path: string) => boolean>>();

function globImportsFor(ctx: RuleContext, graph: ImportGraph, nuxt: NuxtProjectInfo) {
  const cached = globImportsByGraph.get(graph);
  if (cached) return cached;
  const matchers: Array<(path: string) => boolean> = [];
  for (const file of graph.files) {
    const text = ctx.fs.readText(file);
    if (text == null) {
      matchers.push(() => true);
      break;
    }
    if (!text.includes("import.meta.glob")) continue;
    const script = file.endsWith(".vue")
      ? parseGlobImporterSfc(file, text)
      : parseScriptResult(file, text);
    if (script.incomplete) matchers.push(() => true);
    if (script.ast)
      collectGlobImports(script.ast, globPathResolver(ctx.project.root, nuxt, file), matchers);
  }
  globImportsByGraph.set(graph, matchers);
  return matchers;
}

function parseGlobImporterSfc(file: string, text: string) {
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  const script = parseVueScriptsResult(file, descriptor, text);
  return { ast: script.ast, incomplete: errors.length > 0 || script.incomplete };
}

function globPathResolver(root: string, nuxt: NuxtProjectInfo, file: string) {
  const aliases = new Map(appAliases(nuxt));
  const layer =
    nuxt.localLayerAliases === false
      ? undefined
      : nuxt.layers
          .filter((entry) => entry.srcDir && file.startsWith(`${resolve(root, entry.srcDir)}/`))
          .sort((left, right) => right.srcDir!.length - left.srcDir!.length)[0];
  if (layer && layer !== nuxt.layers[0]) {
    for (const [alias, dir] of [
      ["~", layer.srcDir],
      ["@", layer.srcDir],
      ["~~", layer.root],
      ["@@", layer.root],
    ] as const) {
      aliases.set(alias, layer.aliases?.[alias] ?? (dir && resolve(root, dir)));
    }
  }
  return (glob: string): { base: string; pattern: string } | undefined => {
    const relativePrefix = /^(?:\.\.?\/)+/.exec(glob)?.[0];
    if (relativePrefix)
      return {
        base: resolve(dirname(file), relativePrefix),
        pattern: glob.slice(relativePrefix.length),
      };
    if (glob.startsWith("/")) return { base: root, pattern: glob.slice(1) };
    for (const [alias, target] of aliases) {
      if (!glob.startsWith(`${alias}/`)) continue;
      if (target && isAbsolute(target))
        return { base: target, pattern: glob.slice(alias.length + 1) };
      break;
    }
  };
}

function resolvedGlobMatcher(base: string, pattern: string) {
  if (!/^[\w./*?{},-]+$/.test(pattern)) return;
  const segments = pattern.split("/");
  const wildcard = segments.findIndex((segment) => /[*?{]/.test(segment));
  const prefix = wildcard === -1 ? segments.slice(0, -1) : segments.slice(0, wildcard);
  const suffix = segments.slice(prefix.length);
  if (suffix.some((segment) => !segment || segment === "." || segment === "..")) return;

  const directory = `${resolve(base, ...prefix).replace(/\/$/, "")}/`;
  const matches = picomatch(suffix.join("/"), { dot: true });
  return (path: string) => path.startsWith(directory) && matches(path.slice(directory.length));
}

function collectGlobImports(
  node: AnyNode,
  resolveGlob: ReturnType<typeof globPathResolver>,
  matchers: Array<(path: string) => boolean>,
) {
  const callee = node.type === "CallExpression" ? unwrap(node.callee) : undefined;
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.name === "glob" &&
    isImportMeta(callee.object)
  ) {
    const [arg, options] = node.arguments;
    const patterns = arg?.type === "ArrayExpression" ? arg.elements : [arg];
    const unknownResolution =
      options &&
      (options.type !== "ObjectExpression" ||
        options.properties.some(
          (prop: AnyNode) =>
            propertyName(prop) === "base" ||
            (propertyName(prop) === "caseSensitive" &&
              (prop.value?.type !== "Literal" || prop.value.value !== true)) ||
            prop.computed ||
            prop.type === "SpreadElement",
        ));
    const includes: Array<(path: string) => boolean> = [];
    const excludes: Array<(path: string) => boolean> = [];
    let unknownInclude = false;
    for (const patternNode of patterns) {
      const pattern =
        patternNode?.type === "TemplateLiteral" && !patternNode.expressions.length
          ? patternNode.quasis[0].value.raw
          : patternNode?.type === "Literal"
            ? patternNode.value
            : undefined;
      if (typeof pattern !== "string") {
        if (patternNode) unknownInclude = true;
        continue;
      }
      const excluded = pattern.startsWith("!");
      const glob = excluded ? pattern.slice(1) : pattern;
      const resolved = unknownResolution ? undefined : resolveGlob(glob);
      const match = resolved && resolvedGlobMatcher(resolved.base, resolved.pattern);
      if (!match) {
        if (!excluded) unknownInclude = true;
        continue;
      }
      (excluded ? excludes : includes).push(match);
    }
    if (unknownInclude) matchers.push(() => true);
    else if (includes.length)
      matchers.push(
        (path) => includes.some((match) => match(path)) && !excludes.some((match) => match(path)),
      );
  }
  for (const child of children(node)) collectGlobImports(child, resolveGlob, matchers);
}

export function replaceableEventListeners(ctx: RuleContext): Array<{ start: number; end: number }> {
  if (!fileMayAcquireResource(ctx)) return [];
  const evidence = resourceEvidence(ctx);
  return evidence.resources
    .filter((resource) => resource.event && evidence.canUseEventListener(resource))
    .map((resource) => ({ start: resource.node.start, end: resource.node.end }));
}

function fileMayAcquireResource(ctx: RuleContext): boolean {
  return perFile(
    ctx,
    "mayAcquireResource",
    () => scriptMayName(ctx, RESOURCE_NAMES) && mayAcquireResource(ctx.file.scriptAst),
  );
}

function resourceEvidence(ctx: RuleContext, clientComponent = false) {
  return perFile(
    ctx,
    clientComponent ? "clientComponentResourceEvidence" : "resourceEvidence",
    () => createResourceEvidence(ctx, clientComponent),
  );
}

function mayAcquireResource(node: AnyNode): boolean {
  if (!node) return false;
  const callee = unwrap(node.callee);
  const name =
    callee?.type === "Identifier"
      ? callee.name
      : callee?.type === "MemberExpression"
        ? memberName(callee)
        : undefined;
  if (
    node.type === "CallExpression" &&
    ["setInterval", "setTimeout", "addEventListener"].includes(name)
  )
    return true;
  if (
    node.type === "NewExpression" &&
    ["ResizeObserver", "IntersectionObserver", "WebSocket"].includes(name)
  )
    return true;
  return children(node).some(mayAcquireResource);
}

function createResourceEvidence(ctx: RuleContext, clientComponent: boolean) {
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  const state: ResourceState = {
    ctx,
    clientComponent,
    nodes: [],
    parents: new Map(),
    bindings: new Map(),
    moduleBindings: new Map(),
    variableIds: new Map(),
    setupPrograms: new Set(),
    descriptor,
    emptyOnServer:
      descriptor && ctx.project.framework === "nuxt" ? stateEmptyOnServer(ctx) : undefined,
    resources: [],
    watchers: new Map(),
    watcherCalls: new Map(),
  };
  const blocks = descriptor
    ? [descriptor.script, descriptor.scriptSetup]
        .filter((block) => block !== null)
        .map((block) => ({
          text: block.content,
          offset: block.loc.start.offset,
          dialect:
            block.lang === "jsx" || block.lang === "tsx" ? ("tsx" as const) : ("ts" as const),
          setup: block === descriptor.scriptSetup,
        }))
    : [
        {
          text: ctx.file.text,
          offset: 0,
          dialect: /\.[jt]sx$/.test(ctx.file.relativePath) ? ("tsx" as const) : ("ts" as const),
          setup: false,
        },
      ];

  for (const block of blocks) {
    // Indexing rewrites node offsets, so SFC blocks keep private ASTs instead of shared ones.
    const analysis = descriptor
      ? analyzeScript(block.text, block.dialect)
      : scriptScope(ctx, block.text, block.dialect);
    if (!analysis) continue;
    try {
      const { ast, scopeManager } = analysis;
      index(state, ast, undefined, block.offset);
      if (block.setup) state.setupPrograms.add(ast);
      for (const scope of scopeManager.scopes) {
        for (const variable of scope.variables) {
          state.variableIds.set(variable, state.variableIds.size);
          for (const identifier of variable.identifiers) state.bindings.set(identifier, variable);
          if (!block.setup && scope.type === "module" && variable.isValueVariable)
            state.moduleBindings.set(variable.name, variable);
        }
        for (const reference of scope.references) {
          state.bindings.set(
            reference.identifier,
            reference.resolved ??
              (block.setup ? state.moduleBindings.get(reference.identifier.name) : null) ??
              null,
          );
        }
      }
    } catch {
      continue;
    }
  }

  for (const node of state.nodes) {
    if (node.type !== "CallExpression" && node.type !== "NewExpression") continue;
    const api = browserApi(state, node.callee);
    let kind: ResourceKind | undefined;
    if (node.type === "CallExpression" && api === "setInterval") kind = "interval";
    if (node.type === "CallExpression" && api === "setTimeout") kind = "timeout";
    if (
      node.type === "NewExpression" &&
      (api === "ResizeObserver" || api === "IntersectionObserver")
    )
      kind = "observer";
    if (node.type === "NewExpression" && api === "WebSocket") kind = "socket";
    const callee = unwrap(node.callee);
    if (
      node.type === "CallExpression" &&
      (api === "addEventListener" ||
        (callee?.type === "MemberExpression" && memberName(callee) === "addEventListener"))
    )
      kind = "listener";
    if (!kind) continue;
    state.resources.push({
      node,
      kind,
      handle: assignedHandle(state, node),
      owner: owner(state, node),
      event:
        kind === "listener"
          ? {
              browser: api === "addEventListener",
              target: listenerTarget(state, callee),
              type: identity(state, node.arguments[0]),
              listener: identity(state, node.arguments[1]),
              capture: captureValue(node.arguments[2]),
            }
          : undefined,
    });
  }

  for (const node of state.nodes) {
    if (node.type !== "CallExpression") continue;
    const api = vueApi(state, node.callee);
    if (!WATCHERS.has(api ?? "")) continue;
    const effect = callback(state, node.arguments[api === "watch" ? 1 : 0]);
    if (!effect) continue;
    const parameter = effect.params[api === "watch" ? 2 : 0];
    state.watchers.set(
      effect,
      parameter?.type === "AssignmentPattern" ? parameter.left : parameter,
    );
    state.watcherCalls.set(effect, [...(state.watcherCalls.get(effect) ?? []), node]);
  }

  return {
    resources: state.resources,
    watcherResources: state.resources
      .map((resource) => ({ ...resource, owner: owner(state, resource.node, false) }))
      .filter((resource) => state.watchers.has(resource.owner)),
    cleans: (resource: Resource) => cleans(state, resource),
    cleansWatcher: (resource: Resource) => cleansWatcher(state, resource),
    transfers: (resource: Resource) => transfers(state, resource),
    hasVueOwner: (resource: Resource) => hasVueOwner(state, resource),
    canUseEventListener: (resource: Resource) => canUseEventListener(state, resource),
  };
}

function index(state: ResourceState, node: AnyNode, parent: AnyNode, offset: number) {
  if (!node || typeof node !== "object" || typeof node.type !== "string") return;
  if (parent) {
    state.parents.set(node, parent);
    if (state.emptyOnServer) setParent(node, parent);
  }
  if (node.range) {
    node.start = offset + node.range[0];
    node.end = offset + node.range[1];
  }
  state.nodes.push(node);
  for (const child of children(node)) index(state, child, node, offset);
}

function identity(state: ResourceState, expression: AnyNode): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = state.bindings.get(node);
    return variable ? `binding:${state.variableIds.get(variable)}` : `global:${node.name}`;
  }
  if (node?.type === "Literal") return `literal:${JSON.stringify(node.value)}`;
  if (node?.type === "ThisExpression") {
    for (let current = state.parents.get(node); current; current = state.parents.get(current)) {
      if (!isFunction(current) || current.type === "ArrowFunctionExpression") continue;
      const option = componentOption(state, current);
      return option ? `component:${option.options.start}` : undefined;
    }
  }
  if (node?.type === "MemberExpression") {
    const object = identity(state, node.object);
    const member = memberName(node);
    return object && member !== undefined ? `${object}[${JSON.stringify(member)}]` : undefined;
  }
  return undefined;
}

function browserApi(state: ResourceState, expression: AnyNode): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier" && !state.bindings.get(node)) return node.name;
  if (node?.type !== "MemberExpression") return;
  const receiver = unwrap(node.object);
  if (
    receiver?.type === "Identifier" &&
    GLOBAL_RECEIVERS.has(receiver.name) &&
    !state.bindings.get(receiver)
  )
    return memberName(node);
}

function vueApi(state: ResourceState, expression: AnyNode): string | undefined {
  return importedApi(state, expression, VUE_SOURCES);
}

function importedApi(
  state: ResourceState,
  expression: AnyNode,
  sources: Set<string>,
): string | undefined {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = state.bindings.get(node);
    if (!variable) return node.name;
    for (const definition of variable.defs) {
      if (
        definition.type === "ImportBinding" &&
        definition.parent.type === "ImportDeclaration" &&
        sources.has(definition.parent.source.value) &&
        definition.node.type === "ImportSpecifier"
      )
        return definition.node.imported.type === "Identifier"
          ? definition.node.imported.name
          : definition.node.imported.value;
    }
  }
  if (node?.type === "MemberExpression") {
    const variable = state.bindings.get(unwrap(node.object));
    if (
      variable?.defs.some(
        (definition) =>
          definition.type === "ImportBinding" &&
          definition.parent.type === "ImportDeclaration" &&
          sources.has(definition.parent.source.value) &&
          definition.node.type === "ImportNamespaceSpecifier",
      )
    )
      return memberName(node);
  }
}

function owner(state: ResourceState, node: AnyNode, includeMountHooks = true): AnyNode {
  let current = state.parents.get(node);
  while (current) {
    if (isFunction(current)) {
      const call = state.parents.get(current);
      if (
        includeMountHooks &&
        call?.type === "CallExpression" &&
        call.arguments[0] === current &&
        MOUNT_HOOKS.has(vueApi(state, call.callee) ?? "")
      ) {
        current = state.parents.get(call);
        continue;
      }
      return current;
    }
    if (current.type === "Program") return current;
    current = state.parents.get(current);
  }
  return node;
}

function componentOption(state: ResourceState, fn: AnyNode) {
  const property = state.parents.get(fn);
  if (property?.type !== "Property" || property.value !== fn) return undefined;
  let name = propertyName(property);
  let options = state.parents.get(property);
  const group = state.parents.get(options);
  if (group?.type === "Property" && ["methods", "computed"].includes(propertyName(group) ?? "")) {
    name = propertyName(group);
    options = state.parents.get(group);
  }
  if (!name || options?.type !== "ObjectExpression") return undefined;
  const container = state.parents.get(options);
  const factory =
    container?.type === "CallExpression" && container.arguments[0] === options
      ? vueApi(state, container.callee)
      : undefined;
  if (
    container?.type === "ExportDefaultDeclaration" ||
    ["defineComponent", "createApp", "createSSRApp"].includes(factory ?? "") ||
    (container?.type === "VariableDeclarator" &&
      state.bindings
        .get(container.id)
        ?.references.some(
          (reference) =>
            state.parents.get(reference.identifier)?.type === "ExportDefaultDeclaration",
        ))
  )
    return { options, name, factory };
}

function isComponentSetup(state: ResourceState, fn: AnyNode): boolean {
  if (componentOption(state, fn)?.name === "setup") return true;
  const isSetupArgument = (node: AnyNode) => {
    let argument = node;
    let call = state.parents.get(argument);
    while (call && unwrap(call) === node) {
      argument = call;
      call = state.parents.get(argument);
    }
    return (
      call?.type === "CallExpression" &&
      call.arguments[0] === argument &&
      vueApi(state, call.callee) === "defineComponent" &&
      callback(state, argument) === fn
    );
  };
  return (
    isSetupArgument(fn) ||
    !!functionBinding(state, fn)?.references.some((reference) =>
      isSetupArgument(reference.identifier),
    )
  );
}

function functionBinding(state: ResourceState, fn: AnyNode): Variable | null | undefined {
  const declarator = state.parents.get(fn);
  return state.bindings.get(
    fn.id ?? (declarator?.type === "VariableDeclarator" ? declarator.id : undefined),
  );
}

function listenerTarget(state: ResourceState, callee: AnyNode): string | undefined {
  if (browserApi(state, callee))
    return callee.object?.name === "document" ? "global:document" : "global:window";
  return identity(state, callee.object);
}

function assignedHandle(state: ResourceState, node: AnyNode): string | undefined {
  let current = node;
  let parent = state.parents.get(current);
  while (parent && unwrap(parent) === current) {
    current = parent;
    parent = state.parents.get(current);
  }
  if (parent?.type === "VariableDeclarator" && parent.init === current)
    return identity(state, parent.id);
  if (parent?.type === "AssignmentExpression" && parent.right === current)
    return identity(state, parent.left);
  return undefined;
}

function disposes(state: ResourceState, node: AnyNode, resource: Resource): boolean {
  if (node.type !== "CallExpression") return false;
  if (resource.event) {
    const { event } = resource;
    const callee = unwrap(node.callee);
    return (
      (browserApi(state, callee) === "removeEventListener" ||
        (callee?.type === "MemberExpression" && memberName(callee) === "removeEventListener")) &&
      event.target !== undefined &&
      listenerTarget(state, callee) === event.target &&
      event.type !== undefined &&
      identity(state, node.arguments[0]) === event.type &&
      event.listener !== undefined &&
      identity(state, node.arguments[1]) === event.listener &&
      event.capture !== undefined &&
      captureValue(node.arguments[2]) === event.capture &&
      !changedAfterAcquisition(state, event.target, resource, node) &&
      !changedAfterAcquisition(state, event.type, resource, node) &&
      !changedAfterAcquisition(state, event.listener, resource, node)
    );
  }
  return (
    releases(state, node, resource) &&
    !changedAfterAcquisition(state, resource.handle, resource, node)
  );
}

function releases(state: ResourceState, node: AnyNode, resource: Resource): boolean {
  if (node.type !== "CallExpression" || !resource.handle) return false;
  if (resource.kind === "interval" || resource.kind === "timeout") {
    return (
      ["clearInterval", "clearTimeout"].includes(browserApi(state, node.callee) ?? "") &&
      identity(state, node.arguments[0]) === resource.handle
    );
  }
  const callee = unwrap(node.callee);
  return (
    callee?.type === "MemberExpression" &&
    memberName(callee) === (resource.kind === "observer" ? "disconnect" : "close") &&
    identity(state, callee.object) === resource.handle
  );
}

function callback(
  state: ResourceState,
  expression: AnyNode,
  deferred = false,
  seen = new Set<Variable>(),
): AnyNode {
  const node = unwrap(expression);
  if (isFunction(node)) return node;
  if (node?.type !== "Identifier") return undefined;
  const variable = state.bindings.get(node);
  if (!variable || seen.has(variable)) return undefined;
  seen.add(variable);
  for (const definition of variable?.defs ?? []) {
    const init = definition.type === "Variable" ? definition.node.init : undefined;
    if (
      variable?.references.some(
        (reference) =>
          reference.isWrite() &&
          reference.writeExpr !== init &&
          (deferred || (reference.identifier as AnyNode).start < node.start),
      )
    )
      return undefined;
    if (definition.type === "FunctionName") return definition.node;
    if (definition.type === "Variable") return callback(state, init, false, seen);
  }
}

function changedAfterAcquisition(
  state: ResourceState,
  key: string | undefined,
  resource: Resource,
  disposal: AnyNode,
): boolean {
  if (!key) return false;
  for (const node of state.nodes) {
    if (
      node.start <= resource.node.start ||
      (owner(state, node) === owner(state, disposal) && node.start > disposal.start)
    )
      continue;
    if (
      node.type === "AssignmentExpression" &&
      unwrap(node.right) !== resource.node &&
      replaces(identity(state, node.left), key)
    )
      return true;
    if (node.type === "UpdateExpression" && replaces(identity(state, node.argument), key))
      return true;
  }
  return false;
}

function replaces(written: string | undefined, captured: string): boolean {
  return written !== undefined && (written === captured || captured.startsWith(`${written}[`));
}

function conditionValue(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
): boolean | undefined {
  node = unwrap(node);
  if (node?.type === "Literal") return Boolean(node.value);
  const clientValue = clientFlagValue(state, node);
  if (resource && clientValue !== undefined && acquiresOnlyOnClient(state, resource.node))
    return clientValue;
  if (node?.type === "UnaryExpression" && node.operator === "!") {
    const value = conditionValue(state, node.argument, resource);
    return value === undefined ? undefined : !value;
  }
  const key = identity(state, node);
  if (key !== undefined && (key === resource?.handle || key === resource?.event?.target))
    return true;
  if (resource?.handle && node?.type === "BinaryExpression") {
    const sides = [node.left, node.right];
    const nullish = sides.some((side) => isNullish(state, side));
    if (nullish && sides.some((side) => identity(state, side) === resource.handle)) {
      if (node.operator === "!==" || node.operator === "!=") return true;
      if (node.operator === "===" || node.operator === "==") return false;
    }
  }
  return undefined;
}

function clientFlagValue(state: ResourceState, node: AnyNode): boolean | undefined {
  node = unwrap(node);
  if (state.ctx.project.framework !== "nuxt" || !node) return undefined;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = clientFlagValue(state, node.argument);
    return value === undefined ? undefined : !value;
  }
  if (node.type !== "MemberExpression") return undefined;
  const object = unwrap(node.object);
  if (
    isImportMeta(object) ? node.computed : object?.name !== "process" || state.bindings.get(object)
  )
    return undefined;
  const name = memberName(node);
  return name === "client" ? true : name === "server" ? false : undefined;
}

function insideClientGuard(state: ResourceState, node: AnyNode): boolean {
  for (
    let parent = state.parents.get(node);
    parent;
    node = parent, parent = state.parents.get(node)
  ) {
    if (
      (["IfStatement", "ConditionalExpression"].includes(parent.type) &&
        ((parent.consequent === node && clientFlagValue(state, parent.test) === true) ||
          (parent.alternate === node && clientFlagValue(state, parent.test) === false))) ||
      (parent.type === "LogicalExpression" &&
        parent.right === node &&
        ((parent.operator === "&&" && clientFlagValue(state, parent.left) === true) ||
          (parent.operator === "||" && clientFlagValue(state, parent.left) === false)))
    )
      return true;
  }
  return false;
}

function acquiresOnlyOnClient(state: ResourceState, acquisition: AnyNode): boolean {
  const callee = unwrap(acquisition.callee);
  const receiver = unwrap(callee.object);
  if (callee.type === "Identifier" && browserApi(state, callee) === "addEventListener") return true;
  if (browserApi(state, callee) && ["window", "document", "self"].includes(receiver?.name))
    return true;
  return runsOnlyOnClient(state, acquisition);
}

function runsOnlyOnClient(state: ResourceState, node: AnyNode, seen = new Set<AnyNode>()): boolean {
  const scope = owner(state, node, false);
  if (isMountCallback(state, scope)) return true;
  const option = componentOption(state, scope);
  if (option?.factory === "createApp" || ["beforeMount", "mounted"].includes(option?.name ?? ""))
    return true;
  if (insideClientGuard(state, node)) return true;
  const calls = state.watcherCalls.get(scope);
  if (calls?.length) {
    if (seen.has(scope)) return false;
    const next = new Set(seen).add(scope);
    // `watch(open, onChange)` is lazy, but a direct `onChange(true)` from setup runs during SSR.
    const direct = (functionBinding(state, scope)?.references ?? []).flatMap((reference) => {
      const call = state.parents.get(reference.identifier);
      return call?.type === "CallExpression" && call.callee === reference.identifier ? [call] : [];
    });
    return (
      direct.every((site) => runsOnlyOnClient(state, site, next)) &&
      calls.every((call) => {
        const callOwner = owner(state, call, false);
        return (
          insideClientGuard(state, call) ||
          skipsDuringSsr(state, call) ||
          isMountCallback(state, callOwner) ||
          (state.clientComponent &&
            (state.setupPrograms.has(callOwner) || isComponentSetup(state, callOwner))) ||
          (state.emptyOnServer &&
            vueApi(state, call.callee) === "watch" &&
            call.arguments[1] === scope &&
            isClientGuardedExecution(
              node,
              {
                source: state.ctx.file.text,
                nuxt: state.ctx.project.nuxt,
                vueSfc: true,
                emptyOnServer: state.emptyOnServer,
              },
              () => false,
            ))
        );
      })
    );
  }
  // A local helper runs only on the client when every caller does, e.g. a lazy watcher.
  if (!isFunction(scope) || seen.has(scope) || exported(state, scope)) return false;
  if (isScopeHook(state, state.parents.get(scope), scope)) return false;
  const sites = callSites(state, scope);
  const next = new Set(seen).add(scope);
  return (
    !!sites?.length &&
    sites.every(
      (site) =>
        MOUNT_HOOKS.has(vueApi(state, site.callee) ?? "") || runsOnlyOnClient(state, site, next),
    )
  );
}

function exported(state: ResourceState, fn: AnyNode): boolean {
  let declaration = state.parents.get(fn);
  if (declaration?.type === "VariableDeclarator")
    declaration = state.parents.get(state.parents.get(declaration));
  return (
    declaration?.type === "ExportNamedDeclaration" ||
    declaration?.type === "ExportDefaultDeclaration"
  );
}

function isMountCallback(state: ResourceState, scope: AnyNode): boolean {
  const hook = state.parents.get(scope);
  return isScopeHook(state, hook, scope) && MOUNT_HOOKS.has(vueApi(state, hook.callee) ?? "");
}

function skipsDuringSsr(state: ResourceState, call: AnyNode): boolean {
  const api = vueApi(state, call.callee);
  if (api === "watchPostEffect") return true;
  if (api !== "watch") return false;
  const options = unwrap(call.arguments[2]);
  if (!options) return true;
  return (
    options.type === "ObjectExpression" &&
    options.properties.every((property: AnyNode) => {
      const name = propertyName(property);
      if (property.type !== "Property" || property.computed || name === undefined) return false;
      const value = unwrap(property.value);
      if (name === "immediate") return value?.type === "Literal" && !value.value;
      if (name === "flush") return value?.type === "Literal" && value.value !== "sync";
      return true;
    })
  );
}

function mayExit(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
  reached?: AnyNode,
): boolean {
  if (!node || isFunction(node)) return false;
  if (reached && node.end <= reached.start) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "IfStatement") {
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return mayExit(state, value ? node.consequent : node.alternate, resource, reached);
    if (reached && within(reached, node.consequent))
      return mayExit(state, node.consequent, resource, reached);
    if (reached && within(reached, node.alternate))
      return mayExit(state, node.alternate, resource, reached);
  }
  return children(node).some((child) => mayExit(state, child, resource, reached));
}

function executes(
  state: ResourceState,
  node: AnyNode,
  predicate: (node: AnyNode) => boolean,
  resource?: ConditionEvidence,
  exits: (
    state: ResourceState,
    node: AnyNode,
    resource?: ConditionEvidence,
    reached?: AnyNode,
  ) => boolean = mayExit,
  reached?: AnyNode,
): boolean {
  if (!node || isFunction(node)) return false;
  if (predicate(node)) return true;
  const run = (child: AnyNode) => executes(state, child, predicate, resource, exits, reached);
  if (node.type === "BlockStatement" || node.type === "Program") {
    for (const statement of node.body) {
      if (run(statement)) return true;
      const canExit = reached && statement.end <= reached.start ? alwaysExits : exits;
      if (canExit(state, statement, resource, reached)) break;
    }
    return false;
  }
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    if (run(node.test)) return true;
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined) return run(value ? node.consequent : node.alternate);
    if (reached && within(reached, node.consequent)) return run(node.consequent);
    if (reached && within(reached, node.alternate)) return run(node.alternate);
    // When only paths that always exit stop the search, a branch that always exits never
    // reaches what follows, so it holds vacuously.
    const holds = (branch: AnyNode) =>
      run(branch) || (exits === alwaysExits && !!branch && alwaysExits(state, branch, resource));
    return holds(node.consequent) && holds(node.alternate);
  }
  if (node.type === "TryStatement") {
    return run(node.finalizer) || (!!node.handler && run(node.block) && run(node.handler.body));
  }
  if (node.type === "LogicalExpression") {
    if (run(node.left)) return true;
    const value = conditionValue(state, node.left, resource);
    if (
      (node.operator === "&&" && value === true) ||
      (node.operator === "||" && value === false) ||
      (reached && within(reached, node.right))
    )
      return run(node.right);
    return false;
  }
  if (
    [
      "WhileStatement",
      "ForStatement",
      "ForInStatement",
      "ForOfStatement",
      "SwitchStatement",
    ].includes(node.type)
  )
    return false;
  if (node.type === "CallExpression" && MOUNT_HOOKS.has(vueApi(state, node.callee) ?? "")) {
    const mounted = callback(state, node.arguments[0]);
    if (mounted && run(mounted.body)) return true;
  }
  return children(node).some(run);
}

function transfers(state: ResourceState, resource: Resource): boolean {
  if (resource.owner.type === "Program") return false;
  if (discardedCallbackReturn(state, resource.owner)) return false;
  if (
    resource.handle &&
    executes(
      state,
      resource.owner.body,
      (node) =>
        node.type === "ReturnStatement" && identity(state, node.argument) === resource.handle,
      resource,
      mayExit,
      resource.node,
    )
  )
    return true;

  for (let fn = resource.owner; isFunction(fn); fn = owner(state, fn, false)) {
    if (!isComposable(state, fn)) continue;
    const returnsDisposer = (value: AnyNode) => {
      const functions =
        value?.type === "ObjectExpression"
          ? value.properties
              .filter((property: AnyNode) => property.type === "Property")
              .map((property: AnyNode) => property.value)
          : [value];
      return functions.some((expression: AnyNode) => {
        const disposer = callback(state, expression);
        return (
          !!disposer &&
          executes(state, disposer.body, (call) => disposesThrough(state, call, resource), resource)
        );
      });
    };
    return fn.body.type === "BlockStatement"
      ? executes(
          state,
          fn.body,
          (node) => node.type === "ReturnStatement" && returnsDisposer(node.argument),
          resource,
        )
      : returnsDisposer(fn.body);
  }
  return false;
}

function discardedCallbackReturn(state: ResourceState, functionNode: AnyNode): boolean {
  return state.nodes.some((node) => {
    if (node.type !== "CallExpression") return false;
    const api = vueApi(state, node.callee);
    const callbackArgument = api === "watch" ? node.arguments[1] : node.arguments[0];
    if (
      api &&
      (WATCHERS.has(api) || MOUNT_HOOKS.has(api)) &&
      callback(state, callbackArgument) === functionNode
    )
      return true;
    const callee = unwrap(node.callee);
    return (
      callee?.type === "MemberExpression" &&
      memberName(callee) === "forEach" &&
      callback(state, node.arguments[0]) === functionNode
    );
  });
}

function cleans(state: ResourceState, resource: Resource): boolean {
  if (
    executes(
      state,
      bodyOf(resource.owner),
      (node) =>
        node.start > resource.node.start &&
        owner(state, node, false) === owner(state, resource.node, false) &&
        disposes(state, node, resource),
      resource,
      mayExit,
      resource.node,
    )
  )
    return true;
  if (isFunction(resource.owner) && optionsCleanup(state, resource)) return true;
  if (
    !insideWatcher(state, resource.node) &&
    lifecycleCleanup(state, resource.owner, resource, resource.node)
  )
    return true;
  if (helperCleanup(state, resource)) return true;
  if (!resource.event || insideWatcher(state, resource.node)) return false;
  for (
    let scope = owner(state, resource.owner, false);
    scope !== resource.owner && scope;
    scope = isFunction(scope) ? owner(state, scope, false) : undefined
  ) {
    if (lifecycleCleanup(state, scope, resource, entryInScope(state, resource.node, scope)))
      return true;
  }
  return sharedListenerCleanup(state, resource);
}

// `function start() { stop(); timer = setInterval(...) }` with `onBeforeUnmount(stop)`: a local
// helper that reuses one outer handle releases it before every reassignment, and teardown
// releases the last one, so no run's resource is lost.
function helperCleanup(state: ResourceState, resource: Resource): boolean {
  return (
    !resource.event &&
    isFunction(resource.owner) &&
    !state.watchers.has(resource.owner) &&
    !insideWatcher(state, resource.node) &&
    owner(state, resource.node, false) === resource.owner &&
    releasesBeforeReuse(state, resource) &&
    releasedOnTeardown(state, resource)
  );
}

function bodyOf(scope: AnyNode): AnyNode {
  return isFunction(scope) ? scope.body : scope;
}

function optionsCleanup(state: ResourceState, resource: Resource): boolean {
  const option = componentOption(state, resource.owner);
  if (!option || !OPTIONS_ACQUIRE.has(option.name)) return false;
  if (!acquiresOnlyOnClient(state, resource.node) || !runsSynchronously(state, resource.node))
    return false;
  return option.options.properties.some((property: AnyNode) => {
    if (!OPTIONS_CLEANUP.has(propertyName(property) ?? "") || !isFunction(property.value))
      return false;
    return executes(
      state,
      property.value.body,
      (call) => disposes(state, call, resource),
      resource,
    );
  });
}

function lifecycleCleanup(
  state: ResourceState,
  scope: AnyNode,
  resource: Resource,
  reached?: AnyNode,
): boolean {
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  return executes(
    state,
    bodyOf(scope),
    (node) => {
      if (!isCleanupRegistration(state, node) || owner(state, node) !== scope) return false;
      if (!runsSynchronously(state, node, resource)) return false;
      const cleanup = callback(state, node.arguments[0]);
      return (
        !!cleanup &&
        executes(
          state,
          cleanup.body,
          (call) =>
            resource.event
              ? disposesThrough(state, call, resource)
              : disposes(state, call, resource),
          resource,
        )
      );
    },
    resource,
    mayExit,
    reached,
  );
}

function isComposable(state: ResourceState, fn: AnyNode): boolean {
  return /^use[A-Z0-9]/.test(functionBinding(state, fn)?.name ?? "");
}

function isScopeHook(state: ResourceState, call: AnyNode, fn: AnyNode): boolean {
  if (call?.type !== "CallExpression" || call.arguments[0] !== fn) return false;
  const api = vueApi(state, call.callee);
  return (
    MOUNT_HOOKS.has(api ?? "") ||
    (state.ctx.project.framework === "nuxt" && api === "defineNuxtPlugin")
  );
}

function hasVueOwner(state: ResourceState, resource: Resource): boolean {
  return !!state.descriptor || reachesVueOwner(state, resource.node, new Set());
}

function reachesVueOwner(state: ResourceState, node: AnyNode, seen: Set<AnyNode>): boolean {
  for (
    let scope = owner(state, node, false);
    isFunction(scope);
    scope = owner(state, scope, false)
  ) {
    if (seen.has(scope)) return false;
    seen.add(scope);
    if (
      state.watchers.has(scope) ||
      componentOption(state, scope) ||
      isComponentSetup(state, scope) ||
      isComposable(state, scope) ||
      isScopeHook(state, state.parents.get(scope), scope)
    )
      return true;
    if (
      functionBinding(state, scope)?.references.some((reference) => {
        const call = callSite(state, reference.identifier);
        return call && reachesVueOwner(state, call, seen);
      })
    )
      return true;
  }
  return false;
}

function callSite(state: ResourceState, identifier: AnyNode): AnyNode {
  const call = state.parents.get(identifier);
  if (
    call?.type === "CallExpression" &&
    (call.callee === identifier || isScopeHook(state, call, identifier))
  )
    return call;
}

function callSites(state: ResourceState, fn: AnyNode): AnyNode[] | undefined {
  const variable = functionBinding(state, fn);
  if (
    !variable ||
    (state.descriptor &&
      (renderTemplateReads(state.ctx).has(variable.name) ||
        templateHandlerReads(state.ctx).has(variable.name)))
  )
    return undefined;
  const calls: AnyNode[] = [];
  for (const reference of variable.references) {
    if (reference.init) continue;
    const call = callSite(state, reference.identifier);
    if (!call) return undefined;
    calls.push(call);
  }
  return calls;
}

function entryInScope(
  state: ResourceState,
  node: AnyNode,
  scope: AnyNode,
  seen = new Set<AnyNode>(),
): AnyNode {
  if (owner(state, node) === scope) return node;
  const fn = owner(state, node, false);
  if (!isFunction(fn) || seen.has(fn)) return undefined;
  seen.add(fn);
  const calls = callSites(state, fn);
  return calls?.length === 1 ? entryInScope(state, calls[0], scope, seen) : undefined;
}

function activeVueScope(state: ResourceState, node: AnyNode, seen = new Set<AnyNode>()): AnyNode {
  const fn = owner(state, node, false);
  if (!runsSynchronously(state, node)) return undefined;
  if (state.setupPrograms.has(fn)) return fn;
  if (!isFunction(fn) || seen.has(fn) || state.watchers.has(fn)) return undefined;
  if (isComposable(state, fn) || isComponentSetup(state, fn)) return fn;
  const call = state.parents.get(fn);
  if (isScopeHook(state, call, fn)) {
    if (vueApi(state, call.callee) === "defineNuxtPlugin") return fn;
    return activeVueScope(state, call, seen);
  }
  seen.add(fn);
  const calls = callSites(state, fn);
  if (!calls?.length) return undefined;
  const scopes = calls.map((site) => activeVueScope(state, site, new Set(seen)));
  return scopes.every((scope) => scope === scopes[0]) ? scopes[0] : undefined;
}

function runsSynchronously(
  state: ResourceState,
  node: AnyNode,
  resource?: ConditionEvidence,
): boolean {
  const scope = owner(state, node, false);
  return state.setupPrograms.has(scope) || !suspendsBefore(state, bodyOf(scope), node, resource);
}

function acquiresBeforeTeardown(
  state: ResourceState,
  node: AnyNode,
  seen = new Set<AnyNode>(),
): boolean {
  if (!runsSynchronously(state, node)) return false;
  const scope = owner(state, node, false);
  if (seen.has(scope)) return false;
  if (!isFunction(scope)) return true;
  const next = new Set(seen).add(scope);
  const registrations = state.watcherCalls.get(scope);
  if (registrations)
    return registrations.every((site) => acquiresBeforeTeardown(state, site, next));
  const hook = state.parents.get(scope);
  if (isScopeHook(state, hook, scope)) return acquiresBeforeTeardown(state, hook, next);
  return (callSites(state, scope) ?? []).every((call) => acquiresBeforeTeardown(state, call, next));
}

function canUseEventListener(state: ResourceState, resource: Resource): boolean {
  if (state.watchers.has(resource.owner) && owner(state, resource.node, false) === resource.owner)
    return watcherCleanup(state, resource);
  const scope = activeVueScope(state, resource.node);
  return (
    !!scope && lifecycleCleanup(state, scope, resource, entryInScope(state, resource.node, scope))
  );
}

function sharedListenerCleanup(state: ResourceState, resource: Resource): boolean {
  const mounted = owner(state, resource.node, false);
  if (!isScopeHook(state, state.parents.get(mounted), mounted) || resource.owner === mounted)
    return false;
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  const callee = unwrap(resource.node.callee);
  const implicitWindow = callee.type === "Identifier" && resource.event?.browser;
  if (
    (!implicitWindow && !stableAcrossInstances(state, callee.object)) ||
    !resource.node.arguments
      .slice(0, 2)
      .every((argument: AnyNode) => stableAcrossInstances(state, argument))
  )
    return false;
  for (
    let guard = state.parents.get(resource.node);
    guard && guard !== mounted;
    guard = state.parents.get(guard)
  ) {
    if (guard.type !== "IfStatement" || !within(resource.node, guard.consequent)) continue;
    const increment = counterGuard(state, guard, 1, "+=");
    if (!increment || state.moduleBindings.get(increment.binding.name) !== increment.binding)
      continue;
    const { binding, write } = increment;
    return executes(
      state,
      bodyOf(resource.owner),
      (node) => {
        if (
          !isCleanupRegistration(state, node) ||
          owner(state, node) !== resource.owner ||
          !runsSynchronously(state, node, resource)
        )
          return false;
        const cleanup = callback(state, node.arguments[0]);
        if (!cleanup || cleanup.body.type !== "BlockStatement") return false;
        return executes(
          state,
          cleanup.body,
          (statement) => {
            const decrement = counterGuard(state, statement, 0, "-=");
            if (decrement?.binding !== binding) return false;
            const writes = binding.references.filter((reference) => reference.isWrite());
            const balanced =
              writes.length === 3 &&
              writes.some(
                (reference) =>
                  reference.init &&
                  reference.writeExpr?.type === "Literal" &&
                  reference.writeExpr.value === 0,
              ) &&
              writes.every(
                (reference) =>
                  reference.init ||
                  reference.identifier === write ||
                  reference.identifier === decrement.write,
              );
            return (
              balanced &&
              executes(
                state,
                statement.consequent,
                (call) => disposes(state, call, resource),
                resource,
              )
            );
          },
          resource,
        );
      },
      resource,
      mayExit,
      resource.node,
    );
  }
  return false;
}

function stableAcrossInstances(state: ResourceState, expression: AnyNode): boolean {
  const node = unwrap(expression);
  if (node?.type === "Literal") return true;
  if (node?.type !== "Identifier") return false;
  const binding = state.bindings.get(node);
  return (
    !binding ||
    (state.moduleBindings.get(binding.name) === binding &&
      binding.references.every((reference) => !reference.isWrite() || reference.init))
  );
}

function counterGuard(state: ResourceState, guard: AnyNode, count: number, operator: "+=" | "-=") {
  const test = guard.type === "IfStatement" ? unwrap(guard.test) : undefined;
  if (test?.type !== "BinaryExpression" || test.operator !== "===") return undefined;
  if (
    test.left.type !== "Identifier" ||
    test.right.type !== "Literal" ||
    test.right.value !== count
  )
    return undefined;
  const binding = state.bindings.get(test.left);
  const block = state.parents.get(guard);
  if (!binding || block?.type !== "BlockStatement") return undefined;
  const previous = block.body[block.body.indexOf(guard) - 1];
  const change = previous?.type === "ExpressionStatement" ? previous.expression : undefined;
  if (
    change?.type === "AssignmentExpression" &&
    change.operator === operator &&
    state.bindings.get(change.left) === binding &&
    change.right.type === "Literal" &&
    change.right.value === 1
  )
    return { binding, write: change.left };
}

function suspendsBefore(
  state: ResourceState,
  node: AnyNode,
  registration: AnyNode,
  resource?: ConditionEvidence,
): boolean {
  if (!node || isFunction(node) || node.start >= registration.end) return false;
  const containsRegistration = (candidate: AnyNode) =>
    candidate && candidate.start <= registration.start && candidate.end >= registration.end;
  if (node.type === "AwaitExpression" && !containsRegistration(node)) return true;
  if (node.type === "ForOfStatement" && node.await && !containsRegistration(node.right))
    return true;
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    if (suspendsBefore(state, node.test, registration, resource)) return true;
    if (containsRegistration(node.test)) return false;
    for (const branch of [node.consequent, node.alternate]) {
      if (containsRegistration(branch))
        return suspendsBefore(state, branch, registration, resource);
    }
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return suspendsBefore(
        state,
        value ? node.consequent : node.alternate,
        registration,
        resource,
      );
    return (
      suspendsBefore(state, node.consequent, registration, resource) ||
      suspendsBefore(state, node.alternate, registration, resource)
    );
  }
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      if (suspendsBefore(state, statement, registration, resource)) return true;
      if (
        containsRegistration(statement) ||
        executes(
          state,
          statement,
          (candidate) =>
            candidate.type === "ReturnStatement" || candidate.type === "ThrowStatement",
          resource,
        )
      )
        break;
    }
    return false;
  }
  return children(node).some((child) => suspendsBefore(state, child, registration, resource));
}

function cleansWatcher(state: ResourceState, resource: Resource): boolean {
  if (!state.watchers.has(resource.owner) || owner(state, resource.node, false) !== resource.owner)
    return false;
  if (releasesBeforeReuse(state, resource) && releasedOnTeardown(state, resource)) return true;
  if (
    resource.event &&
    stableWatcherListener(state, resource) &&
    releasedOnTeardown(state, resource)
  )
    return true;
  return (
    watcherCleanup(state, resource) ||
    executes(
      state,
      resource.owner.body,
      (node) =>
        owner(state, node, false) === resource.owner &&
        node.start > resource.node.start &&
        disposes(state, node, resource),
      resource,
      mayExit,
      resource.node,
    )
  );
}

function stableWatcherListener(state: ResourceState, resource: Resource): boolean {
  if (resource.event?.capture === undefined) return false;
  const stable = (expression: AnyNode) => {
    const node = unwrap(expression);
    if (node?.type === "Literal") return true;
    if (node?.type !== "Identifier") return false;
    const binding = state.bindings.get(node);
    return (
      !!binding &&
      binding.identifiers.every((identifier) => !within(identifier, resource.owner)) &&
      binding.references.every((reference) => !reference.isWrite() || reference.init)
    );
  };
  return (
    resource.event.browser &&
    stable(resource.node.arguments[0]) &&
    stable(resource.node.arguments[1])
  );
}

function watcherCleanup(state: ResourceState, resource: Resource): boolean {
  const parameter = state.watchers.get(resource.owner);
  const registrar = parameter?.type === "Identifier" ? state.bindings.get(parameter) : undefined;
  return executes(
    state,
    resource.owner.body,
    (node) => {
      if (owner(state, node, false) !== resource.owner) return false;
      if (node.type !== "CallExpression") return false;
      const callee = unwrap(node.callee);
      const boundCleanup =
        registrar &&
        state.bindings.get(callee) === registrar &&
        !registrar.references.some(
          (reference) =>
            reference.isWrite() && (reference.identifier as AnyNode).start < node.start,
        );
      const watcherCleanup =
        vueApi(state, callee) === "onWatcherCleanup" &&
        !suspendsBefore(state, resource.owner.body, node, resource);
      if (!boundCleanup && !watcherCleanup) return false;
      const cleanup = callback(state, node.arguments[0]);
      return (
        !!cleanup &&
        executes(
          state,
          cleanup.body,
          (call) =>
            resource.event
              ? disposesThrough(state, call, resource)
              : disposes(state, call, resource),
          resource,
        )
      );
    },
    resource,
    mayExit,
    resource.node,
  );
}

function disposesThrough(
  state: ResourceState,
  node: AnyNode,
  resource: Resource,
  seen = new Set<AnyNode>(),
): boolean {
  if (node.type !== "CallExpression") return false;
  if (disposes(state, node, resource)) return true;
  const helper = callback(state, node.callee, true);
  if (!helper || helper.async || seen.has(helper)) return false;
  const next = new Set(seen).add(helper);
  return executes(
    state,
    helper.body,
    (call) => disposesThrough(state, call, resource, next),
    resource,
  );
}

// Helpers must release on every path through their own body: a `return` inside a helper
// returns to the caller, which still goes on to reuse the handle.
function releasesThrough(
  state: ResourceState,
  node: AnyNode,
  resource: Resource,
  deferred = false,
  seen = new Set<AnyNode>(),
): boolean {
  if (node.type !== "CallExpression") return false;
  if (releases(state, node, resource)) return !emptiedBefore(state, node, resource);
  const helper = callback(state, node.callee, deferred);
  if (!helper || helper.generator || seen.has(helper)) return false;
  const next = new Set(seen).add(helper);
  return executes(
    state,
    helper.body,
    (call) =>
      (deferred ||
        (owner(state, call, false) === helper &&
          (!helper.async || !suspendsBefore(state, helper.body, call, resource)))) &&
      releasesThrough(state, call, resource, deferred, next),
    resource,
  );
}

// `timer = undefined; clearInterval(timer)` releases nothing.
function emptiedBefore(state: ResourceState, release: AnyNode, resource: Resource): boolean {
  const scope = owner(state, release, false);
  const previous = state.nodes
    .filter(
      (node) =>
        node.type === "AssignmentExpression" &&
        node.end <= release.start &&
        node.start > scope.start &&
        owner(state, node, false) === scope &&
        identity(state, node.left) === resource.handle,
    )
    .at(-1);
  return !!previous && isNullish(state, previous.right);
}

// A watcher that reuses one outer handle owns the previous run's resource through that handle:
// releasing it before every reassignment plus on teardown is the cleanup onWatcherCleanup would do.
function releasesBeforeReuse(state: ResourceState, resource: Resource): boolean {
  if (!resource.handle || resource.kind === "listener") return false;
  // A path that returns early never reaches the acquisition, so only paths that always exit
  // stop the search.
  const walk = (body: AnyNode, predicate: (node: AnyNode) => boolean) =>
    executes(state, body, predicate, resource, alwaysExits);
  return (
    !overwrittenInRun(state, resource, walk) &&
    (walk(
      resource.owner.body,
      (node) => node.start < resource.node.start && releasesThrough(state, node, resource),
    ) ||
      acquiredOnlyWhenEmpty(state, resource) ||
      releasedOnEnteringPreviousValue(state, resource))
  );
}

// `if (!timer) timer = setInterval(...)`: the handle is empty at the acquisition, so nothing is
// lost, as long as every write that empties the handle releases it first.
function acquiredOnlyWhenEmpty(state: ResourceState, resource: Resource): boolean {
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  if (!guardedBy(state, resource, (test) => impliesEmpty(state, test, resource.handle!)))
    return false;
  return state.nodes.every((node) => {
    if (node.type === "UpdateExpression" && identity(state, node.argument) === resource.handle)
      return false;
    if (node.type !== "AssignmentExpression" || identity(state, node.left) !== resource.handle)
      return true;
    if (node.operator !== "=") return false;
    if (acquisitionKind(state, node.right) === resource.kind) return true;
    if (!empties(state, node.right)) return false;
    if (resource.kind === "timeout" && within(node, resource.node.arguments[0])) return true;
    return releasedOnPathTo(state, node, owner(state, node, false), resource, () => true);
  });
}

// `watch(status, (value, previous) => { if (value === "on") clear(); else if (previous === "on") acquire() })`:
// the run before an acquisition saw the value "on" and released the handle, and only this
// watcher writes it.
function releasedOnEnteringPreviousValue(state: ResourceState, resource: Resource): boolean {
  const calls = state.watcherCalls.get(resource.owner) ?? [];
  if (calls.length !== 1 || vueApi(state, calls[0].callee) !== "watch") return false;
  if (suspendsBefore(state, resource.owner.body, resource.node, resource)) return false;
  const [current, previous] = resource.owner.params;
  if (current?.type !== "Identifier" || previous?.type !== "Identifier") return false;
  let entered: unknown;
  const found = guardedBy(state, resource, (test) => {
    const value = comparedLiteral(state, test, previous);
    if (value === undefined) return false;
    entered = value.literal;
    return true;
  });
  if (!found) return false;
  const writtenOnlyHere = state.nodes.every(
    (node) =>
      !(
        (node.type === "AssignmentExpression" && identity(state, node.left) === resource.handle) ||
        (node.type === "UpdateExpression" && identity(state, node.argument) === resource.handle)
      ) || owner(state, node, false) === resource.owner,
  );
  if (!writtenOnlyHere) return false;
  return executes(
    state,
    resource.owner.body,
    (node) =>
      node.type === "IfStatement" &&
      comparedLiteral(state, node.test, current)?.literal === entered &&
      executes(state, node.consequent, (call) => releasesThrough(state, call, resource), resource),
    resource,
  );
}

function guardedBy(
  state: ResourceState,
  resource: Resource,
  matches: (test: AnyNode) => boolean,
): boolean {
  for (
    let child = resource.node, current = state.parents.get(child);
    current && current !== resource.owner;
    child = current, current = state.parents.get(current)
  ) {
    if (
      (current.type === "IfStatement" || current.type === "ConditionalExpression") &&
      current.consequent === child &&
      matches(current.test)
    )
      return true;
  }
  return false;
}

function impliesEmpty(state: ResourceState, test: AnyNode, handle: string): boolean {
  const node = unwrap(test);
  if (node?.type === "UnaryExpression" && node.operator === "!")
    return identity(state, node.argument) === handle;
  if (node?.type === "LogicalExpression" && node.operator === "&&")
    return impliesEmpty(state, node.left, handle) || impliesEmpty(state, node.right, handle);
  if (node?.type === "BinaryExpression" && (node.operator === "===" || node.operator === "==")) {
    const sides = [node.left, node.right];
    return (
      sides.some((side) => isNullish(state, side)) &&
      sides.some((side) => identity(state, side) === handle)
    );
  }
  return false;
}

function comparedLiteral(
  state: ResourceState,
  test: AnyNode,
  parameter: AnyNode,
): { literal: unknown } | undefined {
  const node = unwrap(test);
  if (node?.type !== "BinaryExpression" || (node.operator !== "===" && node.operator !== "=="))
    return undefined;
  const variable = state.bindings.get(parameter);
  for (const [side, other] of [
    [node.left, node.right],
    [node.right, node.left],
  ]) {
    const value = unwrap(other);
    if (
      unwrap(side)?.type === "Identifier" &&
      variable &&
      state.bindings.get(unwrap(side)) === variable &&
      value?.type === "Literal" &&
      value.value !== null
    )
      return { literal: value.value };
  }
  return undefined;
}

function acquisitionKind(state: ResourceState, expression: AnyNode): ResourceKind | undefined {
  const node = unwrap(expression);
  return state.resources.find((resource) => resource.node === node)?.kind;
}

function empties(state: ResourceState, expression: AnyNode): boolean {
  const value = unwrap(expression);
  return isNullish(state, value) || (value?.type === "Literal" && !value.value);
}

function within(node: AnyNode, container: AnyNode): boolean {
  return !!container && node.start >= container.start && node.end <= container.end;
}

// Whether every path from the start of `region` to `target` releases the resource first.
function releasedOnPathTo(
  state: ResourceState,
  target: AnyNode,
  region: AnyNode,
  resource: Resource,
  after: (node: AnyNode) => boolean,
): boolean {
  for (
    let child = target, current = state.parents.get(target);
    current;
    child = current, current = state.parents.get(current)
  ) {
    if (current.type === "BlockStatement" || current.type === "Program") {
      for (const statement of current.body) {
        if (statement === child) break;
        if (
          executes(
            state,
            statement,
            (node) => after(node) && releasesThrough(state, node, resource),
            resource,
            alwaysExits,
          )
        )
          return true;
      }
    }
    if (current === region || isFunction(current)) break;
  }
  return false;
}

// Writing the handle again later in the same run, without releasing it first, loses this
// acquisition: neither the next run nor teardown can release it any more.
function overwrittenInRun(
  state: ResourceState,
  resource: Resource,
  walk: (body: AnyNode, predicate: (node: AnyNode) => boolean) => boolean,
): boolean {
  const overwrite = state.nodes.find(
    (node) =>
      node.type === "AssignmentExpression" &&
      node.start > resource.node.end &&
      owner(state, node, false) === resource.owner &&
      identity(state, node.left) === resource.handle &&
      !exclusiveBranches(state, node, resource.node),
  );
  if (!overwrite) return false;
  let region = state.parents.get(resource.node);
  while (region && !(region.start <= overwrite.start && region.end >= overwrite.end))
    region = state.parents.get(region);
  const releasedAfterAcquisition = (node: AnyNode) =>
    node.start > resource.node.end && node.end < overwrite.start;
  return (
    !walk(
      region,
      (node) => releasedAfterAcquisition(node) && releasesThrough(state, node, resource),
    ) && !releasedOnPathTo(state, overwrite, region, resource, releasedAfterAcquisition)
  );
}

function isNullish(state: ResourceState, node: AnyNode): boolean {
  const value = unwrap(node);
  return (
    (value?.type === "Literal" && value.value === null) ||
    (value?.type === "Identifier" && value.name === "undefined" && !state.bindings.get(value)) ||
    (value?.type === "UnaryExpression" && value.operator === "void")
  );
}

function exclusiveBranches(state: ResourceState, first: AnyNode, second: AnyNode): boolean {
  const pathFromFirst = new Map<AnyNode, AnyNode>();
  for (
    let child = first, current = state.parents.get(first);
    current;
    current = state.parents.get(current)
  ) {
    pathFromFirst.set(current, child);
    child = current;
  }
  let child = second;
  let common = state.parents.get(second);
  while (common && !pathFromFirst.has(common)) {
    child = common;
    common = state.parents.get(common);
  }
  if (common?.type !== "IfStatement" && common?.type !== "ConditionalExpression") return false;
  const branch = pathFromFirst.get(common);
  return branch !== common.test && child !== common.test && branch !== child;
}

function alwaysExits(state: ResourceState, node: AnyNode, resource?: ConditionEvidence): boolean {
  if (!node || isFunction(node)) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "IfStatement") {
    const value = conditionValue(state, node.test, resource);
    if (value !== undefined)
      return alwaysExits(state, value ? node.consequent : node.alternate, resource);
    return (
      alwaysExits(state, node.consequent, resource) && alwaysExits(state, node.alternate, resource)
    );
  }
  if (node.type === "BlockStatement")
    return node.body.length > 0 && alwaysExits(state, node.body[node.body.length - 1], resource);
  return false;
}

function releasedOnTeardown(state: ResourceState, resource: Resource): boolean {
  if (!acquiresBeforeTeardown(state, resource.node)) return false;
  if (
    state.ctx.project.framework === "nuxt" &&
    state.ctx.project.nuxt?.ssr !== false &&
    !acquiresOnlyOnClient(state, resource.node)
  )
    return false;
  const registrationEvidence = { node: resource.node };
  const walk = (body: AnyNode, predicate: (node: AnyNode) => boolean) =>
    executes(state, body, predicate, resource);
  return state.nodes.some((node) => {
    if (
      !isCleanupRegistration(state, node) ||
      insideWatcher(state, node) ||
      !runsSynchronously(state, node, registrationEvidence)
    )
      return false;
    const registeredIn = owner(state, node);
    const calls = state.watcherCalls.get(resource.owner) ?? [];
    if (!calls.every((call) => owner(state, call) === registeredIn)) return false;
    if (!state.watchers.has(resource.owner)) {
      // A helper's teardown counts only when it registers in the live setup or composable that
      // declares the helper, not in an uncalled function, a watcher, or another composable.
      const scope = activeVueScope(state, node);
      if (!scope || resource.owner.start < scope.start || resource.owner.end > scope.end)
        return false;
    }
    if (
      !executes(state, bodyOf(registeredIn), (n) => n === node, registrationEvidence) &&
      !registeredWithWatcher(state, node, calls, registrationEvidence)
    )
      return false;
    const teardown = callback(state, node.arguments[0]);
    if (!teardown) return false;
    return walk(withoutRunOnceGuard(state, teardown, resource), (call) =>
      resource.event
        ? disposesThrough(state, call, resource)
        : releasesThrough(state, call, resource, true),
    );
  });
}

// `if (live) { watch(...); onBeforeUnmount(...) }`: the teardown registers whenever the watcher does.
function registeredWithWatcher(
  state: ResourceState,
  registration: AnyNode,
  calls: AnyNode[],
  evidence: ConditionEvidence,
): boolean {
  return (
    calls.length > 0 &&
    calls.every((call) => {
      for (
        let current = state.parents.get(call);
        current && !isFunction(current);
        current = state.parents.get(current)
      ) {
        if (
          (current.type === "BlockStatement" || current.type === "Program") &&
          executes(state, current, (node) => node === registration, evidence, mayExit, call)
        )
          return true;
      }
      return false;
    })
  );
}

// Watcher callbacks run outside setup, where lifecycle hooks do not register.
function insideWatcher(state: ResourceState, node: AnyNode): boolean {
  for (let current = state.parents.get(node); current; current = state.parents.get(current))
    if (state.watchers.has(current)) return true;
  return false;
}

function isCleanupRegistration(state: ResourceState, node: AnyNode): boolean {
  return (
    node?.type === "CallExpression" &&
    (LIFECYCLE_CLEANUP.has(vueApi(state, node.callee) ?? "") ||
      VUEUSE_CLEANUP.has(importedApi(state, node.callee, VUEUSE_SOURCES) ?? ""))
  );
}

// `if (stopped) return; stopped = true; ...` only exits early when this teardown already ran
// past the guard, so the rest of the body is what every first run executes.
function withoutRunOnceGuard(state: ResourceState, teardown: AnyNode, resource: Resource): AnyNode {
  const body = teardown.body;
  const [guard, ...rest] = body?.type === "BlockStatement" ? body.body : [];
  const exit =
    guard?.consequent?.type === "BlockStatement" ? guard.consequent.body : [guard?.consequent];
  if (
    guard?.type !== "IfStatement" ||
    guard.alternate ||
    guard.test?.type !== "Identifier" ||
    exit.length !== 1 ||
    exit[0]?.type !== "ReturnStatement"
  )
    return body;
  const flag = state.bindings.get(guard.test);
  if (!flag || !(onlyRunsOnTeardown(state, teardown) || acquisitionStopsOn(state, flag, resource)))
    return body;
  const onlySetHere = flag?.references.every((reference) => {
    if (!reference.isWrite()) return true;
    const value = unwrap(reference.writeExpr);
    if (reference.init) return value?.type === "Literal" && !value.value;
    const at = (reference.identifier as AnyNode).start;
    return (
      value?.type === "Literal" && value.value === true && at > teardown.start && at < teardown.end
    );
  });
  return onlySetHere ? { ...body, body: rest } : body;
}

// `if (stopped || active) return; timer = setTimeout(...)`: once the flag is set, nothing
// acquires the handle again, so an earlier run of the teardown leaves nothing to release.
function acquisitionStopsOn(state: ResourceState, flag: Variable, resource: Resource): boolean {
  const mentions = (test: AnyNode): boolean =>
    (test?.type === "Identifier" && state.bindings.get(test) === flag) ||
    (test?.type === "LogicalExpression" &&
      test.operator === "||" &&
      (mentions(test.left) || mentions(test.right)));
  const statements = resource.owner.body?.type === "BlockStatement" ? resource.owner.body.body : [];
  return statements.some(
    (statement: AnyNode) =>
      statement.end <= resource.node.start &&
      statement.type === "IfStatement" &&
      mentions(statement.test) &&
      alwaysExits(state, statement.consequent),
  );
}

// A teardown that also runs earlier, e.g. a `stop()` called before teardown, may find its
// run-once flag already set.
function onlyRunsOnTeardown(state: ResourceState, teardown: AnyNode): boolean {
  const declarator = state.parents.get(teardown);
  const id = teardown.id ?? (declarator?.type === "VariableDeclarator" ? declarator.id : undefined);
  if (!id) return isCleanupRegistration(state, declarator);
  const variable = state.bindings.get(id);
  return (
    !!variable &&
    variable.references.every((reference) => {
      if (reference.init) return true;
      const call = state.parents.get(reference.identifier);
      return isCleanupRegistration(state, call) && call.arguments[0] === reference.identifier;
    })
  );
}

function unwrap(node: AnyNode): AnyNode {
  while (
    node &&
    ["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion", "ChainExpression"].includes(
      node.type,
    )
  )
    node = node.expression;
  return node;
}

function isFunction(node: AnyNode): boolean {
  return (
    !!node &&
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
  );
}

function children(node: AnyNode): AnyNode[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (["parent", "__doctorParent", "comments", "tokens"].includes(key)) return [];
    return (Array.isArray(value) ? value : [value]).filter(
      (child: any) => child && typeof child === "object" && typeof child.type === "string",
    );
  });
}

function memberName(node: AnyNode): string | undefined {
  if (!node.computed && node.property?.type === "Identifier") return node.property.name;
  if (node.property?.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
}

function isImportMeta(node: AnyNode): boolean {
  return (
    node?.type === "MetaProperty" && node.meta?.name === "import" && node.property?.name === "meta"
  );
}

function propertyName(node: AnyNode): string | undefined {
  if (node.type !== "Property") return undefined;
  if (!node.computed && node.key?.type === "Identifier") return node.key.name;
  if (node.key?.type === "Literal" && typeof node.key.value === "string") return node.key.value;
}

function captureValue(node: AnyNode): boolean | undefined {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "boolean") return node.value;
  if (node.type !== "ObjectExpression") return undefined;
  if (node.properties.some((property: AnyNode) => property.type === "SpreadElement"))
    return undefined;
  if (
    node.properties.some(
      (property: AnyNode) => property.computed && property.key?.type !== "Literal",
    )
  )
    return undefined;
  const capture = node.properties.findLast(
    (property: AnyNode) =>
      (property.key?.type === "Literal" ? property.key.value : property.key?.name) === "capture",
  );
  if (!capture) return false;
  return capture.value?.type === "Literal" && typeof capture.value.value === "boolean"
    ? capture.value.value
    : undefined;
}
