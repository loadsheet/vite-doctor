import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { propertyName, type AnyNode } from "../shared.js";

export const scriptExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export function displayPath(ctx: RuleContext, file: string): string {
  return relative(ctx.project.root, file);
}

export interface ParsedModule {
  path: string;
  text: string;
  program: AnyNode;
  consts: Map<string, AnyNode>;
  functions: Map<string, AnyNode>;
  imports: Map<string, { source: string; imported: string }>;
  exports: Map<string, { local?: string; source?: string; imported?: string }>;
  starExports: string[];
}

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
    if (this.modules.has(path)) return this.modules.get(path)!;
    this.modules.set(path, null);
    const text = this.ctx.fs.readText(path);
    const program = text === undefined ? null : parseScript(path, text);
    const module = program ? describeModule(path, text!, program) : null;
    this.modules.set(path, module);
    return module;
  }

  resolveImport(from: string, source: string): string | undefined {
    if (source.startsWith(".")) return this.firstFile(resolve(dirname(from), source));
    const owner = (this.ctx.project.workspacePackages ?? [])
      .filter((item) => item.name && (source === item.name || source.startsWith(`${item.name}/`)))
      .sort((left, right) => right.name!.length - left.name!.length)[0];
    if (!owner) return undefined;
    const packageRoot = resolve(this.ctx.project.root, owner.root);
    const subpath = `.${source.slice(owner.name!.length)}`;
    const manifest = this.ctx.fs.readJson(resolve(packageRoot, "package.json")) as
      | { exports?: unknown }
      | undefined;
    const targets = exportTargets(manifest?.exports, subpath);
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
  const entry =
    typeof exports === "string" || Array.isArray(exports)
      ? subpath === "."
        ? exports
        : undefined
      : exports && typeof exports === "object"
        ? Object.keys(exports).some((key) => key.startsWith("."))
          ? (exports as Record<string, unknown>)[subpath]
          : subpath === "."
            ? exports
            : undefined
        : undefined;
  const targets: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") targets.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(entry);
  return targets;
}

function describeModule(path: string, text: string, program: AnyNode): ParsedModule {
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
  for (const statement of program.body ?? []) {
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
      for (const specifier of statement.specifiers ?? []) {
        if (
          specifier.importKind === "type" ||
          !["ImportSpecifier", "ImportDefaultSpecifier"].includes(specifier.type)
        )
          continue;
        module.imports.set(specifier.local.name, {
          source: String(statement.source.value),
          imported:
            specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : (propertyName(specifier.imported) ?? specifier.local.name),
        });
      }
    }
    if (statement.type === "ExportNamedDeclaration" && !statement.declaration) {
      for (const specifier of statement.specifiers ?? []) {
        const exported = propertyName(specifier.exported);
        const local = propertyName(specifier.local);
        if (!exported || !local) continue;
        module.exports.set(
          exported,
          statement.source
            ? { source: String(statement.source.value), imported: local }
            : { local },
        );
      }
    }
    if (statement.type === "ExportAllDeclaration" && !statement.exported && statement.source)
      module.starExports.push(String(statement.source.value));
  }
  return module;
}

export function within(root: string, file: string) {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}
