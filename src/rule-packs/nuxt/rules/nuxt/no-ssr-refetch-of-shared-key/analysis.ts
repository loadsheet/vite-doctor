import { dirname, relative, resolve } from "pathe";
import { type NuxtProjectInfo, type RuleContext } from "../../../../../core/index.js";
import {
  type Node,
  calleeIdentifierName,
  isFunctionNode,
  staticString,
  unwrapExpression,
} from "../../../../../core/ast.js";
// oxlint-disable-next-line no-restricted-imports -- walks the project tree, so the Rule declares cacheScope "none".
import { selectScanFiles } from "../../../../../core/internal/source-inventory.js";
import { exportedFunctions } from "../composable-analysis.js";
import {
  ALL,
  ASYNC_DATA_CALLS,
  type AppFile,
  type CallNode,
  type CallSite,
  type Composable,
  FACTORY_CALLS,
  FETCH_CALLS,
  FETCH_KEY_OPTIONS,
  type Factory,
  type FetchCall,
  NUXT_SOURCE_RE,
  type PageMeta,
  SCRIPT_RE,
  type SourceFile,
  type Target,
  canInferComponentNames,
  componentNameSegments,
  layoutName,
  mentions,
  siteLabel,
  splitByCase,
  tagComponentName,
  upperFirst,
} from "./model.js";
import { factoryKeepsKey, optionVerdict } from "./options.js";
import {
  type Walkable,
  booleanArguments,
  guardOf,
  walkServer,
  writtenNames,
} from "./server-walk.js";
import {
  defaultExportBody,
  functionLocals,
  insideClientOnly,
  isConstant,
  optionsSetup,
  parseTs,
  parseVue,
  property,
  setupStatements,
  SHARED_KEY_WRAPPERS,
  withoutExtension,
} from "./source.js";
import { reportSharedKeys } from "./report.js";

export class SharedKeyAnalysis {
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
    await reportSharedKeys(
      this.ctx,
      { composables: this.composables, calls: this.calls, sites: this.sites },
      (a, b) => this.coRendered(a, b),
    );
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
      const call = unwrapExpression(init, SHARED_KEY_WRAPPERS);
      if (call?.type !== "CallExpression") continue;
      const callee = calleeIdentifierName(call, SHARED_KEY_WRAPPERS);
      if (!callee || !FACTORY_CALLS.has(callee) || !this.isNuxt(file, callee)) continue;
      const options = unwrapExpression(call.arguments.at(0), SHARED_KEY_WRAPPERS);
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
    const callee = calleeIdentifierName(node, SHARED_KEY_WRAPPERS);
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
      const options = unwrapExpression(optionsNode, SHARED_KEY_WRAPPERS);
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
      const first = unwrapExpression(args.at(0), SHARED_KEY_WRAPPERS);
      if (isFunctionNode(first)) {
        optionsNode = args.at(1);
      } else {
        keyNode = args.at(0);
        if (!constant(keyNode)) return null;
        optionsNode = args.at(2);
      }
    }
    const literal = keyNode ? staticString(keyNode, SHARED_KEY_WRAPPERS) : undefined;
    const groupKey =
      literal !== undefined ? `key:${literal}` : `call:${file.path}:${node.start}:${node.end}`;
    const keyLabel = keyNode
      ? `key ${file.text.slice(keyNode.start, keyNode.end)}`
      : `with the key Nuxt generates for ${callee}() here`;
    return {
      groupKey,
      keyLabel,
      file,
      node,
      callee,
      verdict: optionVerdict(
        file.text,
        unwrapExpression(optionsNode, SHARED_KEY_WRAPPERS),
        factory,
      ),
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
        const callee = calleeIdentifierName(node, SHARED_KEY_WRAPPERS);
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
          (expression) => staticString(expression, SHARED_KEY_WRAPPERS) !== undefined,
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
      const call = unwrapExpression(
        statement.type === "ExpressionStatement" ? statement.expression : null,
        SHARED_KEY_WRAPPERS,
      );
      if (
        call?.type !== "CallExpression" ||
        calleeIdentifierName(call, SHARED_KEY_WRAPPERS) !== "definePageMeta"
      )
        continue;
      const options = unwrapExpression(call.arguments.at(0), SHARED_KEY_WRAPPERS);
      if (options?.type !== "ObjectExpression") {
        meta.layout = null;
        continue;
      }
      const layout = property(options, "layout");
      if (layout) {
        const value = unwrapExpression(layout, SHARED_KEY_WRAPPERS);
        meta.layout =
          value.type === "Literal" && value.value === false
            ? false
            : (staticString(value, SHARED_KEY_WRAPPERS) ?? null);
      } else if (options.properties.some((item) => item.type === "SpreadElement")) {
        meta.layout = null;
      }
      const middleware = unwrapExpression(property(options, "middleware"), SHARED_KEY_WRAPPERS);
      for (const item of middleware?.type === "ArrayExpression"
        ? middleware.elements
        : [middleware]) {
        const value = unwrapExpression(item, SHARED_KEY_WRAPPERS);
        if (isFunctionNode(value)) inline.push(value.body);
        const name = value ? staticString(value, SHARED_KEY_WRAPPERS) : null;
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
}
