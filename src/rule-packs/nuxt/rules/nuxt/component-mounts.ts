import { relative, resolve } from "pathe";
import type {
  ComponentUsageEdge,
  ComponentUsageGraph,
  RuleContext,
} from "../../../../core/index.js";
import { pascalCase } from "../../../../core/internal/component-facts.js";
import { pageNeverRendersOnServer } from "../../../../core/internal/route-rules.js";
import { nuxtAppSources } from "./file-classification.js";

type Mount = {
  from: string;
  clientOnly: boolean;
};

const byGraph = new WeakMap<ComponentUsageGraph, Map<string, ComponentMounts>>();

export function componentMounts(ctx: RuleContext, graph: ComponentUsageGraph) {
  let byApp = byGraph.get(graph);
  if (!byApp) byGraph.set(graph, (byApp = new Map()));
  const app = ctx.project.nuxt?.appDir ?? ctx.project.root;
  let mounts = byApp.get(app);
  if (!mounts) byApp.set(app, (mounts = new ComponentMounts(ctx, graph)));
  return mounts;
}

class ComponentMounts {
  private incoming = new Map<string, Mount[]>();
  private inferred = new Map<ComponentUsageEdge, string>();
  private entries = new Set<string>();
  private hasUnknownServerMount: boolean;

  constructor(
    private ctx: RuleContext,
    readonly graph: ComponentUsageGraph,
  ) {
    const sources = [...nuxtAppSources(ctx)].sort((a, b) => b.root.length - a.root.length);
    const candidates = new Map<string, string[]>();
    const registrationSuffixes = new Map<string, string[]>();
    const owners = new Map<string, string>();
    for (const file of graph.components.keys()) {
      const owner = sources.find(({ root }) => file.startsWith(`${root}/`));
      if (!owner || !file.startsWith(`${owner.srcDir}/`)) continue;
      owners.set(file, owner.root);
      const path = relative(owner.srcDir, file);
      if (/^(?:pages\/|layouts\/|(?:app|error)\.vue$)/.test(path)) this.entries.add(file);
      const directories = path.split("/");
      const name = directories.pop()!.replace(/(?:\.(?:global|client|server|island))*\.vue$/, "");
      const suffix = pascalCase(
        name.toLowerCase() === "index"
          ? (directories.filter((part) => !/^\(.*\)$/.test(part)).at(-1) ?? "")
          : name,
      );
      if (suffix) {
        const key = `${owner.root}:${suffix}`;
        const files = registrationSuffixes.get(key) ?? [];
        files.push(file);
        registrationSuffixes.set(key, files);
      }
      if (!path.startsWith("components/")) continue;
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
    const manifest = ctx.project.nuxt?.manifest;
    for (const file of [
      manifest?.resolvedApp?.mainComponent,
      ...Object.values(manifest?.resolvedApp?.layouts ?? {}),
      ...(manifest?.pages?.map((page) => page.file) ?? []),
    ])
      if (file) this.entries.add(resolve(ctx.project.root, file));
    const unknownDynamicSources = new Set<string>();
    const add = (target: string, from: string, clientOnly: boolean) => {
      const incoming = this.incoming.get(target) ?? [];
      incoming.push({ from, clientOnly });
      this.incoming.set(target, incoming);
    };
    for (const node of graph.components.values()) {
      const owner = owners.get(node.file);
      if (owner && node.hasUnresolvedDynamicRender) unknownDynamicSources.add(node.file);
      for (const edge of node.dynamicRenders ?? [])
        add(edge.target, node.file, edge.clientOnlySlot === true || edge.nuxtMode === "client");
      for (const edge of node.renders) {
        const clientOnly = edge.clientOnlySlot === true || edge.nuxtMode === "client";
        if (edge.target) {
          add(edge.target, node.file, clientOnly);
          continue;
        }
        const name = edge.unresolvedNuxtName;
        if (!name || !owner) continue;
        if (manifest?.resolvedComponents !== undefined) continue;
        const files = candidates.get(`${owner}:${name}`) ?? [];
        if (files.length === 1) this.inferred.set(edge, files[0]!);
        for (const file of files)
          add(file, node.file, files.length === 1 && (clientOnly || file.endsWith(".client.vue")));
        if (clientOnly) continue;
        for (let offset = 0; offset < name.length; offset++) {
          if (offset > 0 && !/[A-Z0-9]/.test(name[offset]!)) continue;
          const possible = registrationSuffixes.get(`${owner}:${name.slice(offset)}`) ?? [];
          for (const file of possible) {
            if (!files.includes(file) && !file.endsWith(".client.vue")) add(file, node.file, false);
          }
        }
      }
    }
    this.hasUnknownServerMount = [...unknownDynamicSources].some(
      (file) => !this.knownMountsAreClientOnly(file, new Set()),
    );
  }

  target(edge: ComponentUsageEdge) {
    return edge.target ?? this.inferred.get(edge);
  }

  usage(file: string, start: number) {
    return this.graph.components
      .get(file)
      ?.renders.find(({ usage }) => usage.range.start === start + 1);
  }

  clientOnly(file: string): boolean {
    return !this.hasUnknownServerMount && this.knownMountsAreClientOnly(file, new Set());
  }

  private knownMountsAreClientOnly(file: string, visiting: Set<string>): boolean {
    if (pageNeverRendersOnServer(this.ctx.project, file)) return true;
    const node = this.graph.components.get(file);
    const incoming = this.incoming.get(file);
    if (
      !incoming?.length ||
      node?.hasUntrackedImporter ||
      this.entries.has(file) ||
      visiting.has(file)
    )
      return false;
    visiting.add(file);
    const result = incoming.every(
      (mount) => mount.clientOnly || this.knownMountsAreClientOnly(mount.from, visiting),
    );
    visiting.delete(file);
    return result;
  }
}
