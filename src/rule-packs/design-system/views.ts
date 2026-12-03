import { basename } from "pathe";
import type {
  ComponentNode,
  ComponentSlotOutletFact,
  ComponentUsageEdge,
  ComponentUsageFact,
  ComponentUsageGraph,
  RuleContext,
  SourceRange,
} from "../../core/index.js";
import { bindingMaySet, camelize } from "../../core/internal/component-facts.js";
import { type PageRoute, pascalTag } from "../nuxt/rules/nuxt/page-structure.js";
import { type ComponentNames, componentNames, pascalCase } from "./contracts.js";

/**
 * A View: everything one route renders at once in a Nuxt app. The main app, the route's layout,
 * its parent pages, and the page itself, each expanded through the components they render.
 */
export interface View {
  /** The route, such as `/settings/profile`, or the page file when Doctor cannot name it. */
  route: string;
  /** The page file the route renders. */
  page: string;
  layout?: string;
  /** The files that make up the view, in document order: app, layout, parent pages, page. */
  roots: ViewRoot[];
}

export interface ViewRoot extends RenderPath {
  file: string;
  kind: "app" | "layout" | "page";
}

interface RenderStep {
  file: string;
  range: SourceRange;
  tag: string;
}

interface RenderPath {
  via: RenderStep[];
  certainty: Certainty;
}

/** A component usage that renders every time its view does. */
export interface RenderedUsage extends RenderPath {
  file: string;
  /** Index into the file's `usages`. */
  index: number;
  usage: ComponentUsageFact;
  edge: ComponentUsageEdge;
  /** The SFC the usage renders, when Doctor resolved it or Nuxt names it. */
  target?: string | null;
}

export type Certainty = "proven" | "heuristic";

const PAGE_OUTLETS = new Set(["NuxtPage", "RouterView"]);
// Built-ins that render their content somewhere else, or something other than what is written.
const DETACHED = new Set(["teleport", "component"]);
// Components that keep their content closed until the user opens them.
const OVERLAY = /Dialog|Modal|Drawer|Sheet|Slideover|Popover|Tooltip|Menu/;

const DIRECT: RenderPath = { via: [], certainty: "proven" };

/**
 * The component usage graph with each usage's SFC: the graph's edge target, else the SFC Nuxt
 * registers under the tag. `null` when the tag may name a project SFC Doctor cannot pin down.
 */
export interface ViewGraph {
  graph: ComponentUsageGraph;
  target(edge: ComponentUsageEdge): string | null | undefined;
  outlet(edge: ComponentUsageEdge): string | undefined;
  /** Rendered usages per root file, shared by the Views that render it. */
  rendered: Map<string, RenderedUsage[]>;
}

export function viewGraph(ctx: RuleContext, graph: ComponentUsageGraph): ViewGraph {
  const names = componentNames(ctx.project, graph);
  // Without Nuxt's registry, any SFC under components/ may be auto-imported under a prefixed name.
  const guessable = new Set<string>();
  if (!names.registered.size)
    for (const node of graph.components.values())
      if (node.sourceKind !== "module" && /(?:^|\/)components\//.test(node.relativePath))
        guessable.add(pascalCase(basename(node.file).replace(/\.vue$/, "")));
  return {
    graph,
    rendered: new Map(),
    target(edge) {
      if (edge.resolvedBy === "import") return edge.target;
      const node = graph.components.get(edge.from);
      if (node && (tagBinding(node, edge.usage) || edge.usage.tag.includes("."))) return null;
      if (edge.target) return edge.target;
      const tag = pascalTag(edge.usage.tag);
      const named = registered(names, tag);
      if (named) {
        if (graph.components.has(named)) return named;
        return /(?:^|\/)node_modules\//.test(named) ? undefined : null;
      }
      for (let index = 0; index < tag.length; index++)
        if ((!index || /[A-Z]/.test(tag[index])) && guessable.has(tag.slice(index))) return null;
      return undefined;
    },
    outlet(edge) {
      const node = graph.components.get(edge.from);
      const binding = node && tagBinding(node, edge.usage);
      if (binding) {
        if (typeof binding === "string") return undefined;
        if (binding.source === "vue-router" && binding.imported === "RouterView")
          return "RouterView";
        if (
          binding.source === "#components" &&
          ["NuxtPage", "NuxtLayout"].includes(binding.imported) &&
          !edge.target
        )
          return binding.imported;
        return undefined;
      }
      const tag = pascalTag(edge.usage.tag);
      return (tag === "NuxtLayout" || PAGE_OUTLETS.has(tag)) && this.target(edge) === undefined
        ? tag
        : undefined;
    },
  };
}

function tagBinding(node: ComponentNode, usage: ComponentUsageFact) {
  const tag = usage.tag.split(".")[0];
  const camel = camelize(tag);
  for (const name of new Set([tag, camel, pascalCase(tag)])) {
    if (usage.scope.includes(name) || node.facts.setupBindings.includes(name)) return name;
    const imported = node.facts.imports.find(({ local }) => local === name);
    if (imported) return imported;
  }
  return node.facts.registeredComponentNames.find((name) => pascalCase(name) === pascalCase(tag));
}

function registered(names: ComponentNames, tag: string): string | undefined {
  return names.registered.get(tag) ?? names.nuxtDefault.get(tag);
}

/**
 * The files a route renders and how certain Doctor is that each renders, or `chosenBy`, the app
 * file, when the app picks its layout in a way Doctor cannot read. `unplacedFrom` names the files
 * to check when Doctor cannot follow a router outlet and the View stops before the route's page.
 */
export function viewRoots(
  graph: ViewGraph,
  app: string | undefined,
  layout: string | undefined,
  chain: PageRoute[],
): { roots: ViewRoot[]; unplacedFrom?: string[] } | { chosenBy: string } {
  const roots: ViewRoot[] = [];
  let from = app ? [app] : layout ? [layout] : [];
  let pages = layout ? slotPlacement(graph, layout, "default", layout, new Set()) : [DIRECT];
  if (app) {
    roots.push({ file: app, kind: "app", ...DIRECT });
    const rendered = renderedUsages(graph, app, layout);
    const layouts = rendered.filter(({ edge }) => graph.outlet(edge) === "NuxtLayout");
    if (layouts.some(({ usage }) => choosesLayout(usage))) return { chosenBy: app };
    if (layout) {
      if (layouts.length && !pages.length) from.push(layout);
      for (const mount of layouts)
        roots.push({ file: layout, kind: "layout", ...throughUsage(mount) });
    }
    pages = pageOutlets(graph, rendered);
  } else if (layout) {
    roots.push({ file: layout, kind: "layout", ...DIRECT });
  }
  for (const [index, route] of chain.entries()) {
    if (!pages.length) return { roots, unplacedFrom: from };
    for (const path of pages) roots.push({ file: route.file, kind: "page", ...path });
    if (index === chain.length - 1) break;
    const outlets = pageOutlets(graph, renderedUsages(graph, route.file, layout));
    pages = pages.flatMap((parent) => outlets.map((outlet) => joinPaths(parent, outlet)));
    from = [route.file];
  }
  return { roots };
}

function pageOutlets(graph: ViewGraph, rendered: RenderedUsage[]): RenderPath[] {
  return rendered
    .filter(
      ({ edge, usage }) =>
        PAGE_OUTLETS.has(graph.outlet(edge) ?? "") &&
        !usage.hasSlotContent &&
        !usage.directives.includes("slot") &&
        !mayPass(usage, ["name", "route"]),
    )
    .map(throughUsage);
}

function mayPass(usage: ComponentUsageFact, names: readonly string[]): boolean {
  return (
    usage.spreads.some(
      ({ directive, expression }) => directive === "bind" && bindingMaySet(expression, names),
    ) ||
    usage.attributes.some(({ name }) => names.includes(name)) ||
    usage.bindings.some(({ vnodeKey }) => names.includes(vnodeKey))
  );
}

// `<NuxtLayout name>` or `fallback` overrides the layout the page asks for.
function choosesLayout(usage: ComponentUsageFact): boolean {
  return mayPass(usage, ["name", "fallback"]);
}

/** Every component usage that renders whenever the view does, in document order. */
export function viewUsages(graph: ViewGraph, view: View): RenderedUsage[] {
  const { layout } = view;
  return view.roots.flatMap((root) => {
    const key = `${root.file}\0${layout ?? ""}`;
    let usages = graph.rendered.get(key);
    if (!usages) graph.rendered.set(key, (usages = renderedUsages(graph, root.file, layout)));
    return usages.map((usage) => ({ ...usage, ...joinPaths(root, usage) }));
  });
}

/**
 * The usages `file` renders every time it renders, expanded through the SFCs they resolve to.
 * `layout` is the layout `<NuxtLayout>` renders, whose default `<slot>` receives its content.
 */
function renderedUsages(
  views: ViewGraph,
  file: string,
  layout: string | undefined,
): RenderedUsage[] {
  const out: RenderedUsage[] = [];
  const expand = (node: ComponentNode, path: RenderPath, ancestors: Set<string>) => {
    for (const [index, usage] of node.facts.usages.entries()) {
      const edge = node.renders[index];
      const target = views.target(edge);
      for (const placed of placement(views, node, usage, layout, new Set())) {
        const rendered = {
          file: node.file,
          index,
          usage,
          edge,
          target,
          ...joinPaths(path, placed),
        };
        out.push(rendered);
        const child = target && views.graph.components.get(target);
        if (
          child &&
          !OVERLAY.test(pascalTag(usage.tag)) &&
          !OVERLAY.test(basename(child.file, ".vue")) &&
          !ancestors.has(child.file)
        )
          expand(child, throughUsage(rendered), new Set(ancestors).add(child.file));
      }
    }
  };
  const node = views.graph.components.get(file);
  if (node) expand(node, DIRECT, new Set([file]));
  return out;
}

/**
 * Whether a usage or `<slot>` outlet renders every time its SFC does: not conditional, not in a
 * `v-for`, not detached, and, inside another component's slot, passed through a slot outlet that
 * renders every time too.
 */
function placement(
  views: ViewGraph,
  node: ComponentNode,
  item: ComponentUsageFact | ComponentSlotOutletFact,
  layout: string | undefined,
  visiting: Set<string>,
): RenderPath[] {
  if (item.conditional || item.inFor) return [];
  if (item.builtInHosts.some((tag) => DETACHED.has(tag.replaceAll("-", "").toLowerCase())))
    return [];
  if (!item.host) return [DIRECT];
  const { slot } = item.host;
  const host = node.facts.usages.at(item.host.usage);
  const edge = node.renders.at(item.host.usage);
  if (!host || !edge || slot === null) return [];
  const tag = pascalTag(host.tag);
  const target = views.target(edge);
  if (OVERLAY.test(tag) || (target && OVERLAY.test(basename(target, ".vue")))) return [];
  const outer = placement(views, node, host, layout, visiting);
  if (!outer.length) return [];
  const outlet = views.outlet(edge);
  if (outlet && PAGE_OUTLETS.has(outlet)) return [];
  let inner: RenderPath[];
  if (outlet === "NuxtLayout") {
    if (slot !== "default" || choosesLayout(host)) return [];
    inner = layout ? slotPlacement(views, layout, slot, layout, visiting) : [DIRECT];
  } else if (target === null) return [];
  else if (target) inner = slotPlacement(views, target, slot, layout, visiting);
  else inner = slot === "default" ? [{ via: [], certainty: "heuristic" }] : [];
  return outer.flatMap((path) =>
    inner.map((outletPath) =>
      joinPaths(path, {
        ...outletPath,
        via: [{ file: node.file, range: host.range, tag: host.tag }, ...outletPath.via],
      }),
    ),
  );
}

function slotPlacement(
  views: ViewGraph,
  file: string,
  slot: string,
  layout: string | undefined,
  visiting: Set<string>,
): RenderPath[] {
  const key = `${file}#${slot}`;
  const node = views.graph.components.get(file);
  if (!node || visiting.has(key)) return [];
  const next = new Set(visiting).add(key);
  return node.facts.slotOutlets
    .filter((outlet) => outlet.name === slot)
    .flatMap((outlet) =>
      placement(views, node, outlet, layout, next).map((path) => ({
        ...path,
        via: [...path.via, { file, range: outlet.range, tag: "slot" }],
      })),
    );
}

function joinPaths(outer: RenderPath, inner: RenderPath): RenderPath {
  return {
    via: [...outer.via, ...inner.via],
    certainty:
      outer.certainty === "heuristic" || inner.certainty === "heuristic" ? "heuristic" : "proven",
  };
}

function throughUsage({ via, file, usage, certainty }: RenderedUsage): RenderPath {
  return { certainty, via: [...via, { file, range: usage.range, tag: usage.tag }] };
}
