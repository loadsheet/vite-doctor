import type { SFCDescriptor } from "@vue/compiler-sfc";
import {
  isNode,
  type Node,
  scopeNode,
  scopeProgram,
  memberName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import type { RuleContext } from "../../../../../core/index.js";
import {
  analyzeScript,
  perFile,
  scriptMayName,
  scriptScope,
} from "../../../../../core/internal/script-scope.js";
import { stateEmptyOnServer } from "../../../../nuxt/rules/nuxt/browser-global-callers.js";
import { namePattern } from "../shared.js";
import { cleans, transfers } from "./cleanup.js";
import { isNuxtClientComponent } from "./nuxt-client.js";
import {
  assignedHandle,
  browserApi,
  callback,
  captureValue,
  children,
  identity,
  index,
  listenerTarget,
  owner,
  type Resource,
  type ResourceKind,
  type ResourceState,
  RESOURCE_WRAPPERS,
  vueApi,
  WATCHERS,
} from "./state.js";
import { canUseEventListener, hasVueOwner } from "./vue-owner.js";
import { cleansWatcher } from "./watchers.js";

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
    () =>
      scriptMayName(ctx, RESOURCE_NAMES) &&
      isNode(ctx.file.scriptAst) &&
      mayAcquireResource(ctx.file.scriptAst),
  );
}

function resourceEvidence(ctx: RuleContext, clientComponent = false) {
  return perFile(
    ctx,
    clientComponent ? "clientComponentResourceEvidence" : "resourceEvidence",
    () => createResourceEvidence(ctx, clientComponent),
  );
}

function mayAcquireResource(node: Node): boolean {
  if (node.type === "CallExpression" || node.type === "NewExpression") {
    const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
    const name =
      callee.type === "Identifier"
        ? callee.name
        : callee.type === "MemberExpression"
          ? memberName(callee)
          : undefined;
    if (
      node.type === "CallExpression" &&
      ["setInterval", "setTimeout", "addEventListener"].includes(name ?? "")
    )
      return true;
    if (
      node.type === "NewExpression" &&
      ["ResizeObserver", "IntersectionObserver", "WebSocket"].includes(name ?? "")
    )
      return true;
  }
  return children(node).some(mayAcquireResource);
}

function createResourceEvidence(ctx: RuleContext, clientComponent: boolean) {
  // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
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
      const ast = scopeProgram(analysis);
      const { scopeManager } = analysis;
      index(state, ast, undefined, block.offset);
      if (block.setup) state.setupPrograms.add(ast);
      for (const scope of scopeManager.scopes) {
        for (const variable of scope.variables) {
          state.variableIds.set(variable, state.variableIds.size);
          for (const identifier of variable.identifiers)
            state.bindings.set(scopeNode(identifier), variable);
          if (!block.setup && scope.type === "module" && variable.isValueVariable)
            state.moduleBindings.set(variable.name, variable);
        }
        for (const reference of scope.references) {
          state.bindings.set(
            scopeNode(reference.identifier),
            reference.resolved ??
              (block.setup ? state.moduleBindings.get(reference.identifier.name) : null) ??
              null,
          );
        }
      }
    } catch {
      // A block that cannot be indexed adds no evidence.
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
    const callee = unwrapExpression(node.callee, RESOURCE_WRAPPERS);
    if (
      node.type === "CallExpression" &&
      (api === "addEventListener" ||
        (callee.type === "MemberExpression" && memberName(callee) === "addEventListener"))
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
              type: identity(state, node.arguments.at(0)),
              listener: identity(state, node.arguments.at(1)),
              capture: captureValue(node.arguments.at(2)),
            }
          : undefined,
    });
  }

  for (const node of state.nodes) {
    if (node.type !== "CallExpression") continue;
    const api = vueApi(state, node.callee);
    if (!WATCHERS.has(api ?? "")) continue;
    const effect = callback(state, node.arguments.at(api === "watch" ? 1 : 0));
    if (!effect) continue;
    const parameter = effect.params.at(api === "watch" ? 2 : 0);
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
