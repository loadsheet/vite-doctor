import { basename, dirname, isAbsolute, join, relative, resolve } from "pathe";
import type { Program } from "oxc-parser";
import type selectorParser from "postcss-selector-parser";
import type {
  ProjectInfo,
  RuleContext,
  RuleFileSystem,
  ScriptAstNode,
} from "../../../core/index.js";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { loadVueCompilerSfc } from "../../../core/internal/lazy-parsers.js";
import { parseScriptSync } from "../../../core/internal/script.js";
import { analyzeScriptProgram } from "../../../core/internal/script-scope.js";
import { isRecord } from "../../../core/internal/utils.js";
import {
  nuxtInventoryOwner,
  owningWorkspacePackage,
} from "../../../core/internal/workspace-packages.js";
import { walkScriptLocal } from "../../../core/rule-authoring.js";
import { readNuxtAppSourceDirectory } from "../../nuxt/rules/nuxt/app-source-directory.js";
import { ownerRoot } from "./inventory.js";

const classEvidenceByProject = new WeakMap<
  ProjectInfo,
  Map<string, Promise<ReadonlySet<string> | null>>
>();
const sourceExclude = ["**/{node_modules,.git,.nuxt,.output,dist,coverage}/**"];
const selectorMethods = new Set(["querySelector", "querySelectorAll", "matches", "closest"]);
const selectorCall = /\b(?:querySelector(?:All)?|matches|closest)\b/;
const cssImport = /^(?:(['"])([^\\]*?)\1|url\(\s*(?:(['"])([^\\]*?)\3|([^\s'"()\\]+))\s*\))/i;
const nuxtConfig = /^nuxt\.config\.[cm]?[jt]s$/;

export function projectClassEvidence(ctx: RuleContext): Promise<ReadonlySet<string> | null> {
  const owner = ownerRoot(ctx);
  let byOwner = classEvidenceByProject.get(ctx.project);
  if (!byOwner) classEvidenceByProject.set(ctx.project, (byOwner = new Map()));
  const cached = byOwner.get(owner);
  if (cached) return cached;
  const found = collectProjectClasses(ctx, owner);
  byOwner.set(owner, found);
  return found;
}

async function collectProjectClasses(
  ctx: RuleContext,
  owner: string,
): Promise<ReadonlySet<string> | null> {
  const cwd = resolve(ctx.project.root, owner);
  const decks = slidevEntries(ctx.fs, cwd);
  if (!decks) return null;
  const [{ parse }, { default: createSelectorParser }] = await Promise.all([
    import("postcss"),
    import("postcss-selector-parser"),
  ]);
  const parser = createSelectorParser();
  const packages = projectWorkspacePackages(ctx.project);
  const classes = new Set<string>();
  const seenCss = new Set<string>();
  const files = (pattern: string) =>
    ctx.fs
      .glob(pattern, { cwd, exclude: sourceExclude })
      .filter(
        (file) => owningWorkspacePackage(packages, relative(ctx.project.root, file)) === owner,
      );
  const isNuxt =
    packages.find(({ root }) => root === owner)?.framework === "nuxt" ||
    files("nuxt.config.{ts,mts,cts,js,mjs,cjs}").length > 0;
  const appSource = isNuxt ? readNuxtAppSourceDirectory(ctx, cwd) : undefined;
  const visitImport = (from: string, source: string, inCss: boolean) => {
    if (/^(?:[\w+.-]+:|\/\/|tailwindcss(?:\/|$))|[?#]/.test(source)) return;
    const alias = /^(~~?|@@?)\/(.*)$/.exec(source);
    const aliasRoot = alias?.[1]?.length === 1 ? appSource : isNuxt ? cwd : undefined;
    const local = alias
      ? aliasRoot && resolve(aliasRoot, alias[2])
      : source.startsWith("/")
        ? resolve(cwd, `.${source}`)
        : source.startsWith(".") || inCss
          ? resolve(dirname(from), source)
          : undefined;
    const target =
      (local && cssFile(ctx.fs, local)) ??
      (isAbsolute(source) ? cssFile(ctx.fs, source) : undefined) ??
      resolvePackageCss(ctx.fs, from, source, inCss);
    if (target) visitCss(target);
  };
  const visitCss = (file: string) => {
    if (file.endsWith(".module.css")) return;
    const path = ctx.fs.realpath(file) ?? file;
    if (path.endsWith(".module.css")) return;
    if (seenCss.has(path)) return;
    seenCss.add(path);
    collectCss(file, ctx.fs.readText(file));
  };
  const collectCss = (file: string, css: string | undefined) => {
    if (css === undefined) return;
    let root;
    try {
      root = parse(css);
    } catch (error) {
      if (error instanceof Error && error.name === "CssSyntaxError") return;
      throw error;
    }
    root.walkRules(({ selector }) => collectSelectorClasses(parser, selector, classes));
    root.walkAtRules("import", ({ params }) => {
      const match = cssImport.exec(params);
      const source = match?.[2] ?? match?.[4] ?? match?.[5];
      if (source) visitImport(file, source, true);
    });
  };

  const collectScript = (file: string, source: string, lang?: string) => {
    const config = isNuxt && nuxtConfig.test(basename(file)) && dirname(file) === cwd;
    if (!config && !source.includes(".css") && !selectorCall.test(source)) return;
    const { program, errors } = parseScriptSync(lang ? `${file}.${lang}` : file, source, {
      preserveParens: false,
      range: true,
      // Scope analysis needs the TS-ESTree shape; oxc's plain-JS AST omits `decorators` on parameters.
      astType: "ts",
    });
    if (errors.length) return;
    for (const statement of program.body) {
      if (
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.source.value.endsWith(".css")
      )
        visitImport(file, statement.source.value, false);
    }
    if (config) {
      for (const source of nuxtCssSources(program)) visitImport(file, source, false);
    }
    if (selectorCall.test(source)) collectScriptClasses(parser, program, classes);
  };
  // What Nuxt loads, including the sheets modules and layers add; a stale manifest withholds them.
  const nuxt =
    ctx.project.workspaceNuxt?.find(({ root }) => root === owner)?.nuxt ??
    (owner === nuxtInventoryOwner(packages)?.root ? ctx.project.nuxt : undefined);
  const cssImporter = join(
    dirname(nuxt?.manifestPath ?? join(cwd, ".nuxt/doctor.manifest.json")),
    "css.mjs",
  );
  for (const entry of isNuxt ? (nuxt?.manifest?.cssFiles ?? []) : []) {
    const target = isAbsolute(entry) ? entry : resolvePackageCss(ctx.fs, cssImporter, entry, false);
    if (target) visitCss(target);
  }
  for (const entry of decks) {
    if (owningWorkspacePackage(packages, relative(ctx.project.root, entry)) !== owner) return null;
    for (const sheet of ["style.css", "styles.css", "styles/index.css"])
      visitCss(join(dirname(entry), sheet));
  }
  for (const file of files("{README.md,docs/**/*.md}")) {
    const markdown = ctx.fs.readText(file);
    if (!markdown) continue;
    for (const [, name] of markdown.matchAll(/(?<!`)`\.([-_a-zA-Z][\w-]*)`(?!`)/g)) {
      if (name) classes.add(name);
    }
  }
  for (const file of files("**/*.{vue,js,mjs,cjs,jsx,ts,mts,cts,tsx}")) {
    const source = ctx.fs.readText(file);
    if (!source) continue;
    if (file.endsWith(".vue")) {
      if (!/<style\b/.test(source) && !source.includes(".css") && !selectorCall.test(source))
        continue;
      const { script, scriptSetup, styles } = loadVueCompilerSfc().parse(source).descriptor;
      for (const block of [script, scriptSetup]) {
        if (block) collectScript(file, block.content, block.lang ?? "js");
      }
      for (const style of styles) {
        if (style.scoped || style.module !== undefined || (style.lang && style.lang !== "css"))
          continue;
        if (style.src) visitImport(file, style.src, false);
        else collectCss(file, style.content);
      }
    } else collectScript(file, source);
  }
  return classes;
}

const slidevCommand = /^(?:(?:pnpm|npm)[ \t]+exec[ \t]+)?slidev(?=\s|$)[ \t]*/;
const slidevArgument =
  /(--?[\w-]+=)?(?:([\w@./,:=+-]+)|"([^"\\$`\r\n]*)"|'([^'\\\r\n]*)')(?:[ \t]+|$)/y;
const slidevExportOptions = {
  boolean: ["--dark", "--with-clicks", "-c", "--with-toc", "--per-slide", "--omit-background"],
  value: [
    "--output",
    "--format",
    "--timeout",
    "--wait",
    "--wait-until",
    "--range",
    "--executable-path",
    "--scale",
    "--theme",
    "-t",
  ],
};
const slidevOptions = {
  dev: {
    boolean: ["--open", "-o", "--force", "-f", "--inspect"],
    value: ["--port", "-p", "--base", "--log", "--bind", "--theme", "-t", "--remote"],
  },
  build: {
    boolean: [...slidevExportOptions.boolean, "--without-notes", "--inspect", "--download", "-d"],
    value: [...slidevExportOptions.value, "--out", "-o", "--base", "--router-mode"],
  },
  export: slidevExportOptions,
};

function parseSlidevEntries(source: string): string[] | undefined {
  const args: string[] = [];
  slidevArgument.lastIndex = 0;
  while (slidevArgument.lastIndex < source.length) {
    const match = slidevArgument.exec(source);
    if (!match) return;
    args.push((match.at(1) ?? "") + (match.at(2) ?? match.at(3) ?? match[4]));
  }
  const first = args.at(0);
  if (first === "format") return [];
  const subcommand = first === "build" || first === "export" || first === "dev" ? first : undefined;
  const command = subcommand ?? "dev";
  const options = slidevOptions[command];
  const entries: string[] = [];
  for (let index = subcommand ? 1 : 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("-")) {
      if (!arg.endsWith(".md") || (command === "dev" && entries.length > 0)) return;
      entries.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : arg.slice(equals + 1);
    const next = args.at(index + 1);
    if (options.boolean.includes(flag)) {
      if (inlineValue === undefined) {
        if (next === "true" || next === "false") index++;
      } else if (inlineValue !== "true" && inlineValue !== "false") return;
    } else if (flag.startsWith("--no-") && options.boolean.includes(`--${flag.slice(5)}`)) {
      if (inlineValue !== undefined) return;
    } else if (options.value.includes(flag)) {
      if (inlineValue === undefined) {
        if (next === undefined || next.startsWith("-")) return;
        index++;
      }
    } else return;
  }
  return entries.length > 0 ? entries : ["slides.md"];
}

function slidevEntries(fs: RuleFileSystem, cwd: string): string[] | undefined {
  const manifest = fs.readJson(join(cwd, "package.json"));
  if (!isRecord(manifest)) return [];
  const scripts = isRecord(manifest.scripts) ? Object.values(manifest.scripts) : [];
  const entries = new Set<string>();
  for (const script of scripts) {
    if (typeof script !== "string") continue;
    const source = script.trim();
    const command = slidevCommand.exec(source);
    if (!command) continue;
    const parsed = parseSlidevEntries(source.slice(command[0].length));
    if (!parsed) return;
    for (const entry of parsed) {
      const path = resolve(cwd, entry);
      const name = relative(cwd, path);
      if (name.startsWith("../") || isAbsolute(name) || !fs.stat(path)?.isFile()) return;
      entries.add(path);
    }
  }
  if (
    entries.size === 0 &&
    [manifest.dependencies, manifest.devDependencies].some(
      (deps) => isRecord(deps) && typeof deps["@slidev/cli"] === "string",
    )
  )
    if (fs.stat(join(cwd, "slides.md"))?.isFile()) entries.add(join(cwd, "slides.md"));
  return [...entries];
}

function collectSelectorClasses(
  parser: ReturnType<typeof selectorParser>,
  selector: string,
  classes: Set<string>,
) {
  if (!selector.includes(".") && !selector.includes("[")) return;
  let ast;
  try {
    ast = parser.astSync(selector);
  } catch {
    return;
  }
  ast.walkClasses(({ value }) => {
    classes.add(value);
  });
  ast.walkAttributes(({ attribute, operator, value, insensitive, namespace }) => {
    if (
      attribute === "class" &&
      !insensitive &&
      !namespace &&
      value &&
      (operator === "~=" || operator === "=")
    ) {
      for (const name of value.split(/\s+/)) {
        if (name) classes.add(name);
      }
    }
  });
}

function collectScriptClasses(
  parser: ReturnType<typeof selectorParser>,
  program: Program,
  classes: Set<string>,
) {
  const globals = new Set<unknown>(
    analyzeScriptProgram(
      program,
      program.sourceType === "module" ? "module" : "script",
    ).globalScope?.through.map(({ identifier }) => identifier),
  );
  const isGlobal = (node: ScriptAstNode, name: string) =>
    node.type === "Identifier" && node.name === name && globals.has(node);
  const receiver = (node: ScriptAstNode): "document" | "element" | undefined => {
    if (isGlobal(node, "document")) return "document";
    if (node.type === "ChainExpression") return receiver(node.expression);
    if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") {
      if (
        node.property.name === "document" &&
        (isGlobal(node.object, "window") || isGlobal(node.object, "globalThis"))
      )
        return "document";
      if (
        ["body", "documentElement", "head"].includes(node.property.name) &&
        receiver(node.object) === "document"
      )
        return "element";
    }
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression" ||
      node.callee.computed ||
      node.callee.property.type !== "Identifier"
    )
      return;
    const { object, property } = node.callee;
    const kind = receiver(object);
    if (kind && property.name === "querySelector") return "element";
    if (
      kind === "document" &&
      ["getElementById", "createElement", "createElementNS"].includes(property.name)
    )
      return "element";
    if (kind === "element" && property.name === "closest") return "element";
  };
  walkScriptLocal(program, (node: ScriptAstNode) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
    const { object, property, computed } = node.callee;
    if (computed || property.type !== "Identifier" || !selectorMethods.has(property.name)) return;
    const kind = receiver(object);
    if (
      !kind ||
      (kind === "document" && (property.name === "matches" || property.name === "closest"))
    )
      return;
    const selector = node.arguments.at(0);
    if (selector?.type === "Literal" && typeof selector.value === "string")
      collectSelectorClasses(parser, selector.value, classes);
  });
}

function cssFile(fs: RuleFileSystem, path: string): string | undefined {
  if (path.endsWith(".css")) return fs.stat(path)?.isFile() ? path : undefined;
  if (fs.stat(path)?.isFile()) return undefined;
  const css = `${path}.css`;
  return fs.stat(css)?.isFile() ? css : undefined;
}

function resolvePackageCss(
  fs: RuleFileSystem,
  from: string,
  source: string,
  inCss: boolean,
): string | undefined {
  const match = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/([\w./-]+))?$/.exec(source);
  const name = match?.[1];
  // The subpath group is optional, so it is undefined for a bare package name.
  const subpath = match?.[2];
  if (!name) return undefined;
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const root = resolve(dir, "node_modules", name);
    const manifest = fs.readJson(resolve(root, "package.json"));
    if (manifest && typeof manifest === "object") {
      const exports = "exports" in manifest ? manifest.exports : undefined;
      const key = subpath ? `./${subpath}` : ".";
      const file =
        exports != null
          ? stableCssExport(exports, key, inCss)
          : (subpath ?? (inCss && "style" in manifest ? manifest.style : undefined));
      if (typeof file !== "string") return undefined;
      const path = resolve(root, file);
      if (relative(root, path).startsWith("../")) return undefined;
      return inCss ? cssFile(fs, path) : path.endsWith(".css") ? cssFile(fs, path) : undefined;
    }
    if (dir === dirname(dir)) return undefined;
  }
}

function stableCssExport(exports: unknown, key: string, inCss: boolean): string | undefined {
  const entries =
    exports && typeof exports === "object" && !Array.isArray(exports)
      ? Object.entries(exports)
      : [];
  let target = key === "." ? exports : undefined;
  let wildcard: string | undefined;
  if (entries.some(([name]) => name.startsWith("."))) {
    target = entries.find(([name]) => name === key)?.[1];
    if (target === undefined) {
      const patterns = entries.flatMap(([name, value]) => {
        const parts = name.split("*");
        const [prefix, suffix] = parts;
        return parts.length === 2 &&
          key.startsWith(prefix) &&
          key.endsWith(suffix) &&
          key.length > prefix.length + suffix.length
          ? [{ prefix, suffix, value }]
          : [];
      });
      patterns.sort(
        (a, b) => b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length,
      );
      const pattern = patterns.at(0);
      if (!pattern) return;
      target = pattern.value;
      wildcard = key.slice(pattern.prefix.length, key.length - pattern.suffix.length);
    }
  }
  const profiles = inCss
    ? [["style"]]
    : [
        ["module", "browser"],
        ["module", "node"],
      ];
  const targets = profiles.flatMap((profile) =>
    ["development", "production"].map((mode) =>
      cssExport(target, new Set([...profile, mode, "import", "default"])),
    ),
  );
  const first = targets[0];
  if (typeof first !== "string" || !targets.every((value) => value === first)) return;
  const path = wildcard === undefined ? first : first.replaceAll("*", wildcard);
  if (path.startsWith("./") && !/(?:^|\/)(?:\.\.|node_modules)(?:\/|$)|[\\%?#]/.test(path))
    return path;
}

function cssExport(target: unknown, conditions: Set<string>): string | null | undefined {
  if (typeof target === "string" || target === null) return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const result = cssExport(item, conditions);
      if (result !== undefined) return result;
    }
  } else if (target && typeof target === "object") {
    for (const [condition, item] of Object.entries(target)) {
      if (!conditions.has(condition)) continue;
      const result = cssExport(item, conditions);
      if (result !== undefined) return result;
    }
  }
}

function nuxtCssSources(program: Program): string[] {
  const exported = program.body.find(
    (node) => node.type === "ExportDefaultDeclaration",
  )?.declaration;
  const config =
    exported?.type === "CallExpression" &&
    exported.callee.type === "Identifier" &&
    exported.callee.name === "defineNuxtConfig"
      ? exported.arguments[0]
      : exported;
  if (config?.type !== "ObjectExpression") return [];
  const css = config.properties
    .toReversed()
    .find(
      (node) =>
        node.type === "SpreadElement" ||
        (!node.computed &&
          ((node.key.type === "Identifier" && node.key.name === "css") ||
            (node.key.type === "Literal" && node.key.value === "css"))),
    );
  if (css?.type !== "Property" || css.value.type !== "ArrayExpression") return [];
  return css.value.elements.flatMap((item) => {
    if (item?.type === "Literal" && typeof item.value === "string") return [item.value];
    if (
      item?.type !== "CallExpression" ||
      item.callee.type !== "Identifier" ||
      item.arguments.length !== 2
    )
      return [];
    const [base, path] = item.arguments;
    if (base.type !== "Identifier" || path.type !== "Literal" || typeof path.value !== "string")
      return [];
    const name = base.name;
    const dirname = program.body
      .flatMap((node) =>
        node.type === "VariableDeclaration" && node.kind === "const" ? node.declarations : [],
      )
      .find(({ id }) => id.type === "Identifier" && id.name === name)?.init;
    if (
      dirname?.type !== "CallExpression" ||
      dirname.callee.type !== "Identifier" ||
      dirname.arguments.length !== 1
    )
      return [];
    const [fileUrl] = dirname.arguments;
    if (
      fileUrl.type !== "CallExpression" ||
      fileUrl.callee.type !== "Identifier" ||
      fileUrl.arguments.length !== 1
    )
      return [];
    const [url] = fileUrl.arguments;
    if (
      url.type !== "MemberExpression" ||
      url.computed ||
      url.object.type !== "MetaProperty" ||
      url.object.meta.name !== "import" ||
      url.object.property.name !== "meta" ||
      url.property.type !== "Identifier" ||
      url.property.name !== "url"
    )
      return [];
    const imported = (modules: string[], name: string, local: string) =>
      program.body.some(
        (node) =>
          node.type === "ImportDeclaration" &&
          node.importKind !== "type" &&
          modules.includes(node.source.value) &&
          node.specifiers.some(
            (specifier) =>
              specifier.type === "ImportSpecifier" &&
              specifier.importKind !== "type" &&
              specifier.imported.type === "Identifier" &&
              specifier.imported.name === name &&
              specifier.local.name === local,
          ),
      );
    if (
      !imported(["node:path", "path", "pathe"], "join", item.callee.name) ||
      !imported(["node:path", "path", "pathe"], "dirname", dirname.callee.name) ||
      !imported(["node:url", "url"], "fileURLToPath", fileUrl.callee.name)
    )
      return [];
    return [`./${path.value}`];
  });
}
