import { relative } from "pathe";
import type {
  ComponentUsageEdge,
  ComponentUsageGraph,
  RuleContext,
} from "../../../../core/index.js";
import { pascalCase } from "../../../../core/internal/component-facts.js";
import { nuxtAppSources } from "./file-classification.js";

const byGraph = new WeakMap<ComponentUsageGraph, Map<string, ComponentLayoutTargets>>();

export function componentLayoutTargets(ctx: RuleContext, graph: ComponentUsageGraph) {
  let byApp = byGraph.get(graph);
  if (!byApp) byGraph.set(graph, (byApp = new Map()));
  const app = ctx.project.nuxt?.appDir ?? ctx.project.root;
  let targets = byApp.get(app);
  if (!targets) byApp.set(app, (targets = new ComponentLayoutTargets(ctx, graph)));
  return targets;
}

class ComponentLayoutTargets {
  private inferred = new Map<ComponentUsageEdge, string>();

  constructor(
    ctx: RuleContext,
    readonly graph: ComponentUsageGraph,
  ) {
    if (ctx.project.nuxt?.manifest?.resolvedComponents !== undefined) return;
    const sources = [...nuxtAppSources(ctx)].sort((a, b) => b.root.length - a.root.length);
    const candidates = new Map<string, string[]>();
    const owners = new Map<string, string>();
    for (const file of graph.components.keys()) {
      const owner = sources.find(({ root }) => file.startsWith(`${root}/`));
      if (!owner || !file.startsWith(`${owner.srcDir}/`)) continue;
      owners.set(file, owner.root);
      const path = relative(owner.srcDir, file);
      if (!path.startsWith("components/")) continue;
      const directories = path.split("/");
      // split() returns at least one part.
      const name = directories.pop()!.replace(/(?:\.(?:global|client|server|island))*\.vue$/, "");
      const parts = directories.slice(1);
      if (name.toLowerCase() !== "index") parts.push(name);
      let tag = "";
      for (const part of parts.reverse()) {
        const prefix = pascalCase(part);
        if (tag.startsWith(prefix)) continue;
        tag = prefix + tag;
        const key = `${owner.root}:${tag}`;
        const files = candidates.get(key) ?? [];
        files.push(file);
        candidates.set(key, files);
      }
    }
    for (const node of graph.components.values()) {
      const owner = owners.get(node.file);
      if (!owner) continue;
      for (const edge of node.renders) {
        const name = edge.unresolvedNuxtName;
        if (edge.target || !name) continue;
        const files = candidates.get(`${owner}:${name}`) ?? [];
        if (files.length === 1) this.inferred.set(edge, files[0]);
      }
    }
  }

  target(edge: ComponentUsageEdge) {
    return edge.target ?? this.inferred.get(edge);
  }

  usage(file: string, start: number) {
    return this.graph.components
      .get(file)
      ?.renders.find(({ usage }) => usage.range.start === start + 1);
  }
}
