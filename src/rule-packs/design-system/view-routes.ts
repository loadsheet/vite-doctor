import { join, relative } from "pathe";
import type { RuleContext } from "../../core/index.js";
import type { Node } from "../../core/ast.js";
import type { NuxtAppSource } from "../nuxt/rules/nuxt/file-classification.js";
import { unwrap } from "../nuxt/rules/nuxt/nuxt-config-ast.js";
import {
  displayPath,
  mainApp,
  nuxtLayerSources,
  type PageRoute,
  pageMetaValue,
  pageRoutes,
  readSfc,
  registeredLayouts,
  unreadLayers,
} from "../nuxt/rules/nuxt/page-structure.js";
import { NUXT_CONFIGS, type RuntimeLayouts, runtimeLayouts } from "./runtime-layouts.js";
import { type View, type ViewGraph, viewRoots } from "./views.js";

/** Why some routes have no View, or a partial one, once per cause. */
export interface ViewGap {
  message: string;
  /** The files that cause it, relative to the project root. */
  files: string[];
}

const PREPARE =
  "Run nuxt prepare with vite-doctor/nuxt to write .nuxt/doctor.manifest.json, then rerun Doctor.";
const LITERAL_LAYOUT =
  "Move layout selection to a literal definePageMeta({ layout }) on each affected page.";
const REMOVE_APP_LAYOUT = `Remove appLayout from the route rules (or remove the call if it only sets the layout). ${LITERAL_LAYOUT}`;

type GapMessage = (files: string, count: number) => string;

/** What one `projectViews` call collects: its Views, and its gaps keyed by cause. */
interface ViewsState {
  ctx: RuleContext;
  resolved: ViewGraph;
  views: View[];
  causes: Map<string, { files: Set<string>; message: GapMessage }>;
}

/** One Nuxt app whose routes Doctor can list, and what every route of it shares. */
interface AppViews {
  layers: NuxtAppSource[];
  appRoot: string;
  /** ` at <path>` for an app outside the project root, else empty. */
  at: string;
  everyRoute: string;
  config: string;
  app: string | undefined;
  runtime: RuntimeLayouts;
  layouts: ReturnType<typeof registeredLayouts>;
  byFile: Map<string, PageRoute | null>;
  /** appLayout patterns that matched a route so far, named in that cause's message. */
  patterns: Set<string>;
}

/**
 * Every View of the Doctor Run's Nuxt apps that Doctor can establish. A route whose view depends
 * on something Doctor cannot read statically, such as a computed layout, has no View, and `gaps`
 * names why. Projects without Nuxt have no Views: Doctor cannot tell which components render
 * together without routes.
 */
export async function projectViews(
  ctx: RuleContext,
  resolved: ViewGraph,
): Promise<{ views: View[]; gaps: ViewGap[] }> {
  const state: ViewsState = { ctx, resolved, views: [], causes: new Map() };
  if (!ctx.project.nuxt) return { views: state.views, gaps: [] };
  const hasLayers = ctx.project.nuxt.layers.length > 0;
  const sources = await ctx.inventory.sourcePaths();
  for (const [index, layers] of nuxtLayerSources(ctx).entries())
    await appViews(state, layers, index === 0 && hasLayers, sources);
  const gaps = [...state.causes.values()].map(({ files, message }) => {
    const sorted = [...files].sort();
    return { message: message(sorted.join(", "), sorted.length), files: sorted };
  });
  return { views: state.views, gaps };
}

function gap(state: ViewsState, cause: string, files: string[], message: GapMessage) {
  const entry = state.causes.get(cause) ?? { files: new Set<string>(), message };
  entry.message = message;
  for (const file of files) entry.files.add(displayPath(state.ctx, file));
  state.causes.set(cause, entry);
}

/** The Views of one Nuxt app, or the gap that leaves the whole app without them. */
async function appViews(
  state: ViewsState,
  layers: NuxtAppSource[],
  main: boolean,
  sources: readonly string[],
): Promise<void> {
  const { ctx, resolved } = state;
  const appRoot = layers[0].root;
  const at = appRoot === ctx.project.root ? "" : ` at ${displayPath(ctx, appRoot)}`;
  const everyRoute = `DS0008 did not count component limits on any route of the Nuxt app${at}`;
  const config = configPath(ctx, appRoot);
  const routes = pageRoutes(ctx, layers, sources);
  if (!routes) {
    const reason =
      unreadLayers(ctx, layers)?.replace(/\.$/, "") ??
      (layers.length === 1
        ? `${displayPath(ctx, config)} or .nuxtignore may change which routes Nuxt registers`
        : `no current Doctor manifest lists the pages of its ${layers.length} layers`);
    gap(
      state,
      `routes${appRoot}`,
      [config],
      () =>
        `Doctor cannot list the routes of the Nuxt app${at}: ${reason}. ${everyRoute}. ${PREPARE}`,
    );
    return;
  }
  if (!routes.length) return;
  const app = mainApp(ctx, layers);
  if (app === null) {
    gap(
      state,
      `app${appRoot}`,
      [config],
      () =>
        `Doctor cannot tell which app component the Nuxt app${at} renders: an app:resolve or app:templates hook, several app files, or a layer it cannot read picks it. ${everyRoute}. ${PREPARE}`,
    );
    return;
  }
  if (app && !resolved.graph.components.has(app)) {
    gap(state, "unread", [app], unreadMessage);
    return;
  }
  const runtime = await runtimeLayouts(ctx, layers, main, sources, routes);
  if ("everywhere" in runtime) {
    const { everywhere, file } = runtime;
    gap(state, `${everywhere}${appRoot}`, [file], (files) =>
      everywhere === "api"
        ? `${files} references setPageLayout(), which can switch any route's layout at runtime, so ${everyRoute}. Remove the setPageLayout reference. ${LITERAL_LAYOUT}`
        : everywhere === "rules"
          ? `${files} calls defineRouteRules() outside a page, where it may set appLayout for any route, so ${everyRoute}. ${REMOVE_APP_LAYOUT}`
          : `${files} sets appLayout in routeRules, and without a current Doctor manifest Doctor cannot tell which routes it matches, so ${everyRoute}. ${PREPARE}`,
    );
    return;
  }
  const byFile = new Map<string, PageRoute | null>();
  for (const route of routes) byFile.set(route.file, byFile.has(route.file) ? null : route);
  const defaultParents = new Set(
    routes.filter((route) => route.path === "").map((route) => route.parent),
  );
  const shared: AppViews = {
    layers,
    appRoot,
    at,
    everyRoute,
    config,
    app,
    runtime,
    layouts: registeredLayouts(ctx, layers, sources),
    byFile,
    patterns: new Set(),
  };
  for (const route of routes)
    if (!defaultParents.has(route.file)) await routeView(state, shared, route);
}

/** The View of one route, or the gap that leaves it without one. */
async function routeView(state: ViewsState, shared: AppViews, route: PageRoute): Promise<void> {
  const { ctx, resolved } = state;
  const { graph } = resolved;
  const { appRoot, at, everyRoute, app, runtime, layouts, patterns } = shared;
  const chain = routeChain(route, shared.byFile);
  if (!chain) {
    gap(
      state,
      "parent",
      [route.file],
      (files) =>
        `Doctor cannot tell which parent route renders ${files}, so DS0008 did not count component limits on their routes. ${PREPARE}`,
    );
    return;
  }
  const unread = chain.filter(({ file }) => !graph.components.has(file));
  if (unread.length) {
    gap(
      state,
      "unread",
      unread.map(({ file }) => file),
      unreadMessage,
    );
    return;
  }
  const rules = chain.filter(({ file }) => runtime.pages.has(file));
  if (rules.length) {
    gap(
      state,
      "page-rules",
      rules.map(({ file }) => file),
      (files) =>
        `${files} call defineRouteRules(), which may set appLayout, so DS0008 did not count component limits on their routes. ${REMOVE_APP_LAYOUT}`,
    );
    return;
  }
  const { layout, path, computed } = await chainMeta(ctx, shared.layers, chain);
  if (layout === "unknown") {
    gap(
      state,
      "layout",
      computed,
      (files) =>
        `${files} set a layout Doctor cannot read statically in definePageMeta({ layout }), so DS0008 did not count component limits on their routes. Pass a string literal or false instead.`,
    );
    return;
  }
  const label = route.fullPath ?? path ?? relative(ctx.project.root, route.file);
  const matched = runtime.patterns.filter((pattern) => mayMatch(pattern, label));
  if (matched.length) {
    for (const pattern of matched) patterns.add(pattern);
    gap(state, `patterns${appRoot}`, [route.file], (files, count) => {
      return `appLayout route rules ${[...patterns].join(", ")} may pick the layout of ${count} route${count === 1 ? "" : "s"}, which DS0008 does not follow, so it did not count component limits on ${files}. Remove appLayout from the matching route rules. ${LITERAL_LAYOUT} ${PREPARE}`;
    });
    return;
  }
  const name = layout?.name ?? "default";
  const layoutFile =
    name === false ? undefined : layouts?.find((entry) => entry.name === name)?.file;
  if (layoutFile === undefined && name !== false && !layouts) {
    gap(
      state,
      `layouts${appRoot}`,
      [shared.config],
      () =>
        `Doctor cannot list the layouts of the Nuxt app${at}, so ${everyRoute} that uses one. ${PREPARE}`,
    );
    return;
  }
  if (layoutFile && !graph.components.has(layoutFile)) {
    gap(state, "unread", [layoutFile], unreadMessage);
    return;
  }
  const placed = viewRoots(resolved, app, layoutFile, chain);
  if ("chosenBy" in placed) {
    gap(
      state,
      "layout-name",
      [placed.chosenBy],
      (files) =>
        `${files} passes name or fallback to <NuxtLayout>, which can override every page's layout, so ${everyRoute}. Pick layouts with definePageMeta({ layout }) and render <NuxtLayout> without name or fallback.`,
    );
    return;
  }
  if (placed.unplacedFrom)
    gap(
      state,
      "outlet",
      placed.unplacedFrom,
      (files) =>
        `Doctor cannot verify that ${files} renders the route's page: the <NuxtPage> or <RouterView> is missing, conditional, named, given a route or slot content, or sits in a slot Doctor cannot follow. DS0008 counted those routes without their pages. Render an unconditional <NuxtPage /> and, if it passes through a layout, give the layout an unconditional default <slot />.`,
    );
  state.views.push({ route: label, page: route.file, layout: layoutFile, roots: placed.roots });
}

/**
 * The layout the route's pages pick with `definePageMeta`, the last one winning, and its path
 * built from each page's segment or `path` override. `computed` lists pages whose layout Doctor
 * cannot read.
 */
async function chainMeta(ctx: RuleContext, layers: NuxtAppSource[], chain: PageRoute[]) {
  let layout: LayoutChoice | "unknown" | undefined;
  let path: string | undefined = "";
  const computed: string[] = [];
  for (const { file, parent, path: preparedPath } of chain) {
    const sfc = await readSfc(ctx, file);
    if (!sfc) {
      layout = "unknown";
      path = undefined;
      computed.push(file);
    } else {
      const own = pageMetaValue(sfc.script, "layout", staticLayout);
      if (own === "unknown") computed.push(file);
      layout = own ?? layout;
      const override = pageMetaValue(sfc.script, "path", staticPath);
      const local =
        override === "unknown"
          ? undefined
          : (override?.path ?? preparedPath ?? routeSegment(layers, file, parent));
      path = local?.startsWith("/")
        ? local
        : local !== undefined && path !== undefined
          ? `${path.replace(/\/$/, "")}/${local}`.replace(/(.)\/$/, "$1")
          : undefined;
    }
  }
  return { layout, path, computed };
}

function unreadMessage(files: string): string {
  return `Doctor has no component facts for ${files}, so DS0008 did not count component limits on the routes that render them. Make each one a .vue SFC Doctor can parse.`;
}

function configPath(ctx: RuleContext, root: string): string {
  return (
    NUXT_CONFIGS.map((name) => join(root, name)).find((file) => ctx.fs.exists(file)) ??
    join(root, "nuxt.config.ts")
  );
}

/** Whether a route rule pattern may match some URL of a view's route, such as `/users/:id()`. */
function mayMatch(pattern: string, route: string): boolean {
  const want = pattern.split("/").filter(Boolean);
  const have = route.split("/").filter(Boolean);
  if (!route.startsWith("/") || have.some((segment) => /[:*([]/.test(segment))) return true;
  for (const [index, segment] of want.entries()) {
    if (segment.startsWith("**")) return true;
    if (index >= have.length) return false;
    if (segment !== "*" && !segment.startsWith(":") && segment !== have[index]) return false;
  }
  return want.length === have.length;
}

/** A layout a page names: a layout name, or `false` for none. */
interface LayoutChoice {
  name: string | false;
}

function staticLayout(value: unknown): LayoutChoice | "unknown" | undefined {
  const node: Node | null | undefined = unwrap(value);
  if (node?.type !== "Literal") return "unknown";
  if (node.value === null) return undefined;
  return typeof node.value === "string" || node.value === false ? { name: node.value } : "unknown";
}

function staticPath(value: unknown): { path: string } | "unknown" {
  const node: Node | null | undefined = unwrap(value);
  return node?.type === "Literal" && typeof node.value === "string"
    ? { path: node.value }
    : "unknown";
}

function routeChain(route: PageRoute, byFile: Map<string, PageRoute | null>) {
  const chain = [route];
  const seen = new Set([route.file]);
  while (route.parent) {
    const parent = byFile.get(route.parent);
    if (!parent || seen.has(parent.file)) return undefined;
    seen.add(parent.file);
    chain.unshift(parent);
    route = parent;
  }
  return chain;
}

function routeSegment(layers: NuxtAppSource[], page: string, parent: string | null | undefined) {
  for (const layer of layers) {
    const dir = parent?.replace(/\.[^./]+$/, "") ?? join(layer.srcDir, "pages");
    if (!page.startsWith(`${dir}/`)) continue;
    const segments = relative(dir, page)
      .replace(/\.[^./]+$/, "")
      .split("/");
    if (segments.at(-1) === "index") segments.pop();
    if (segments.some((segment) => segment === "index" || /[[\]]/.test(segment))) return undefined;
    return segments.join("/");
  }
  return undefined;
}
