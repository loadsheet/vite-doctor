import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import type { ModuleExportName, Program, VariableDeclarator } from "oxc-parser";
import { isNodeOf, type NodeOf } from "../../../../core/ast.js";
import { parseScript } from "../../../../core/internal/script.js";

export const scriptExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export function displayPath(ctx: RuleContext, file: string): string {
  return relative(ctx.project.root, file);
}

export interface ParsedModule {
  path: string;
  text: string;
  program: Program;
  consts: Map<string, VariableDeclarator>;
  functions: Map<string, NodeOf<"FunctionDeclaration">>;
  imports: Map<string, { source: string; imported: string }>;
  exports: Map<string, ModuleExport>;
  starExports: string[];
}

/** A name a module exports: a local binding, or a binding re-exported from `source`. */
type ModuleExport = { local: string } | { source: string; imported: string };

export class ModuleReader {
  private readonly modules = new Map<string, ParsedModule | null>();
  readonly ctx: RuleContext;
  private readonly files: ReadonlySet<string>;
  constructor(ctx: RuleContext, files: ReadonlySet<string>) {
    this.ctx = ctx;
    this.files = files;
  }

  read(path: string): ParsedModule | null {
    if (!this.files.has(path)) return null;
    const cached = this.modules.get(path);
    if (cached !== undefined) return cached;
    this.modules.set(path, null);
    const text = this.ctx.fs.readText(path);
    const program = text === undefined ? null : parseScript(path, text);
    const module =
      text !== undefined && isNodeOf(program, "Program")
        ? describeModule(path, text, program)
        : null;
    this.modules.set(path, module);
    return module;
  }

  resolveImport(from: string, source: string): string | undefined {
    if (source.startsWith(".")) return this.firstFile(resolve(dirname(from), source));
    const owner = (this.ctx.project.workspacePackages ?? [])
      .flatMap(({ name, root }) =>
        name && (source === name || source.startsWith(`${name}/`)) ? [{ name, root }] : [],
      )
      .sort((left, right) => right.name.length - left.name.length)
      .at(0);
    if (!owner) return undefined;
    const packageRoot = resolve(this.ctx.project.root, owner.root);
    const subpath = `.${source.slice(owner.name.length)}`;
    const manifest: unknown = this.ctx.fs.readJson(resolve(packageRoot, "package.json"));
    const targets = exportTargets(
      manifest && typeof manifest === "object" && "exports" in manifest
        ? manifest.exports
        : undefined,
      subpath,
    );
    if (subpath === ".") targets.push("./src/index.ts");
    else targets.push(`./src/${subpath.slice(2)}`);
    for (const target of targets) {
      const clean = target.replace(/^\.\//, "");
      const source = clean.replace(/^dist\//, "src/").replace(/(?:\.d)?\.[cm]?[jt]s$/, "");
      const file =
        this.firstFile(resolve(packageRoot, source)) ?? this.firstFile(resolve(packageRoot, clean));
      if (file) return file;
    }
    return undefined;
  }

  private firstFile(base: string): string | undefined {
    const stripped = base.replace(/\.[cm]?js$/, "");
    const candidates = [
      base,
      ...scriptExtensions.map((extension) => `${stripped}${extension}`),
      ...scriptExtensions.map((extension) => `${base}/index${extension}`),
    ];
    const file = candidates.find((file) => this.ctx.fs.stat(file)?.isFile());
    return file && this.files.has(file) ? file : undefined;
  }
}

function exportTargets(exports: unknown, subpath: string): string[] {
  const targets: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") targets.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(exportEntry(exports, subpath));
  return targets;
}

/** The `exports` entry of a package manifest for `subpath`, such as `.` or `./client`. */
function exportEntry(exports: unknown, subpath: string): unknown {
  if (typeof exports === "string" || Array.isArray(exports))
    return subpath === "." ? exports : undefined;
  if (!exports || typeof exports !== "object") return undefined;
  if (Object.keys(exports).some((key) => key.startsWith("."))) return Reflect.get(exports, subpath);
  return subpath === "." ? exports : undefined;
}

function describeModule(path: string, text: string, program: Program): ParsedModule {
  const module: ParsedModule = {
    path,
    text,
    program,
    consts: new Map(),
    functions: new Map(),
    imports: new Map(),
    exports: new Map(),
    starExports: [],
  };
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (statement.type === "ExportDefaultDeclaration")
      module.exports.set("default", { local: "*default*" });
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      module.functions.set(declaration.id.name, declaration);
      if (statement.type === "ExportNamedDeclaration")
        module.exports.set(declaration.id.name, { local: declaration.id.name });
    }
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
      for (const item of declaration.declarations) {
        if (item.id.type !== "Identifier" || !item.init) continue;
        module.consts.set(item.id.name, item);
        if (declaration !== statement) module.exports.set(item.id.name, { local: item.id.name });
      }
    }
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") continue;
        if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
        module.imports.set(specifier.local.name, {
          source: statement.source.value,
          imported:
            specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : exportName(specifier.imported),
        });
      }
    }
    if (statement.type === "ExportNamedDeclaration" && !statement.declaration) {
      for (const specifier of statement.specifiers) {
        const exported = exportName(specifier.exported);
        const local = exportName(specifier.local);
        if (!exported || !local) continue;
        module.exports.set(
          exported,
          statement.source ? { source: statement.source.value, imported: local } : { local },
        );
      }
    }
    if (statement.type === "ExportAllDeclaration" && !statement.exported)
      module.starExports.push(statement.source.value);
  }
  return module;
}

/** `a` for `export { a }`, `"a-b"` for `export { x as "a-b" }`. */
function exportName(name: ModuleExportName): string {
  return name.type === "Literal" ? name.value : name.name;
}

export function within(root: string, file: string) {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

/** What `export default` exports in `program`. */
export function defaultExport(program: Program) {
  for (const statement of program.body)
    if (statement.type === "ExportDefaultDeclaration") return statement.declaration;
  return undefined;
}
