import { dirname, relative, resolve } from "pathe";
import type { Program } from "oxc-parser";
import {
  createRule,
  type DiagnosticEvidence,
  type NuxtProjectInfo,
  type RuleContext,
  type SourceRange,
  type TemplateChildNode,
  type TemplateRootNode,
} from "../../../../core/index.js";
import {
  isFunctionNode,
  isNode,
  propertyIdentifier,
  setParent,
  walk,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { parseScriptResult } from "../../../../core/internal/script.js";
import { parseSfcFile, parseVueScripts } from "../../../../core/internal/sfc.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so the Rule declares cacheScope "none".
import { selectScanFiles } from "../../../../core/internal/source-inventory.js";
import { diagnostics } from "../../diagnostics.js";
import { exportedFunctions } from "./composable-analysis.js";
import { resolveLexicalBinding } from "../../../../core/internal/request-values.js";
import { patternNames, scriptNodesOfType } from "../../../../core/internal/script-index.js";

const RULE_ID = "nuxt/fetch/no-ssr-refetch-of-shared-key";
const FETCH_CALLS = new Set(["useFetch", "useLazyFetch"]);
const ASYNC_DATA_CALLS = new Set(["useAsyncData", "useLazyAsyncData"]);
const FACTORY_CALLS = new Set(["createUseFetch", "createUseAsyncData"]);
const NUXT_SOURCE_RE = /^(?:#imports|#app(?:\/.*)?|nuxt\/app|nuxt)$/;
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Options that feed useFetch's generated key when no explicit `key` is passed.
const FETCH_KEY_OPTIONS = ["method", "baseURL", "query", "params", "body"];
const CACHE_FIX =
  "(key, nuxtApp, ctx) => ctx.cause === 'initial' ? nuxtApp.payload.data[key] : undefined";
const ALL = "*";
const MAX_RELATED = 8;

type CallNode = NodeOf<"CallExpression">;
type ObjectNode = NodeOf<"ObjectExpression">;
type Role = "app" | "page" | "layout" | "component" | "middleware" | "plugin";

interface SourceFile {
  path: string;
  displayPath: string;
  text: string;
  program: Program;
  vue: boolean;
  setup?: { start: number; end: number };
  clientOnlyRanges: Array<[number, number]>;
  conditionalRanges: Array<[number, number]>;
  imports: Map<string, { source: string; imported: string }>;
  /** Module-level names with their initializer, null for destructured names and classes. */
  moduleBindings: Map<string, { init: Node | null; constant: boolean }>;
  shadowed: Set<string>;
}

interface AppFile {
  role: Role;
  /** Layout or named middleware name; global middleware has none. */
  name?: string;
  global?: boolean;
}

type Target = { nuxt: string } | { file: string; name: string } | { auto: string } | null;

interface Factory {
  kind: "fetch" | "asyncData";
  text: string;
  options: Node | null;
  param?: string;
}

interface OptionVerdict {
  fetches: boolean;
  defer: boolean;
  cached: boolean;
  cacheReference?: string;
  conditions: string[];
  enabled: boolean | string;
}

interface FetchCall {
  groupKey: string;
  keyLabel: string;
  file: SourceFile;
  node: CallNode;
  callee: string;
  verdict: OptionVerdict | "unknown";
  factory?: Factory;
  composable?: string;
}

/** A call whose options could be read. */
type KnownCall = FetchCall & { verdict: OptionVerdict };

/** Which side of each branching statement a call site sits on: an if side or switch entry labels. */
type Branches = Map<Node, boolean | number[]>;

interface CallSite {
  call: FetchCall;
  file: SourceFile;
  node: CallNode;
  app: AppFile;
  role: Role;
  branches: Branches;
  inlineMiddleware: boolean;
  label: string;
  reachability?: string;
}

type KnownSite = CallSite & { call: KnownCall };

interface Composable {
  fn: FunctionNode;
  calls: Map<Node, FetchCall>;
  written: Set<string>;
}

interface PageMeta {
  layout: string | false | null | undefined;
  middleware: string[];
}

export const noSsrRefetchOfSharedKey = createRule({
  meta: {
    id: RULE_ID,
    title: "Share data fetched by several callers in one server render",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-async-data#params",
    execution: "workspace",
    cacheScope: "none",
    requires: { nuxt: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const nuxt = ctx.project.nuxt;
        if (!nuxt || nuxt.ssr === false) return;
        await new SharedKeyAnalysis(ctx, nuxt).run();
      },
    };
  },
});

class SharedKeyAnalysis {
  private files = new Map<string, SourceFile | null>();
  private displayPaths = new Map<string, string>();
  private texts = new Map<string, string>();
  private factories = new Map<string, Factory>();
  private composables = new Map<string, Composable>();
  private calls: FetchCall[] = [];
  private sites: CallSite[] = [];
  private pageMeta = new Map<string, PageMeta>();
  private roots: string[];
  private layoutsStatic = true;
  private layoutsRender = true;
  private componentRoots = new Map<string, Set<string>>();

  constructor(
    private ctx: RuleContext,
    private nuxt: NuxtProjectInfo,
  ) {
    const roots = new Set<string>([nuxt.appDir]);
    for (const layer of nuxt.layers)
      if (layer.srcDir) roots.add(resolve(ctx.project.root, layer.srcDir));
    this.roots = [...roots].sort((a, b) => b.length - a.length);
  }

  async run() {
    const entries = await selectScanFiles(this.ctx.project.root, {}, {}, this.ctx.project);
    const appFiles: Array<{ path: string; text: string }> = [];
    for (const entry of entries) {
      if (entry.sourceKind === "module") continue;
      if (!entry.path.endsWith(".vue") && !SCRIPT_RE.test(entry.path)) continue;
      if (/\.d\.[cm]?ts$/.test(entry.path)) continue;
      const text = this.ctx.fs.readText(entry.path);
      if (text === undefined) continue;
      this.texts.set(entry.path, text);
      this.displayPaths.set(entry.path, entry.displayPath);
      appFiles.push({ path: entry.path, text });
    }
    this.layoutsStatic =
      ![...this.texts.values()].some((text) => text.includes("setPageLayout")) &&
      !JSON.stringify(this.nuxt.routeRules ?? {}).includes("appLayout");
    const appVueText = this.roots
      .map((root) => this.texts.get(resolve(root, "app.vue")))
      .find((text) => text !== undefined);
    this.layoutsRender =
      appVueText === undefined || /<(?:NuxtLayout|nuxt-layout)\b/.test(appVueText);

    for (const { path, text } of appFiles) {
      if (!SCRIPT_RE.test(path) || !/createUse(?:Fetch|AsyncData)/.test(text)) continue;
      const file = await this.load(path);
      if (file) this.collectFactories(file);
    }
    const factoryNames = [...this.factories.keys()].map((id) => id.split("#")[1]);
    const dataCalls = mentions([...FETCH_CALLS, ...ASYNC_DATA_CALLS, ...factoryNames]);
    for (const { path, text } of appFiles) {
      if (!SCRIPT_RE.test(path) || !dataCalls.test(text)) continue;
      const file = await this.load(path);
      if (file) this.collectComposables(file);
    }
    const composableNames = [...this.composables.keys()].map((id) => id.split("#")[1]);
    const callers = mentions([
      ...FETCH_CALLS,
      ...ASYNC_DATA_CALLS,
      ...factoryNames,
      ...composableNames,
    ]);
    for (const { path, text } of appFiles) {
      const app = this.appFile(path);
      if (!app || !callers.test(text)) continue;
      const file = await this.load(path);
      if (file) this.collectCallSites(file, app);
    }
    await this.report();
  }

  private async load(path: string): Promise<SourceFile | null> {
    const known = this.files.get(path);
    if (known !== undefined) return known;
    const text = this.texts.get(path) ?? this.ctx.fs.readText(path);
    let file: SourceFile | null = null;
    if (text !== undefined) {
      try {
        file = path.endsWith(".vue") ? await parseVue(path, text) : parseTs(path, text);
        if (file)
          file.displayPath = this.displayPaths.get(path) ?? relative(this.ctx.project.root, path);
      } catch {
        file = null;
      }
    }
    this.files.set(path, file);
    return file;
  }

  private appFile(path: string): AppFile | null {
    if (/\.(?:client|server)\.[^/]+$/.test(path)) return null;
    for (const root of this.roots) {
      const rel = relative(root, path);
      if (rel.startsWith("..")) continue;
      if (rel === "app.vue") return { role: "app" };
      if (/^pages\/.+\.(?:vue|[jt]sx)$/.test(rel)) return { role: "page" };
      const layout = rel.match(/^layouts\/(.+)\.vue$/);
      if (layout) return { role: "layout", name: layoutName(layout[1]) };
      if (/^components\/.+\.vue$/.test(rel)) return { role: "component" };
      const middleware = rel.match(/^middleware\/([^/]+?)(?:\/index)?\.[cm]?[jt]s$/);
      if (middleware) {
        const global = middleware[1].endsWith(".global");
        return {
          role: "middleware",
          global,
          name: global ? undefined : middleware[1],
        };
      }
      if (/^plugins\/(?:[^/]+|[^/]+\/index)\.[cm]?[jt]s$/.test(rel)) return { role: "plugin" };
      return null;
    }
    return null;
  }

  private collectFactories(file: SourceFile) {
    for (const [name, { init }] of file.moduleBindings) {
      const call = unwrap(init);
      if (call?.type !== "CallExpression") continue;
      const callee = calleeName(call);
      if (!callee || !FACTORY_CALLS.has(callee) || !this.isNuxt(file, callee)) continue;
      const options = unwrap(call.arguments.at(0));
      const param = isFunctionNode(options) ? options.params.at(0) : undefined;
      this.factories.set(`${withoutExtension(file.path)}#${name}`, {
        kind: callee === "createUseFetch" ? "fetch" : "asyncData",
        text: file.text,
        options,
        param: param?.type === "Identifier" ? param.name : undefined,
      });
    }
  }

  private collectComposables(file: SourceFile) {
    for (const exported of exportedFunctions(file.program)) {
      const locals = functionLocals(exported.fn);
      const found = new Map<Node, FetchCall>();
      walkServer(guardOf, exported.fn.body, (node) => {
        if (node.type !== "CallExpression") return;
        const call = this.fetchCall(file, node, (expression) =>
          isConstant(expression, file, locals),
        );
        if (call) found.set(node, { ...call, composable: exported.name });
      });
      if (found.size)
        this.composables.set(`${withoutExtension(file.path)}#${exported.name}`, {
          fn: exported.fn,
          calls: found,
          written: writtenNames(exported.fn),
        });
    }
  }

  /** A Nuxt data call whose key does not change between calls, with its option verdict. */
  private fetchCall(
    file: SourceFile,
    node: CallNode,
    constant: (node: Node | null | undefined) => boolean,
  ): FetchCall | null {
    const callee = calleeName(node);
    if (!callee) return null;
    const target = this.resolve(file, callee);
    let kind: "fetch" | "asyncData" | undefined;
    let factory: Factory | undefined;
    const nuxtName =
      target && "nuxt" in target ? target.nuxt : target && "auto" in target ? target.auto : null;
    if (nuxtName && FETCH_CALLS.has(nuxtName)) kind = "fetch";
    else if (nuxtName && ASYNC_DATA_CALLS.has(nuxtName)) kind = "asyncData";
    else {
      factory = this.lookup(this.factories, target);
      kind = factory?.kind;
    }
    if (!kind) return null;
    const args = node.arguments;
    let keyNode: Node | null | undefined;
    let optionsNode: Node | undefined;
    if (kind === "fetch") {
      optionsNode = args.at(1);
      const options = unwrap(optionsNode);
      if (options && options.type !== "ObjectExpression") return null;
      keyNode = property(options, "key");
      if (!keyNode) {
        if (!constant(args.at(0))) return null;
        for (const name of FETCH_KEY_OPTIONS) {
          const value = property(options, name);
          if (value && !constant(value)) return null;
        }
        if (factory && !factoryKeepsKey(factory)) return null;
      } else if (!constant(keyNode)) return null;
    } else {
      const first = unwrap(args.at(0));
      if (isFunctionNode(first)) {
        optionsNode = args.at(1);
      } else {
        keyNode = args.at(0);
        if (!constant(keyNode)) return null;
        optionsNode = args.at(2);
      }
    }
    const literal = keyNode ? staticString(keyNode) : null;
    const groupKey =
      literal !== null ? `key:${literal}` : `call:${file.path}:${node.start}:${node.end}`;
    const keyLabel = keyNode
      ? `key ${file.text.slice(keyNode.start, keyNode.end)}`
      : `with the key Nuxt generates for ${callee}() here`;
    return {
      groupKey,
      keyLabel,
      file,
      node,
      callee,
      verdict: optionVerdict(file.text, unwrap(optionsNode), factory),
      factory,
    };
  }

  private collectCallSites(file: SourceFile, app: AppFile) {
    const contexts: Array<{ body: Walkable; inlineMiddleware: boolean }> = [];
    if (file.vue) {
      if (file.setup) {
        const statements = setupStatements(file);
        contexts.push({ body: statements, inlineMiddleware: false });
        if (app.role === "page") {
          const meta = this.readPageMeta(file, statements);
          for (const middleware of meta.inline)
            contexts.push({ body: middleware, inlineMiddleware: true });
        }
      }
      const setup = optionsSetup(file);
      if (setup) contexts.push({ body: setup, inlineMiddleware: false });
    } else {
      const body = defaultExportBody(file, app.role);
      if (body) contexts.push({ body, inlineMiddleware: false });
    }
    for (const context of contexts) {
      walkServer(guardOf, context.body, (node, branches) => {
        if (node.type !== "CallExpression") return;
        const callee = calleeName(node);
        if (!callee) return;
        const site = {
          branches,
          file,
          node,
          app,
          role: context.inlineMiddleware ? "middleware" : app.role,
          inlineMiddleware: context.inlineMiddleware,
          label: siteLabel(app, context.inlineMiddleware),
        } satisfies Omit<CallSite, "call" | "reachability">;
        const composable = this.lookup(this.composables, this.resolve(file, callee));
        if (composable) {
          const args = booleanArguments(composable, node.arguments);
          walkServer(
            (test) => guardOf(test, args),
            composable.fn.body,
            (inner, _, certain) => {
              const call = composable.calls.get(inner);
              if (!call) return;
              const invocation = file.text.slice(node.start, node.end);
              this.sites.push({
                ...site,
                call,
                reachability: certain ? undefined : `${invocation} reaches the fetch`,
              });
            },
          );
          return;
        }
        const direct = this.fetchCall(
          file,
          node,
          (expression) => staticString(expression) !== null,
        );
        if (direct?.groupKey.startsWith("key:")) {
          this.calls.push(direct);
          this.sites.push({ ...site, call: direct });
        }
      });
    }
  }

  private readPageMeta(file: SourceFile, statements: readonly Node[]) {
    const inline: Array<Node | null> = [];
    const meta: PageMeta = { layout: undefined, middleware: [] };
    for (const statement of statements) {
      const call = unwrap(statement.type === "ExpressionStatement" ? statement.expression : null);
      if (call?.type !== "CallExpression" || calleeName(call) !== "definePageMeta") continue;
      const options = unwrap(call.arguments.at(0));
      if (options?.type !== "ObjectExpression") {
        meta.layout = null;
        continue;
      }
      const layout = property(options, "layout");
      if (layout) {
        const value = unwrap(layout);
        meta.layout =
          value.type === "Literal" && value.value === false ? false : staticString(value);
      } else if (options.properties.some((item) => item.type === "SpreadElement")) {
        meta.layout = null;
      }
      const middleware = unwrap(property(options, "middleware"));
      for (const item of middleware?.type === "ArrayExpression"
        ? middleware.elements
        : [middleware]) {
        const value = unwrap(item);
        if (isFunctionNode(value)) inline.push(value.body);
        const name = value ? staticString(value) : null;
        if (name) meta.middleware.push(name);
      }
    }
    this.pageMeta.set(file.path, meta);
    return { ...meta, inline };
  }

  private async metaFor(page: string): Promise<PageMeta> {
    const known = this.pageMeta.get(page);
    if (known) return known;
    const file = await this.load(page);
    if (!file) return { layout: null, middleware: [] };
    return this.readPageMeta(file, setupStatements(file));
  }

  private allPageMeta = false;

  /** Reads every page's definePageMeta, to find the pages that run a named middleware. */
  private async loadAllPageMeta() {
    if (this.allPageMeta) return;
    this.allPageMeta = true;
    for (const [path, text] of this.texts)
      if (this.appFile(path)?.role === "page" && text.includes("definePageMeta"))
        await this.metaFor(path);
  }

  private async layoutOf(page: string): Promise<string | null> {
    if (!this.layoutsStatic || !this.layoutsRender) return null;
    const layout = (await this.metaFor(page)).layout;
    if (layout === undefined) return "default";
    return typeof layout === "string" ? layoutName(layout) : null;
  }

  private resolve(file: SourceFile, name: string): Target {
    const imported = file.imports.get(name);
    if (imported) {
      if (imported.source === "#imports") return this.autoImport(imported.imported);
      if (NUXT_SOURCE_RE.test(imported.source)) return { nuxt: imported.imported };
      const path = this.resolveModule(file.path, imported.source);
      return path ? { file: path, name: imported.imported } : null;
    }
    if (file.moduleBindings.has(name)) return { file: withoutExtension(file.path), name };
    if (file.shadowed.has(name)) return null;
    return this.autoImport(name);
  }

  private autoImport(name: string): Target {
    if (!this.nuxt.autoImportEnabled) return null;
    const entry = this.nuxt.autoImports.get(name);
    if (entry) {
      if (NUXT_SOURCE_RE.test(entry.from)) return { nuxt: entry.name };
      const path = this.resolveModule(this.ctx.project.root, entry.from);
      return path ? { file: path, name: entry.name } : null;
    }
    return this.nuxt.autoImportsAuthoritative ? null : { auto: name };
  }

  private resolveModule(from: string, source: string): string | null {
    const base = source.startsWith(".") ? dirname(from) : null;
    let path: string | null = null;
    if (base) path = resolve(base, source);
    else if (source.startsWith("/")) path = source;
    else if (/^[~@]\//.test(source)) path = resolve(this.nuxt.appDir, source.slice(2));
    else if (/^(?:~~|@@)\//.test(source)) path = resolve(this.ctx.project.root, source.slice(3));
    return path ? withoutExtension(path) : null;
  }

  private lookup<T>(map: Map<string, T>, target: Target): T | undefined {
    if (!target || "nuxt" in target) return undefined;
    if ("file" in target)
      return (
        map.get(`${target.file}#${target.name}`) ?? map.get(`${target.file}/index#${target.name}`)
      );
    // Without an authoritative manifest, a name resolves only to a unique export in a directory
    // Nuxt auto-imports from.
    const matches = [...map.entries()].filter(([id]) => {
      const [path, name] = id.split("#");
      return name === target.auto && this.isAutoImportDir(path);
    });
    return matches.length === 1 ? matches[0][1] : undefined;
  }

  private isAutoImportDir(path: string) {
    return this.roots.some((root) =>
      /^(?:composables|utils)\/(?:[^/]+|[^/]+\/index)$/.test(relative(root, path)),
    );
  }

  private isNuxt(file: SourceFile, name: string) {
    const target = this.resolve(file, name);
    return Boolean(target && ("nuxt" in target || "auto" in target));
  }

  private async rootsOf(site: CallSite): Promise<Set<string>> {
    const { app } = site;
    if (site.inlineMiddleware) return new Set([`page:${site.file.path}`]);
    if (app.role === "app" || app.role === "plugin" || (app.role === "middleware" && app.global))
      return new Set([ALL]);
    if (app.role === "page") return new Set([`page:${site.file.path}`]);
    if (app.role === "layout")
      return this.layoutsRender ? new Set([`layout:${app.name}`]) : new Set();
    if (app.role === "middleware") return new Set([`middleware:${app.name}`]);
    return this.renderRoots(site.file.path);
  }

  /** The pages, layouts, and app.vue that render a component during SSR, through other components. */
  private async renderRoots(component: string): Promise<Set<string>> {
    const known = this.componentRoots.get(component);
    if (known) return known;
    const roots = new Set<string>();
    this.componentRoots.set(component, roots);
    const graph = await this.ctx.inventory.componentUsage();
    const callers = [...(graph.components.get(component)?.callers ?? [])];
    if (canInferComponentNames(this.ctx)) {
      const name = this.componentName(component);
      if (name)
        callers.push(
          ...graph.unresolved.filter((edge) => tagComponentName(edge.usage.tag) === name),
        );
    }
    for (const edge of callers) {
      const renderer = await this.load(edge.from);
      if (
        !renderer ||
        insideClientOnly(renderer, edge.usage.range.start) ||
        renderer.conditionalRanges.some(
          ([start, end]) => edge.usage.range.start >= start && edge.usage.range.start < end,
        )
      )
        continue;
      const app = this.appFile(edge.from);
      if (app?.role === "app") roots.add(ALL);
      else if (app?.role === "page") roots.add(`page:${edge.from}`);
      else if (app?.role === "layout" && this.layoutsRender) roots.add(`layout:${app.name}`);
      else if (app?.role === "component")
        for (const root of await this.renderRoots(edge.from)) roots.add(root);
    }
    return roots;
  }

  /**
   * The name Nuxt's default `components/` directories register for a file. Doctor's component
   * graph resolves auto-imported tags only from manifest component entries. Without registration
   * evidence, the Rule falls back to Nuxt's naming for the default directories.
   */
  private componentName(path: string): string | null {
    for (const root of this.roots) {
      const rel = relative(resolve(root, "components"), path);
      if (rel.startsWith("..")) continue;
      const scoped = rel.startsWith("global/") ? rel.slice(7) : rel;
      const parts = scoped.split("/");
      const fileName = parts[parts.length - 1].replace(/\.vue$/, "").replace(/\.global$/, "");
      const prefixParts = parts.slice(0, -1).flatMap((part) => splitByCase(part));
      return componentNameSegments(fileName.toLowerCase() === "index" ? "" : fileName, prefixParts)
        .map(upperFirst)
        .join("");
    }
    return null;
  }

  /** Why two call sites can run during the same server render, or null when Doctor cannot tell. */
  private async coRendered(a: CallSite, b: CallSite): Promise<string | null> {
    if (
      a.file.path === b.file.path &&
      [...a.branches].some(([branch, side]) => {
        const other = b.branches.get(branch);
        return (
          other !== undefined &&
          (Array.isArray(side) && Array.isArray(other)
            ? !side.some((entry) => other.includes(entry))
            : side !== other)
        );
      })
    )
      return null;
    if (a.file.path === b.file.path && (a.role !== "layout" || this.layoutsRender))
      return `both run in ${a.file.displayPath}`;
    const [left, right] = [await this.rootsOf(a), await this.rootsOf(b)];
    if (!left.size || !right.size) return null;
    const sides: Array<[CallSite, Set<string>]> = [
      [a, left],
      [b, right],
    ];
    for (const [site, roots] of sides)
      if (roots.has(ALL)) return `${site.file.displayPath} runs on every server render`;
    for (const root of left)
      if (right.has(root)) return `both render under ${this.describeRoot(root)}`;
    const ordered: Array<[Set<string>, Set<string>]> = [
      [left, right],
      [right, left],
    ];
    for (const [one, other] of ordered) {
      for (const root of one) {
        if (!root.startsWith("page:")) continue;
        const page = root.slice(5);
        const meta = await this.metaFor(page);
        const layout = await this.layoutOf(page);
        for (const candidate of other) {
          if (layout && candidate === `layout:${layout}`)
            return `${this.display(page)} renders in layout "${layout}"`;
          if (candidate.startsWith("middleware:") && meta.middleware.includes(candidate.slice(11)))
            return `${this.display(page)} runs middleware "${candidate.slice(11)}"`;
        }
      }
    }
    for (const [one, other] of ordered) {
      for (const layout of [...one].filter((root) => root.startsWith("layout:"))) {
        await this.loadAllPageMeta();
        for (const middleware of [...other].filter((root) => root.startsWith("middleware:"))) {
          for (const [page, meta] of this.pageMeta) {
            if (
              meta.middleware.includes(middleware.slice(11)) &&
              `layout:${await this.layoutOf(page)}` === layout
            )
              return `${this.display(page)} runs middleware "${middleware.slice(11)}" in layout "${layout.slice(7)}"`;
          }
        }
      }
    }
    return null;
  }

  private describeRoot(root: string) {
    if (root.startsWith("page:")) return this.display(root.slice(5));
    if (root.startsWith("layout:")) return `layout "${root.slice(7)}"`;
    return `middleware "${root.slice(11)}"`;
  }

  private display(path: string) {
    return this.displayPaths.get(path) ?? relative(this.ctx.project.root, path);
  }

  private async report() {
    const calls = [
      ...[...this.composables.values()].flatMap(({ calls }) => [...calls.values()]),
      ...this.calls,
    ];
    const groups = new Map<string, { calls: FetchCall[]; sites: CallSite[] }>();
    for (const call of calls) {
      const group = groups.get(call.groupKey) ?? { calls: [], sites: [] };
      group.calls.push(call);
      groups.set(call.groupKey, group);
    }
    for (const site of this.sites) groups.get(site.call.groupKey)?.sites.push(site);

    for (const group of groups.values()) {
      if (!group.calls.every(isKnownCall)) continue;
      const known = group.sites.filter(isKnownSite);
      const sites = known.filter((site) => site.call.verdict.fetches);
      const gated = known.filter((site) => site.call.verdict.enabled !== true);
      const unconditional = new Set<KnownSite>();
      const reasons = new Set<string>();
      const additional = new Map<KnownSite, string[]>();
      let conditional: { sites: KnownSite[]; conditions: string[]; reason: string } | undefined;
      for (const [index, left] of sites.entries()) {
        const leftOptions = left.call.verdict;
        for (let next = index + 1; next < sites.length; next++) {
          const right = sites[next];
          if (siteLocation(left) === siteLocation(right)) continue;
          const rightOptions = right.call.verdict;
          if (leftOptions.cached && rightOptions.cached) continue;
          const reason = await this.coRendered(left, right);
          if (!reason) continue;
          const enabled = await this.sharedEnabled(left, right, gated);
          if (enabled === false) continue;
          const conditions = [
            ...new Set([
              ...(left.reachability ? [left.reachability] : []),
              ...(right.reachability ? [right.reachability] : []),
              ...leftOptions.conditions,
              ...rightOptions.conditions,
              ...(enabled === true ? [] : [enabled]),
            ]),
          ];
          if (conditions.length === 0) {
            unconditional.add(left).add(right);
            reasons.add(reason);
          } else {
            if (!conditional || conditions.length < conditional.conditions.length)
              conditional = { sites: [left, right], conditions, reason };
            for (const site of [left, right]) {
              const prior = additional.get(site);
              if (!prior || conditions.length < prior.length) additional.set(site, conditions);
            }
          }
        }
      }
      if (unconditional.size) {
        this.reportGroup(
          group.calls,
          [...unconditional],
          [...reasons],
          [],
          [...additional].filter(([site]) => !unconditional.has(site)),
        );
      } else if (conditional) {
        this.reportGroup(
          group.calls,
          conditional.sites,
          [conditional.reason],
          conditional.conditions,
        );
      }
    }
  }

  /** Even a caller with server/immediate disabled can install the shared entry. */
  private async sharedEnabled(left: KnownSite, right: KnownSite, gated: KnownSite[]) {
    const enabled = left.call.verdict.enabled;
    if (enabled === false || right.call.verdict.enabled === false) return false;
    if (left.call === right.call && gated.every((site) => site.call === left.call)) return enabled;
    for (const candidate of gated) {
      if (left.call === right.call && candidate.call === left.call) continue;
      if (
        candidate === left ||
        candidate === right ||
        ((await this.coRendered(left, candidate)) && (await this.coRendered(right, candidate)))
      )
        return false;
    }
    return enabled;
  }

  private groupFix(calls: KnownCall[], location: (path: string, at: SourceRange) => string) {
    const cached = calls.filter((call) => call.verdict.cached);
    const reference =
      cached.map((call) => call.verdict.cacheReference).find(Boolean) ?? "sharedSsrCachedData";
    const introduction = cached.length
      ? `Reuse the existing getCachedData implementation as ${reference}: export/import that same function binding wherever needed. Preserve existing cache properties; if a callback is inline, extract it to this binding and replace its value without adding another property.`
      : `Define and export one shared binding, const ${reference} = ${CACHE_FIX}; import it wherever needed.`;
    const fixes = calls
      .filter((call) => {
        const verdict = call.verdict;
        return !verdict.cached || verdict.cacheReference !== reference || !verdict.defer;
      })
      .map((call) => {
        const verdict = call.verdict;
        const at = this.ctx.helpers.rangeFromOffsets(
          call.file.path,
          call.file.text,
          call.node.start,
          call.node.end,
        );
        const fix = verdict.cached
          ? `${verdict.cacheReference === reference ? "Keep getCachedData unchanged" : `Replace the existing getCachedData value with ${reference} (do not add another property)`}${verdict.defer ? "." : ` and set dedupe to 'defer' on the server only${call.factory?.param ? ` (use ${call.factory.param}.dedupe ?? 'defer' in the factory)` : ""}.`}`
          : fixFor(call, verdict.defer, reference);
        return `${location(call.file.displayPath, at)}: ${fix}`;
      });
    return `${introduction} Apply consistent options to every same-key definition: ${fixes.join(" ")} Use the same getCachedData function reference for all definitions sharing this key, preserving Nuxt's option consistency contract.`;
  }

  private reportGroup(
    calls: KnownCall[],
    sites: KnownSite[],
    reasons: string[],
    conditions: string[],
    additional: Array<[KnownSite, string[]]> = [],
  ) {
    sites.sort(
      (a, b) =>
        ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) ||
        a.file.displayPath.localeCompare(b.file.displayPath) ||
        a.node.start - b.node.start,
    );
    const participating = sites.map((site) => site.call);
    const uncached = participating.filter((call) => !call.verdict.cached);
    const primary = uncached.find((call) => call.composable) ?? uncached[0];
    const defer = participating.every((call) => call.verdict.defer);
    const seen = new Set<string>();
    const firstAtLocation = (site: CallSite) => {
      const id = siteLocation(site);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    };
    sites = sites.filter(firstAtLocation);
    additional = additional.filter(([site]) => firstAtLocation(site));
    const name = primary.composable ? `${primary.composable}()` : `${primary.callee}()`;
    const when = conditions.length ? ` when ${conditions.join(" and ")}` : "";
    const extra = additional.length
      ? ` Additional callers may also fetch when their conditions hold: ${additional
          .slice(0, 4)
          .map(
            ([site, gates]) =>
              `${site.file.displayPath} (${site.label}) when ${gates.join(" and ")}`,
          )
          .join("; ")}.`
      : "";
    const where = sites
      .slice(0, 4)
      .map((site) => `${site.file.displayPath} (${site.label})`)
      .join(", ");
    const more = sites.length > 4 ? ` and ${sites.length - 4} more` : "";
    const mechanism = defer
      ? "dedupe: 'defer' only shares a request that is still in flight, so a caller that runs after the first request finished fetches again"
      : "a caller that runs after the first request finished fetches again, and the default dedupe: 'cancel' aborts and restarts a request that is still in flight";
    const text = primary.file.text;
    const range = this.ctx.helpers.rangeFromOffsets(
      primary.file.path,
      text,
      primary.node.start,
      primary.node.end,
    );
    const rangeOf = (site: CallSite) =>
      this.ctx.helpers.rangeFromOffsets(
        site.file.path,
        site.file.text,
        site.node.start,
        site.node.end,
      );
    const location = (path: string, at: SourceRange) => `${path}:${at.line}:${at.column}`;
    this.ctx.report(
      diagnostics.NUXT0095({
        why: `${name} ${conditions.length ? "can fetch" : "fetches"} ${primary.keyLabel}, and ${sites.length} callers can run during the same server render: ${where}${more}. During SSR, Nuxt's default getCachedData returns payload data only while hydrating in the browser, so ${mechanism}. The callers can refetch during the render${when}.${extra}`,
        fix: calls.length === 1 ? fixFor(primary, defer) : this.groupFix(calls, location),
        sources: [
          location(primary.file.displayPath, range),
          ...sites
            .slice(0, MAX_RELATED)
            .map((site) => location(site.file.displayPath, rangeOf(site))),
        ],
      }),
      {
        ruleId: RULE_ID,
        severity: this.ctx.severity,
        category: "fetching",
        file: primary.file.path,
        range,
        confidence: conditions.length ? "heuristic-medium" : "heuristic-high",
        related: sites.slice(0, MAX_RELATED).map((site) => ({
          file: site.file.path,
          range: rangeOf(site),
          message: `Calls ${site.call.composable ?? site.call.callee}() during SSR (${site.label})`,
        })),
        evidence: [
          {
            kind: "ast",
            file: primary.file.path,
            range,
            summary: `${primary.callee}() ${conditions.length ? "may fetch during SSR" : "fetches during SSR"} without getCachedData${primary.verdict.defer ? "" : " or dedupe: 'defer'"}, with a key that does not change between calls.`,
          },
          ...reasons.slice(0, 4).map((reason): DiagnosticEvidence => ({
            kind: "graph",
            summary: `Same server render: ${reason}.${when ? ` Refetching is possible${when}.` : ""}`,
          })),
        ],
      },
    );
  }
}

const ROLE_ORDER: Role[] = ["plugin", "middleware", "app", "layout", "page", "component"];

function isKnownCall(call: FetchCall): call is KnownCall {
  return call.verdict !== "unknown";
}

function isKnownSite(site: CallSite): site is KnownSite {
  return isKnownCall(site.call);
}

function fixFor(call: FetchCall, defer: boolean, cache = CACHE_FIX): string {
  const options = defer ? `getCachedData: ${cache}` : `dedupe: 'defer' and getCachedData: ${cache}`;
  const factory = call.factory;
  if (isFunctionNode(factory?.options)) {
    const param = factory.param ?? "defaults";
    return `Add ${defer ? "" : `dedupe: ${param}.dedupe ?? 'defer' and `}getCachedData: ${param}.getCachedData ?? (${cache}) to the server options this ${call.callee} factory returns${factory.param ? "" : ` (name its first parameter ${param})`}. Options a factory function returns override the caller's, so the ?? fallbacks keep caller overrides. Callers in one render then share the first request and its result; refresh() still fetches because its cause is not 'initial'.`;
  }
  return `Pass ${options} on the server only, for example \`...(import.meta.server && { ${defer ? "" : "dedupe: 'defer', "}getCachedData: ${cache} })\`. Callers in one render then share the first request and its result, and refresh() still fetches because its cause is not 'initial'. Keeping it off the client preserves Nuxt's default caching after hydration.`;
}

function siteLabel(app: AppFile, inlineMiddleware: boolean) {
  if (inlineMiddleware) return "inline page middleware";
  if (app.role === "middleware") return app.global ? "global route middleware" : "route middleware";
  if (app.role === "app") return "app.vue";
  return app.role;
}

function siteLocation(site: CallSite) {
  return `${site.file.path}:${site.node.start}`;
}

// Mirrors resolveComponentNameSegments in Nuxt's component scanner: a file name that repeats its
// directory prefix drops the duplicate, so components/viewer/ViewerFolder.vue is ViewerFolder.
function componentNameSegments(fileName: string, prefixParts: string[]): string[] {
  const fileNameParts = splitByCase(fileName);
  const content = fileNameParts.join("/").toLowerCase();
  const nameParts = [...prefixParts];
  const matched: string[] = [];
  for (let index = prefixParts.length - 1; index >= 0; index--) {
    const part = prefixParts[index];
    matched.unshift(part.toLowerCase());
    const suffix = matched.join("/");
    if (
      content === suffix ||
      content.startsWith(`${suffix}/`) ||
      (part.toLowerCase() === content && prefixParts[index + 1] === part)
    )
      nameParts.length = index;
  }
  return [...nameParts, ...fileNameParts];
}

function splitByCase(value: string): string[] {
  return value
    .split(/[-_/.]+/)
    .flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? []);
}

function canInferComponentNames(ctx: RuleContext) {
  const nuxt = ctx.project.nuxt;
  return !nuxt?.manifest?.componentRegistrationStatus && !nuxt?.components.size;
}

function upperFirst(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function tagComponentName(tag: string) {
  return tag
    .split("-")
    .map(upperFirst)
    .join("")
    .replace(/^Lazy(?=[A-Z])/, "");
}

function mentions(names: string[]) {
  const escaped = [...new Set(names)].map((name) => name.replace(/[$]/g, "\\$&"));
  return new RegExp(`\\b(?:${escaped.join("|")})\\b`);
}

function layoutName(path: string) {
  return path
    .split("/")
    .map((part) => part.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase())
    .join("-");
}

interface OptionValue {
  node: Node;
  text: string;
}

const TRACKED_OPTIONS = new Set(["server", "immediate", "enabled", "getCachedData", "dedupe"]);

function optionVerdict(
  text: string,
  options: Node | null,
  factory: Factory | undefined,
): OptionVerdict | "unknown" {
  const own = readOptions(text, options);
  if (!own) return "unknown";
  const factoryOptions = unwrap(factory?.options);
  if (!factory || !factoryOptions) return classifyOptions(own);
  const overrides = isFunctionNode(factoryOptions);
  const objects: Array<Node | null> | null = overrides
    ? serverReturns(factoryOptions)
    : [factoryOptions];
  if (!objects) return "unknown";
  let verdict: OptionVerdict | undefined;
  for (const object of objects.length ? objects : [null]) {
    const defaults = readOptions(factory.text, object);
    if (!defaults) return "unknown";
    const layers = overrides ? [own, defaults] : [defaults, own];
    const effective = new Map<string, OptionValue>();
    for (const layer of layers) {
      for (const [key, option] of layer) {
        if (factory.kind === "asyncData" && isUndefined(option.node)) continue;
        effective.set(key, option);
      }
    }
    const immediateOverride =
      factory.kind === "asyncData" && overrides ? defaults.get("immediate") : undefined;
    const result = classifyOptions(effective, immediateOverride);
    if (verdict && JSON.stringify(verdict) !== JSON.stringify(result)) return "unknown";
    verdict = result;
  }
  return verdict ?? "unknown";
}

function readOptions(text: string, node: Node | null): Map<string, OptionValue> | null {
  const result = new Map<string, OptionValue>();
  if (!node || isUndefined(node)) return result;
  if (node.type !== "ObjectExpression") return null;
  for (const item of node.properties) {
    if (item.type === "SpreadElement") {
      const spread = unwrap(item.argument);
      if (spread.type !== "LogicalExpression" || spread.operator !== "&&") return null;
      const guard = guardOf(spread.left);
      if (guard === "client") continue;
      if (guard !== "server") return null;
      const nested = readOptions(text, unwrap(spread.right));
      if (!nested) return null;
      for (const [key, value] of nested) result.set(key, value);
    } else {
      const key = keyName(item);
      if (key === null) return null;
      if (TRACKED_OPTIONS.has(key)) {
        if (item.kind !== "init") return null;
        result.set(key, { text, node: unwrap(item.value) });
      }
    }
  }
  return result;
}

function isUndefined(node: Node | null | undefined): boolean {
  return (
    (node?.type === "Identifier" && node.name === "undefined") ||
    (node?.type === "UnaryExpression" && node.operator === "void")
  );
}

function classifyOptions(
  options: Map<string, OptionValue>,
  immediateOverride?: OptionValue,
): OptionVerdict {
  const conditions: string[] = [];
  const server = flagValue(options.get("server"), "server");
  const immediate = flagValue(
    options.get("immediate"),
    "immediate",
    !immediateOverride || isUndefined(immediateOverride.node),
  );
  if (typeof server === "string") conditions.push(server);
  if (typeof immediate === "string") conditions.push(immediate);
  const cache = options.get("getCachedData")?.node;
  return {
    fetches: server !== false && immediate !== false,
    defer: isDeferDedupe(options.get("dedupe")?.node),
    cached: !!cache && !isUndefined(cache) && !(cache.type === "Literal" && cache.value === null),
    cacheReference: cache?.type === "Identifier" && !isUndefined(cache) ? cache.name : undefined,
    conditions,
    enabled: flagValue(options.get("enabled"), "enabled"),
  };
}

function flagValue(
  option: OptionValue | undefined,
  flag: "server" | "immediate" | "enabled",
  defaults = true,
) {
  if (!option || isUndefined(option.node)) return true;
  const { node, text } = option;
  if (node.type === "Literal") {
    if (node.value === null && defaults) return true;
    return flag === "immediate" ? Boolean(node.value) : node.value !== false;
  }
  if (
    node.type === "MemberExpression" ||
    (node.type === "UnaryExpression" && node.operator === "!")
  ) {
    const guard = guardOf(node);
    if (guard === "server" || guard === "client") return guard === "server";
  }
  const label = flag === "enabled" ? "the shared entry's enabled" : flag;
  return `${label} (${text.slice(node.start, node.end)}) is ${flag === "immediate" ? "true" : "not false"}`;
}

function isDeferDedupe(node: Node | null | undefined): boolean {
  const value = unwrap(node);
  if (staticString(value) === "defer") return true;
  return (
    value?.type === "LogicalExpression" &&
    (value.operator === "??" || value.operator === "||") &&
    staticString(value.right) === "defer"
  );
}

/** Object literals a factory function returns on the server; null when one is not a literal. */
function serverReturns(fn: FunctionNode): Array<ObjectNode | null> | null {
  const body = unwrap(fn.body);
  if (body?.type !== "BlockStatement") return body?.type === "ObjectExpression" ? [body] : null;
  const objects: Array<ObjectNode | null> = [];
  const unresolved: Node[] = [];
  walkServer(guardOf, body.body, (node) => {
    if (node.type === "IfStatement" && guardOf(node.test) === "mixed") unresolved.push(node);
    if (node.type !== "ReturnStatement") return;
    const value = unwrap(node.argument);
    if (!value || isUndefined(value)) objects.push(null);
    else if (value.type === "ObjectExpression") objects.push(value);
    else unresolved.push(value);
  });
  if (completions(body, guardOf).has("normal")) objects.push(null);
  return unresolved.length ? null : objects;
}

/** A factory whose server options never add a key or key-shaping option of their own. */
function factoryKeepsKey(factory: Factory): boolean {
  const options = unwrap(factory.options);
  if (!options) return true;
  const objects =
    options.type === "ObjectExpression"
      ? [options]
      : isFunctionNode(options)
        ? (serverReturns(options) ?? [])
        : [];
  return objects.every(
    (object) => !["key", ...FETCH_KEY_OPTIONS].some((name) => property(object, name)),
  );
}

type Guard = "client" | "server" | "mixed" | null;
type GuardReader = (test: Node | null | undefined) => Guard;

function runtimeFlag(node: Node): boolean | undefined {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  const { object } = node;
  const importMeta =
    object.type === "MetaProperty" &&
    object.meta.name === "import" &&
    object.property.name === "meta";
  const globalProcess =
    object.type === "Identifier" && object.name === "process" && !resolveLexicalBinding(object);
  if (!importMeta && !globalProcess) return undefined;
  const name = propertyIdentifier(node);
  if (name === "server") return true;
  if (name === "client" || name === "browser") return false;
  return undefined;
}

function guardOf(test: Node | null | undefined, args?: Map<Node, boolean>): Guard {
  const node = unwrap(test);
  if (!node) return null;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = guardOf(node.argument, args);
    return inner === "client" ? "server" : inner === "server" ? "client" : inner;
  }
  const value =
    node.type === "Literal" && typeof node.value === "boolean"
      ? node.value
      : args?.size && node.type === "Identifier"
        ? argumentValue(args, node)
        : runtimeFlag(node);
  if (typeof value === "boolean") return value ? "server" : "client";
  return scriptNodesOfType(node, "MemberExpression").some(
    (member) => runtimeFlag(member) !== undefined,
  )
    ? "mixed"
    : null;
}

function argumentValue(args: Map<Node, boolean>, identifier: NodeOf<"Identifier">) {
  const binding = resolveLexicalBinding(identifier);
  return binding ? args.get(binding) : undefined;
}

function writtenNames(fn: FunctionNode): Set<string> {
  const written = new Set<string>();
  for (const node of scriptNodesOfType(
    fn,
    "AssignmentExpression",
    "UpdateExpression",
    "VariableDeclaration",
    "ForInStatement",
    "ForOfStatement",
  )) {
    if (node.type === "VariableDeclaration") {
      if (node.kind === "var")
        for (const declaration of node.declarations)
          if (declaration.init) for (const name of patternNames(declaration.id)) written.add(name);
      continue;
    }
    const target = node.type === "UpdateExpression" ? node.argument : node.left;
    if (target.type === "VariableDeclaration") {
      if (target.kind === "var")
        for (const declaration of target.declarations)
          for (const name of patternNames(declaration.id)) written.add(name);
    } else {
      for (const name of patternNames(target)) written.add(name);
    }
  }
  return written;
}

function booleanArguments(composable: Composable, args: readonly Node[]): Map<Node, boolean> {
  const known = new Map<Node, boolean>();
  const params = composable.fn.params;
  const first = params.at(0);
  const runtimeParams =
    first?.type === "Identifier" && first.name === "this" ? params.slice(1) : params;
  for (const [index, param] of runtimeParams.entries()) {
    const arg = unwrap(args.at(index));
    if (!arg || arg.type === "SpreadElement") break;
    if (
      param.type === "Identifier" &&
      !composable.written.has(param.name) &&
      arg.type === "Literal" &&
      typeof arg.value === "boolean"
    )
      known.set(param, arg.value);
  }
  return known;
}

/** What `walkServer` visits: a node, a statement or element list, or nothing. */
type Walkable = Node | readonly unknown[] | null | undefined;

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function withBranch(branches: Branches, node: Node, side: boolean | number[]): Branches {
  return new Map<Node, boolean | number[]>([...branches, [node, side]]);
}

/**
 * Visits nodes that run when the body runs during SSR. Nested functions run later or not at all,
 * and branches behind a client or mixed import.meta guard may not run on the server.
 */
function walkServer(
  readGuard: GuardReader,
  node: Walkable,
  visit: (node: Node, branches: Branches, certain: boolean) => void,
  branches: Branches = new Map(),
  certain = true,
) {
  if (!node) return;
  if (isList(node)) {
    for (const item of node) {
      const statement = isNode(item) ? item : null;
      walkServer(readGuard, statement, visit, branches, certain);
      const outcomes = completions(statement, readGuard);
      if (!outcomes.has("normal")) return;
      certain &&= outcomes.size === 1;
      if (statement?.type === "SwitchStatement") {
        const continuing = switchPaths(statement, readGuard).continuing;
        if (!continuing.length) return;
        branches = withBranch(branches, statement, continuing);
      }
      if (
        statement?.type === "IfStatement" &&
        !statement.alternate &&
        alwaysExits(statement.consequent)
      ) {
        const guard = readGuard(statement.test);
        if (guard === "mixed") return;
      }
    }
    return;
  }
  if (isFunctionNode(node) || node.type === "ClassBody") return;
  if (node.type.startsWith("TS") && !TS_EXPRESSIONS.has(node.type)) return;
  visit(node, branches, certain);
  const into = (child: Walkable, reachable = certain, path = branches) =>
    walkServer(readGuard, child, visit, path, reachable);
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    const guard = readGuard(node.test);
    into(node.test);
    if (guard !== "client" && guard !== "mixed")
      into(node.consequent, certain && guard === "server", withBranch(branches, node, true));
    if (guard !== "server" && guard !== "mixed")
      into(node.alternate, certain && guard === "client", withBranch(branches, node, false));
    return;
  }
  if (node.type === "SwitchStatement") {
    into(node.discriminant);
    const { entries } = switchPaths(node, readGuard);
    node.cases.forEach((item, index) => {
      into(item.consequent, false, withBranch(branches, node, entries[index]));
    });
    return;
  }
  if (node.type === "LogicalExpression") {
    const guard = readGuard(node.left);
    into(node.left);
    const rightRuns =
      (node.operator === "&&" && guard === "server") ||
      (node.operator === "||" && guard === "client");
    if (rightRuns || guard === null) into(node.right, certain && rightRuns);
    return;
  }
  if (UNCERTAIN_STATEMENTS.has(node.type)) certain = false;
  for (const key of Object.keys(node)) {
    if (key === "__doctorParent" || key === "parent" || key === "typeAnnotation") continue;
    const value: unknown = Reflect.get(node, key);
    if (isList(value) || isNode(value)) into(value);
  }
}

const TS_EXPRESSIONS: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

/** Possible switch entry labels for each body and for code after the switch. */
function switchPaths(
  node: NodeOf<"SwitchStatement">,
  readGuard: GuardReader,
): { entries: number[][]; continuing: number[] } {
  const entries: number[][] = [];
  const continuing: number[] = node.cases.some((item) => !item.test) ? [] : [-1];
  let active: number[] = [];
  node.cases.forEach((item, index) => {
    active = [...active, index];
    entries.push(active);
    const outcomes = completions(item.consequent, readGuard);
    if (outcomes.has("break")) continuing.push(...active);
    if (!outcomes.has("normal")) active = [];
  });
  return { entries, continuing: [...continuing, ...active] };
}

type Completion = "normal" | "break" | "exit";
const UNCERTAIN_STATEMENTS: ReadonlySet<string> = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
  "TryStatement",
  "LabeledStatement",
]);

/** Possible ways a statement finishes; nested switches consume their own breaks. */
function completions(node: Walkable, readGuard: GuardReader): Set<Completion> {
  if (!node) return new Set(["normal"]);
  if (isList(node)) {
    const result = new Set<Completion>(["normal"]);
    for (const item of node) {
      if (!result.delete("normal")) break;
      for (const outcome of completions(isNode(item) ? item : null, readGuard)) result.add(outcome);
    }
    return result;
  }
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return new Set(["exit"]);
  if (node.type === "BreakStatement" && !node.label) return new Set(["break"]);
  if (node.type === "BlockStatement") return completions(node.body, readGuard);
  if (node.type === "IfStatement") {
    const guard = readGuard(node.test);
    if (guard === "server") return completions(node.consequent, readGuard);
    if (guard === "client") return completions(node.alternate, readGuard);
    return new Set([
      ...completions(node.consequent, readGuard),
      ...completions(node.alternate, readGuard),
    ]);
  }
  if (node.type === "SwitchStatement") {
    const result = new Set<Completion>();
    if (!node.cases.some((item) => !item.test)) result.add("normal");
    let following = new Set<Completion>(["normal"]);
    for (const item of [...node.cases].reverse()) {
      const outcomes = completions(item.consequent, readGuard);
      if (outcomes.delete("normal")) for (const outcome of following) outcomes.add(outcome);
      following = outcomes;
      for (const outcome of outcomes) result.add(outcome === "break" ? "normal" : outcome);
    }
    return result;
  }
  return UNCERTAIN_STATEMENTS.has(node.type) ? new Set(["normal", "exit"]) : new Set(["normal"]);
}

function alwaysExits(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysExits);
  if (node.type === "IfStatement")
    return alwaysExits(node.consequent) && alwaysExits(node.alternate);
  return false;
}

/** Whether a key or URL expression evaluates to the same value on every call of the composable. */
function isConstant(node: Node | null | undefined, file: SourceFile, locals: Set<string>): boolean {
  const value = unwrap(node);
  if (!value) return false;
  switch (value.type) {
    case "Literal":
      return true;
    case "TemplateLiteral":
      return value.expressions.every((item) => isConstant(item, file, locals));
    case "BinaryExpression":
      return isConstant(value.left, file, locals) && isConstant(value.right, file, locals);
    case "MemberExpression":
      return (
        isConstant(value.object, file, locals) &&
        (!value.computed || isConstant(value.property, file, locals))
      );
    case "Identifier": {
      if (locals.has(value.name)) return false;
      if (file.imports.has(value.name)) return true;
      const binding = file.moduleBindings.get(value.name);
      if (!binding) return !file.shadowed.has(value.name);
      const init = unwrap(binding.init);
      return (
        binding.constant &&
        init !== null &&
        ["Literal", "TemplateLiteral", "ObjectExpression", "ArrayExpression"].includes(init.type)
      );
    }
    case "ObjectExpression":
      return value.properties.every(
        (item) =>
          item.type === "Property" && !item.computed && isConstant(item.value, file, locals),
      );
    default:
      return false;
  }
}

function functionLocals(fn: FunctionNode): Set<string> {
  const names = new Set<string>();
  walk(fn, (node) => {
    if (isFunctionNode(node))
      for (const param of node.params) for (const name of patternNames(param)) names.add(name);
    if (node.type === "VariableDeclarator")
      for (const name of patternNames(node.id)) names.add(name);
  });
  return names;
}

/** The name a property key spells; null for a computed key that is not a static string. */
function keyName(item: NodeOf<"Property">): string | null {
  if (item.computed) return staticString(item.key);
  const { key } = item;
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" ? String(key.value) : null;
}

/** The value of the last `name` property in an object literal; a getter or setter gives itself. */
function property(object: Node | null | undefined, name: string): Node | null {
  if (object?.type !== "ObjectExpression") return null;
  let found: Node | null = null;
  for (const item of object.properties) {
    if (item.type !== "Property") continue;
    if (keyName(item) === name) found = item.kind === "init" ? item.value : item;
  }
  return found;
}

function staticString(node: Node | null | undefined): string | null {
  const value = unwrap(node);
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type === "TemplateLiteral" && value.expressions.length === 0)
    return value.quasis.at(0)?.value.cooked ?? null;
  return null;
}

/** The identifier a call names, through type syntax, parentheses and awaits; `a.b()` has none. */
function calleeName(call: CallNode): string | null {
  const callee = unwrap(call.callee);
  return callee.type === "Identifier" ? callee.name : null;
}

/** Strips type syntax, parentheses, optional chains and awaits. */
function unwrap(node: Node): Node;
function unwrap(node: Node | null | undefined): Node | null;
function unwrap(node: Node | null | undefined): Node | null {
  let current = node;
  while (current) {
    switch (current.type) {
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "ParenthesizedExpression":
      case "ChainExpression":
        current = current.expression;
        break;
      case "AwaitExpression":
        current = current.argument;
        break;
      default:
        return current;
    }
  }
  return null;
}

function withoutExtension(path: string) {
  return path.replace(/\.[^./]+$/, "");
}

function insideClientOnly(file: SourceFile, offset: number) {
  return file.clientOnlyRanges.some(([start, end]) => offset >= start && offset < end);
}

/** The statements of an SFC's `<script setup>` block. */
function setupStatements(file: SourceFile): Program["body"] {
  const { setup } = file;
  if (!setup) return [];
  return file.program.body.filter(
    (statement) => statement.start >= setup.start && statement.end <= setup.end,
  );
}

/** The body of the default-exported route middleware or plugin setup function. */
function defaultExportBody(file: SourceFile, role: Role): Node | null {
  if (role !== "middleware" && role !== "plugin") return null;
  for (const statement of file.program.body) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    let value: Node | null = unwrap(statement.declaration);
    if (value.type === "Identifier") value = unwrap(file.moduleBindings.get(value.name)?.init);
    const define = role === "middleware" ? "defineNuxtRouteMiddleware" : "defineNuxtPlugin";
    if (value?.type === "CallExpression" && calleeName(value) === define)
      value = unwrap(value.arguments.at(0));
    if (role === "plugin" && value?.type === "ObjectExpression")
      value = unwrap(property(value, "setup"));
    return isFunctionNode(value) ? value.body : null;
  }
  return null;
}

/** The body of an Options API `setup()` in an SFC's default export. */
function optionsSetup(file: SourceFile): Node | null {
  for (const statement of file.program.body) {
    if (statement.type !== "ExportDefaultDeclaration") continue;
    if (file.setup && statement.start >= file.setup.start) continue;
    let value: Node | null = unwrap(statement.declaration);
    if (value.type === "CallExpression" && calleeName(value) === "defineComponent")
      value = unwrap(value.arguments.at(0));
    const setup = unwrap(property(value, "setup"));
    return isFunctionNode(setup) ? setup.body : null;
  }
  return null;
}

function parseTs(path: string, text: string): SourceFile | null {
  const program = parseScriptResult(path, text).ast;
  return program ? describe(path, text, program, false) : null;
}

const EMPTY_PROGRAM: Program = {
  type: "Program",
  start: 0,
  end: 0,
  body: [],
  sourceType: "module",
  hashbang: null,
};

async function parseVue(path: string, text: string): Promise<SourceFile> {
  const sfc = await parseSfcFile(path, text);
  const { descriptor } = sfc;
  const program = parseVueScripts(path, descriptor, text) ?? EMPTY_PROGRAM;
  const file = describe(path, text, program, true);
  const setup = descriptor.scriptSetup?.loc;
  if (setup) file.setup = { start: setup.start.offset, end: setup.end.offset };
  const visit = (node: TemplateRootNode | TemplateChildNode) => {
    if (node.type === 1 && /^(?:ClientOnly|client-only)$/.test(node.tag))
      file.clientOnlyRanges.push([node.loc.start.offset, node.loc.end.offset]);
    // Conditional template edges do not prove co-rendering; exclude their descendants too.
    if (
      node.type === 1 &&
      node.props.some((prop) => prop.type === 7 && ["if", "else-if", "else"].includes(prop.name))
    )
      file.conditionalRanges.push([node.loc.start.offset, node.loc.end.offset]);
    if (node.type === 0 || node.type === 1) for (const child of node.children) visit(child);
  };
  const template = sfc.getTemplateAst();
  if (template) visit(template);
  return file;
}

function describe(path: string, text: string, program: Program, vue: boolean): SourceFile {
  const imports = new Map<string, { source: string; imported: string }>();
  const moduleBindings = new Map<string, { init: Node | null; constant: boolean }>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        const imported =
          specifier.type === "ImportSpecifier"
            ? specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value
            : specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : "*";
        imports.set(specifier.local.name, { source: statement.source.value, imported });
      }
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id)
      moduleBindings.set(declaration.id.name, { init: declaration, constant: true });
    if (declaration?.type === "ClassDeclaration" && declaration.id)
      moduleBindings.set(declaration.id.name, { init: null, constant: true });
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = declarator.id.type === "Identifier" ? declarator.init : null;
        for (const name of patternNames(declarator.id))
          moduleBindings.set(name, { init, constant: declaration.kind === "const" });
      }
    }
  }
  const shadowed = new Set<string>();
  walk(program, (node, parent) => {
    if (parent) setParent(node, parent);
    if (isFunctionNode(node)) {
      if (node.id) shadowed.add(node.id.name);
      for (const param of node.params) for (const name of patternNames(param)) shadowed.add(name);
    }
    if (node.type === "VariableDeclarator")
      for (const name of patternNames(node.id)) shadowed.add(name);
    if (node.type === "CatchClause")
      for (const name of patternNames(node.param)) shadowed.add(name);
  });
  return {
    path,
    displayPath: path,
    text,
    program,
    vue,
    clientOnlyRanges: [],
    conditionalRanges: [],
    imports,
    moduleBindings,
    shadowed,
  };
}
