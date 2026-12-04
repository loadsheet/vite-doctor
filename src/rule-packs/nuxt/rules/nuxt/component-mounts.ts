import { relative, resolve } from "pathe";
import type { ComponentUsageGraph, RuleContext } from "../../../../core/index.js";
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
  private entries = new Set<string>();
  private clientOnlyFromKnownMounts = new Map<string, boolean>();
  private possiblySsrViaDynamic = new Set<string>();
  private unknownNamedTargets = new Set<string>();
  private unknownDynamicMount = false;

  constructor(
    private ctx: RuleContext,
    readonly graph: ComponentUsageGraph,
  ) {
    const sources = [...nuxtAppSources(ctx)].sort((a, b) => b.root.length - a.root.length);
    const candidates = new Map<string, string[]>();
    const appFiles = new Set<string>();
    for (const file of graph.components.keys()) {
      const owner = sources.find(({ root }) => file.startsWith(`${root}/`));
      if (!owner || !file.startsWith(`${owner.srcDir}/`)) continue;
      appFiles.add(file);
      const path = relative(owner.srcDir, file);
      if (/^(?:pages\/|layouts\/|(?:app|error)\.vue$)/.test(path)) this.entries.add(file);
      if (!path.startsWith("components/")) continue;
      const parts = path.slice("components/".length).split("/");
      // split() returns at least one part.
      const name = parts.pop()!.replace(/(?:\.(?:global|client|server))*\.vue$/, "");
      if (name !== "index") parts.push(name);
      let tag = "";
      for (const part of parts.reverse()) {
        const prefix = pascalCase(part);
        if (tag.startsWith(prefix)) continue;
        tag = prefix + tag;
        const files = candidates.get(tag) ?? [];
        files.push(file);
        candidates.set(tag, files);
      }
    }
    const manifest = ctx.project.nuxt?.manifest;
    for (const file of [
      manifest?.resolvedApp?.mainComponent,
      ...Object.values(manifest?.resolvedApp?.layouts ?? {}),
      ...(manifest?.pages?.map((page) => page.file) ?? []),
    ])
      if (file) this.entries.add(resolve(ctx.project.root, file));
    for (const { name, file } of ctx.project.nuxt?.manifest?.resolvedComponents ?? []) {
      const path = resolve(ctx.project.root, file);
      const files = candidates.get(name) ?? [];
      if (!files.includes(path)) candidates.set(name, [...files, path]);
    }

    const ssrTargets = new Map<string, string[]>();
    const namedTargets = new Map<string, Set<string>>();
    const unknownOrigins = new Set<string>();
    const add = (target: string, from: string, clientOnly: boolean) => {
      const incoming = this.incoming.get(target) ?? [];
      incoming.push({ from, clientOnly });
      this.incoming.set(target, incoming);
      if (!clientOnly) {
        const targets = ssrTargets.get(from) ?? [];
        targets.push(target);
        ssrTargets.set(from, targets);
      }
    };
    for (const node of graph.components.values()) {
      const inApp = appFiles.has(node.file);
      if (inApp) {
        if (node.hasUnresolvedDynamicRender) unknownOrigins.add(node.file);
        const targets = new Set<string>();
        for (const name of node.unresolvedDynamicNames ?? [])
          for (const file of candidates.get(name) ?? []) targets.add(file);
        if (targets.size) namedTargets.set(node.file, targets);
      }
      for (const edge of node.dynamicRenders ?? [])
        add(edge.target, node.file, edge.clientOnlySlot === true || edge.nuxtMode === "client");
      for (const edge of node.renders) {
        const clientOnly = edge.clientOnlySlot === true || edge.nuxtMode === "client";
        if (edge.target) {
          add(edge.target, node.file, clientOnly);
          continue;
        }
        if (!edge.unresolvedNuxtName || !inApp) continue;
        const files = candidates.get(edge.unresolvedNuxtName) ?? [];
        for (const file of files)
          add(file, node.file, files.length === 1 && (clientOnly || file.endsWith(".client.vue")));
      }
    }

    const queue: string[] = [];
    const enqueue = (file: string) => {
      if (this.possiblySsrViaDynamic.has(file) || pageNeverRendersOnServer(ctx.project, file))
        return;
      this.possiblySsrViaDynamic.add(file);
      queue.push(file);
    };
    for (const origin of new Set([...unknownOrigins, ...namedTargets.keys()])) {
      if (!this.knownClientOnly(origin)) enqueue(origin);
    }
    for (const origin of queue) {
      if (unknownOrigins.has(origin)) {
        this.unknownDynamicMount = true;
        break;
      }
      for (const target of namedTargets.get(origin) ?? []) {
        this.unknownNamedTargets.add(target);
        enqueue(target);
      }
      for (const target of ssrTargets.get(origin) ?? []) enqueue(target);
    }
  }

  hasUnknownMount(file: string) {
    return this.unknownDynamicMount || this.unknownNamedTargets.has(file);
  }

  usage(file: string, start: number) {
    return this.graph.components
      .get(file)
      ?.renders.find(({ usage }) => usage.range.start === start + 1);
  }

  clientOnly(file: string): boolean {
    return (
      pageNeverRendersOnServer(this.ctx.project, file) ||
      (!this.unknownDynamicMount &&
        !this.possiblySsrViaDynamic.has(file) &&
        this.knownClientOnly(file))
    );
  }

  private knownClientOnly(file: string, visiting = new Set<string>()): boolean {
    if (pageNeverRendersOnServer(this.ctx.project, file)) return true;
    const cached = this.clientOnlyFromKnownMounts.get(file);
    if (cached !== undefined) return cached;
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
      (mount) => mount.clientOnly || this.knownClientOnly(mount.from, visiting),
    );
    visiting.delete(file);
    this.clientOnlyFromKnownMounts.set(file, result);
    return result;
  }
}
