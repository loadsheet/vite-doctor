import type { Program } from "oxc-parser";
import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import type {
  AutoImportEntry,
  NuxtProjectInfo,
  RuleContext,
  SourceRange,
  TemplateRootNode,
} from "../../../../../core/index.js";
import { parseScript } from "../../../../../core/internal/script.js";
import { analyzeScript, scopeDialect } from "../../../../../core/internal/script-scope.js";
import {
  createVueScriptForParsing,
  parseSfcFile,
  parseVueScripts,
} from "../../../../../core/internal/sfc.js";
import {
  TemplateNodeType,
  parseTemplateExpression,
  walkTemplate,
} from "../../../../../core/internal/template.js";
import { declaredNames, isNonReference } from "../nuxt-config-ast.js";
import { NUXT_APP_DIRS, toPosixPath, walkScriptLocal } from "../shared.js";
import { isFunctionNode, isNodeOf, type Node } from "../../../../../core/ast.js";
import { absolute, type Layer } from "./layers.js";
import {
  ALL_EXPORTS,
  importUses,
  moduleExports,
  templateAliases,
  type ModuleExports,
} from "./modules.js";

const SOURCE_GLOB = "**/*.{vue,ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
// Tests and stories sit in srcDir but never reach the Vue build.
const OUTSIDE_BUILD = /(?:^|\/)__tests__\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"];
// getVueHash hashes these files at each local layer root next to srcDir.
const HASHED_ROOT_FILES = new Set([
  ".nuxtrc",
  ".npmrc",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "bun.lock",
  "bun.lockb",
]);
const FOLLOW_LIMIT = 2000;

export interface Site {
  file: string;
  range?: SourceRange;
  target: string;
  how: "import" | "auto-import" | "plugin";
  /** Import specifier or auto-imported name. */
  name: string;
}

export interface Group {
  path: string;
  directory: boolean;
  layer: Layer;
  /** The layer's srcDir, which the cache key covers. */
  srcDir: string;
  shared: boolean;
  sites: Site[];
}

interface ParsedFile {
  text: string;
  /** Null for an SFC without a script. */
  program: Program | null;
  script?: { text: string; dialect: "ts" | "tsx" | "jsx" };
  template?: TemplateRootNode | null;
}

export class InputAnalysis {
  readonly groups = new Map<string, Group>();
  private readonly parsed = new Map<string, Promise<ParsedFile | null>>();
  private readonly followed = new Set<string>();
  private readonly queue: string[] = [];

  constructor(
    private readonly ctx: RuleContext,
    private readonly nuxt: NuxtProjectInfo,
    private readonly appRoot: string,
    private readonly layers: Layer[],
    private readonly sharedUnhashed: boolean,
  ) {}

  async run() {
    const autoImports = this.autoImports();
    for (const file of this.importers()) this.enqueue(file);
    for (const plugin of this.nuxt.manifest?.pluginFiles ?? []) {
      const target = this.resolveFile(absolute(this.appRoot, plugin));
      if (!target) continue;
      this.add({ file: target, target, how: "plugin", name: target });
      this.enqueue(target);
    }
    for (let file = this.queue.shift(); file !== undefined; file = this.queue.shift()) {
      const parsed = await this.parse(file);
      if (!parsed) continue;
      await this.addImports(file, parsed);
      if (autoImports.size) this.addAutoImports(file, parsed, autoImports);
    }
  }

  private enqueue(file: string) {
    if (this.followed.has(file) || this.followed.size >= FOLLOW_LIMIT) return;
    if (!/\.(?:[cm]?[jt]sx?|vue)$/.test(file)) return;
    this.followed.add(file);
    this.queue.push(file);
  }

  private add(site: Site) {
    const found = this.classify(site.target);
    if (!found) return;
    // An unhashed file importing its own group adds noise, not evidence.
    if (site.how === "plugin" || this.classify(site.file)?.path !== found.path) {
      const group = this.groups.get(found.path) ?? { ...found, sites: [] };
      group.sites.push(site);
      this.groups.set(found.path, group);
    }
    this.enqueue(site.target);
  }

  /** Script and SFC files in each hashed srcDir that can reach the Vue build. */
  private *importers(): Generator<string> {
    for (const layer of this.layers) {
      const srcDir = layer.srcDir;
      if (!srcDir) continue;
      const files = this.ctx.fs.glob(SOURCE_GLOB, { cwd: srcDir, exclude: ["**/node_modules/**"] });
      for (const file of files.map(toPosixPath).sort()) {
        const path = relative(srcDir, file);
        if (OUTSIDE_BUILD.test(path) || path.split("/").some((part) => part.startsWith(".")))
          continue;
        if (isInside(file, layer.serverDir) || isInside(file, layer.publicDir)) continue;
        if (this.owningLayer(file) !== layer) continue;
        // Seed Nuxt conventions only; other source files must be reached through imports.
        if (!isAppPath(path)) continue;
        yield file;
      }
    }
  }

  private canFollow(target: string): boolean {
    if (this.classify(target)) return true;
    const layer = this.owningLayer(target);
    return !!(
      layer?.srcDir &&
      isInside(target, layer.srcDir) &&
      !isInside(target, layer.serverDir) &&
      !isInside(target, layer.publicDir) &&
      !relative(layer.srcDir, target)
        .split("/")
        .some((part) => part.startsWith(".") || part === "node_modules")
    );
  }

  private async addImports(file: string, parsed: ParsedFile) {
    for (const use of importUses(parsed.program)) {
      const target = this.resolveSpecifier(use.specifier, file);
      if (!target) continue;
      if (!this.canFollow(target)) continue;
      if (!(await this.loadsRuntimeCode(target, use.names))) continue;
      this.enqueue(target);
      this.add({
        file,
        range: this.range(file, parsed.text, use.node),
        target,
        how: "import",
        name: use.specifier,
      });
    }
  }

  private addAutoImports(file: string, parsed: ParsedFile, autoImports: Map<string, string>) {
    const wanted = new Map([...autoImports].filter(([name]) => parsed.text.includes(name)));
    if (!wanted.size || !parsed.script) return;
    const scope = analyzeScript(parsed.script.text, parsed.script.dialect);
    // Without scope analysis a local binding could shadow the name, so stay silent.
    if (!scope) return;
    for (const reference of scope.scopeManager.globalScope?.through ?? []) {
      const name = reference.identifier.name;
      const target = wanted.get(name);
      if (target === undefined || !reference.isValueReference) continue;
      this.addAutoImport(file, parsed.text, name, target, reference.identifier.range);
    }
    if (!parsed.template) return;
    const declared = new Set(
      (scope.scopeManager.globalScope?.childScopes ?? []).flatMap((child) =>
        child.variables.map((variable) => variable.name),
      ),
    );
    const aliases = templateAliases(parsed.template);
    walkTemplate(parsed.template, (node) => {
      const expression =
        node.type === TemplateNodeType.INTERPOLATION
          ? node.content
          : node.type === TemplateNodeType.DIRECTIVE
            ? node.exp
            : undefined;
      const root = expression ? parseTemplateExpression(expression) : null;
      if (!root) return;
      const locals = new Set<string>();
      walkScriptLocal(root, (child) => {
        if (isFunctionNode(child)) for (const name of declaredNames(child)) locals.add(name);
      });
      walkScriptLocal(root, (child) => {
        if (child.type !== "Identifier" || isNonReference(child)) return;
        const target = wanted.get(child.name);
        if (target === undefined) return;
        if (declared.has(child.name) || aliases.has(child.name) || locals.has(child.name)) return;
        this.addAutoImport(file, parsed.text, child.name, target, [child.start, child.end]);
      });
    });
  }

  private addAutoImport(
    file: string,
    text: string,
    name: string,
    target: string,
    [start, end]: readonly [number, number],
  ) {
    this.enqueue(target);
    this.add({
      file,
      range: this.ctx.helpers.rangeFromOffsets(file, text, start, end),
      target,
      how: "auto-import",
      name,
    });
  }

  /** Selected local auto-import sources, including hashed files with unhashed dependencies. */
  private autoImports(): Map<string, string> {
    const byName = new Map<string, AutoImportEntry[]>();
    for (const entry of this.nuxt.autoImportEntries ?? []) {
      if (entry.type || ("disabled" in entry && entry.disabled)) continue;
      const name = entry.as ?? entry.name;
      byName.set(name, [...(byName.get(name) ?? []), entry]);
    }
    const found = new Map<string, string>();
    for (const [name, entries] of byName) {
      // Unimport selects the last highest-priority value; types occupy a separate space.
      const selected = entries.reduce((best, entry) =>
        (entry.priority ?? 1) >= (best.priority ?? 1) ? entry : best,
      );
      const target = this.autoImportTarget(selected.from);
      if (target) found.set(name, target);
    }
    return found;
  }

  private autoImportTarget(from: string): string | undefined {
    // Modules may register sources through an alias such as ~~/lib instead of a path.
    const target = isAbsolute(from)
      ? this.resolveFile(from)
      : this.resolveSpecifier(from, join(this.appRoot, "nuxt.config.ts"));
    return target && this.canFollow(target) ? target : undefined;
  }

  /**
   * The group an unhashed local file belongs to, or null when the cache key covers it or Doctor
   * cannot tell: node_modules, generated files, srcDir, serverDir and public are all skipped.
   */
  classify(file: string): Omit<Group, "sites"> | null {
    if (file.includes("/node_modules/")) return null;
    const layer = this.owningLayer(file);
    const srcDir = layer?.srcDir;
    if (!layer || !srcDir) return null;
    if (this.layers.some((other) => other.srcDir && isInside(file, other.srcDir))) return null;
    if (isInside(file, layer.serverDir) || isInside(file, layer.publicDir)) return null;
    const path = relative(layer.root, file);
    if (path.split("/").some((part) => part.startsWith("."))) return null;
    if (HASHED_ROOT_FILES.has(path) || path.startsWith("nuxt.config.")) return null;
    if (isInside(file, layer.sharedDir)) {
      return this.sharedUnhashed
        ? { path: layer.sharedDir, directory: true, layer, srcDir, shared: true }
        : null;
    }
    const [top, ...rest] = path.split("/");
    return rest.length
      ? { path: join(layer.root, top), directory: true, layer, srcDir, shared: false }
      : { path: file, directory: false, layer, srcDir, shared: false };
  }

  private owningLayer(file: string): Layer | undefined {
    return this.layers
      .filter((layer) => isInside(file, layer.root))
      .sort((a, b) => b.root.length - a.root.length)[0];
  }

  private resolveSpecifier(specifier: string, importer: string): string | undefined {
    const bare = specifier.split("?")[0];
    if (bare.startsWith("./") || bare.startsWith("../"))
      return this.resolveFile(resolve(dirname(importer), bare));
    const layer = this.owningLayer(importer);
    const aliases = this.aliasesFor(layer);
    const alias = Object.keys(aliases)
      .filter((key) => bare === key || bare.startsWith(`${key}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!alias) return;
    const base = aliases[alias];
    if (!isAbsolute(base)) return;
    return this.resolveFile(resolve(base, bare.slice(alias.length + 1)));
  }

  private aliasesFor(layer: Layer | undefined): Record<string, string> {
    const root = this.layers[0];
    const aliases: Record<string, string> = {
      "~~": this.appRoot,
      "@@": this.appRoot,
      "~": root.srcDir ?? this.appRoot,
      "@": root.srcDir ?? this.appRoot,
      "#shared": root.sharedDir,
      ...this.nuxt.manifest?.aliases,
    };
    // Nuxt 4 points a local layer's own ~ and ~~ aliases at that layer.
    if (layer && layer !== root && layer.srcDir && this.nuxt.localLayerAliases !== false) {
      Object.assign(aliases, {
        "~~": layer.root,
        "@@": layer.root,
        "~": layer.srcDir,
        "@": layer.srcDir,
      });
    }
    return Object.fromEntries(
      Object.entries(aliases).map(([key, value]) => [
        key.replace(/\/$/, ""),
        toPosixPath(value).replace(/\/$/, ""),
      ]),
    );
  }

  private resolveFile(path: string): string | undefined {
    const file = toPosixPath(path);
    const isFile = (candidate: string) => this.ctx.fs.stat(candidate)?.isFile() === true;
    if (isFile(file)) return file;
    for (const extension of RESOLVE_EXTENSIONS)
      if (isFile(file + extension)) return file + extension;
    const typescript = file.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
    if (typescript !== file && isFile(typescript)) return typescript;
    if (this.ctx.fs.stat(file)?.isDirectory()) {
      for (const extension of RESOLVE_EXTENSIONS) {
        if (isFile(`${file}/index${extension}`)) return `${file}/index${extension}`;
      }
    }
  }

  /** Whether an import of `names` from `target` puts runtime code in the bundle. */
  private async loadsRuntimeCode(target: string, names: Set<string> | null): Promise<boolean> {
    if (DECLARATION_FILE.test(target)) return false;
    if (!names) return true;
    if (!SCRIPT_FILE.test(target)) return true;
    const exports = await this.exportsOf(target);
    if (!exports || exports.opaque) return true;
    if (names.has(ALL_EXPORTS)) return exports.values.size > 0;
    return [...names].some((name) => exports.values.has(name));
  }

  private async exportsOf(
    file: string,
    visiting = new Set<string>(),
  ): Promise<ModuleExports | null> {
    if (visiting.has(file) || visiting.size >= 100) return null;
    const parsed = await this.parse(file);
    if (!parsed) return null;
    const next = new Set(visiting).add(file);
    return moduleExports(parsed.program, async (specifier) => {
      const target = this.resolveSpecifier(specifier, file);
      return target ? this.exportsOf(target, next) : null;
    });
  }

  private parse(file: string): Promise<ParsedFile | null> {
    let parsed = this.parsed.get(file);
    if (!parsed) {
      parsed = parseFile(this.ctx, file);
      this.parsed.set(file, parsed);
    }
    return parsed;
  }

  private range(file: string, text: string, node: Node): SourceRange {
    return this.ctx.helpers.rangeFromOffsets(file, text, node.start, node.end);
  }
}

async function parseFile(ctx: RuleContext, file: string): Promise<ParsedFile | null> {
  const text = ctx.fs.readText(file);
  if (text === undefined) return null;
  if (file.endsWith(".vue")) {
    const sfc = await parseSfcFile(file, text);
    const script = createVueScriptForParsing(sfc.descriptor, text);
    return {
      text,
      program: parseVueScripts(file, sfc.descriptor, text),
      script: {
        text: script.text,
        dialect: script.lang === "jsx" || script.lang === "tsx" ? "tsx" : "ts",
      },
      template: sfc.getTemplateAst(),
    };
  }
  if (!SCRIPT_FILE.test(file)) return null;
  const program = parseScript(file, text);
  if (!isNodeOf(program, "Program")) return null;
  return { text, program, script: { text, dialect: scopeDialect(file) } };
}

function isAppPath(path: string): boolean {
  const [top, ...rest] = path.split("/");
  if (rest.length) {
    if (!NUXT_APP_DIRS.has(top)) return false;
    if (["plugins", "composables", "utils", "middleware"].includes(top)) return rest.length === 1;
    return path.endsWith(".vue");
  }
  return /^(?:app|error)\.vue$|^app\.config\.[cm]?[jt]s$/.test(path);
}

function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}
