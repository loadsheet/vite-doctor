import { dirname, relative, resolve } from "pathe";
import type { RuleContext, SourceRange } from "../../../../core/index.js";
import { isNodeOf } from "../../../../core/ast.js";
import { parseScript } from "../../../../core/internal/script.js";
import { parseSfcFile, parseVueScripts } from "../../../../core/internal/sfc.js";
import { htmlModuleScripts, importSites, type ImportSite } from "../html-module-scripts.js";
import { UNKNOWN } from "./evaluate.js";
import { displayPath, within, type ModuleReader } from "./modules.js";
import { owningApp, type StorybookApp, type ViteApp } from "./plugins.js";

// An import whose specifier holds "#": the only imports whose resolved id can carry one by convention.
const hashImportRe = /(?:\bfrom|\bimport)\s*\(?\s*["'`][^"'`\n]*#[^"'`\n]*["'`]/;

export interface BrowserImport {
  file: string;
  importerId: string | typeof UNKNOWN;
  specifier: string;
  range: SourceRange;
  evidence: string;
  app: ViteApp;
}

async function storybookModules(
  ctx: RuleContext,
  files: ReadonlySet<string>,
  apps: StorybookApp[],
): Promise<Map<string, Map<ViteApp, string>>> {
  const reachable = new Map<string, Map<ViteApp, string>>();
  if (!apps.length) return reachable;
  const [graph, components] = await Promise.all([
    ctx.inventory.importGraph(),
    ctx.inventory.componentUsage(),
  ]);
  for (const app of apps) {
    const sources = [...files].filter((file) => app.matchesStory(relative(app.directory, file)));
    const evidence = `reachable from a story selected by ${displayPath(ctx, app.config)}`;
    const visited = new Set(sources);
    for (const file of visited) {
      const current = reachable.get(file) ?? new Map<ViteApp, string>();
      current.set(app, evidence);
      reachable.set(file, current);
      for (const edge of graph.importsOf(file)) {
        if (edge.to && !edge.typeOnly && edge.clientReachable !== false) visited.add(edge.to);
      }
      const component = components.components.get(file);
      for (const edge of [...(component?.renders ?? []), ...(component?.dynamicRenders ?? [])]) {
        if (edge.target && edge.nuxtMode !== "server") visited.add(edge.target);
      }
    }
  }
  return reachable;
}

export async function findBrowserImports(
  ctx: RuleContext,
  files: ReadonlySet<string>,
  modules: ModuleReader,
  apps: ViteApp[],
  storybooks: StorybookApp[],
): Promise<BrowserImport[]> {
  const found: BrowserImport[] = [];
  const htmlReachable = await htmlEntryModules(ctx, modules, apps, found);
  const storybookReachable = await storybookModules(ctx, files, storybooks);
  for (const file of files) {
    const app = owningApp(apps, file);
    if (!app?.hooks?.length && !htmlReachable.has(file) && !storybookReachable.has(file)) continue;
    const text = ctx.fs.readText(file);
    if (!text || !hashImportRe.test(text)) continue;
    const program = file.endsWith(".vue")
      ? parseVueScripts(file, (await parseSfcFile(file, text)).descriptor, text)
      : modules.read(file)?.program;
    if (!isNodeOf(program, "Program")) continue;
    const sites = importSites(program);
    const contexts = new Map([
      ...(htmlReachable.get(file) ?? []),
      ...(storybookReachable.get(file) ?? []),
    ]);
    const evidence = directBrowserEvidence(file, sites);
    if (evidence && app && !contexts.has(app)) contexts.set(app, evidence);
    for (const site of sites) {
      if (!site.specifier.includes("#")) continue;
      for (const [app, evidence] of contexts) {
        found.push({
          file,
          importerId: file,
          specifier: site.specifier,
          range: ctx.helpers.rangeFromOffsets(file, text, site.start, site.end),
          evidence,
          app,
        });
      }
    }
  }
  return found;
}

function directBrowserEvidence(path: string, sites: ImportSite[]): string | null {
  if (/(?:^|\/)server\/|\.server\.[^/]+$/.test(path)) return null;
  if (path.endsWith(".vue")) return "a Vue single-file component";
  if (/\.client\.[^/]+$/.test(path)) return "a .client module";
  if (sites.some((site) => site.specifier === "vue/server-renderer")) return null;
  if (sites.some((site) => site.specifier === "vue"))
    return "a module that imports Vue runtime APIs";
  return null;
}

/** Modules that an HTML page loads with `<script type="module">`, directly or through relative imports. */
async function htmlEntryModules(
  ctx: RuleContext,
  modules: ModuleReader,
  apps: ViteApp[],
  found: BrowserImport[],
): Promise<Map<string, Map<ViteApp, string>>> {
  const reachable = new Map<string, Map<ViteApp, string>>();
  const queue: Array<{ file: string; app: ViteApp; evidence: string }> = [];
  const enqueue = (file: string | undefined, app: ViteApp, evidence: string) => {
    if (!file) return;
    const contexts = reachable.get(file) ?? new Map<ViteApp, string>();
    if (contexts.has(app)) return;
    contexts.set(app, evidence);
    reachable.set(file, contexts);
    queue.push({ file, app, evidence });
  };
  const dependency = (file: string, app: ViteApp, source: string) => {
    if (source.startsWith("//") || !/^(?:\.|\/)/.test(source)) return undefined;
    const request = source.split("#", 1)[0];
    if (/[?&](?:raw|url)(?:&|$)/.test(request)) return undefined;
    const path = request.split("?", 1)[0];
    const local = path.startsWith("/")
      ? `./${relative(dirname(file), resolve(app.root, `.${path}`))}`
      : path;
    return modules.resolveImport(file, local);
  };
  const pages = await ctx.inventory.sourcePaths("html");
  for (const page of pages) {
    const app = owningApp(apps, page);
    if (!app?.hooks?.length || !within(app.root, page)) continue;
    const html = ctx.fs.readText(page);
    if (!html) continue;
    const pageName = relative(ctx.project.root, page);
    const evidence = `loaded by ${pageName}`;
    for (const script of await htmlModuleScripts(page, html)) {
      if ("src" in script) {
        const { src } = script;
        if (!/^[\w+.-]+:/.test(src))
          enqueue(dependency(page, app, /^[./]/.test(src) ? src : `./${src}`), app, evidence);
        continue;
      }
      const { offset } = script;
      const program = parseScript(`${page}.inline.js`, script.text, "js");
      if (!isNodeOf(program, "Program")) continue;
      for (const site of importSites(program)) {
        enqueue(dependency(page, app, site.specifier), app, evidence);
        if (site.specifier.includes("#"))
          found.push({
            file: page,
            importerId: UNKNOWN,
            specifier: site.specifier,
            range: ctx.helpers.rangeFromOffsets(page, html, offset + site.start, offset + site.end),
            evidence: `an inline module script in ${pageName}`,
            app,
          });
      }
    }
  }
  for (let index = 0; index < queue.length && index < 5000; index++) {
    const { file, app, evidence } = queue[index];
    const program = modules.read(file)?.program;
    if (!program) continue;
    for (const site of importSites(program)) {
      enqueue(dependency(file, app, site.specifier), app, evidence);
    }
  }
  return reachable;
}
