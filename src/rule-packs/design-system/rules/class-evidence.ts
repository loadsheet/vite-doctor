import { dirname, relative, resolve } from "pathe";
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
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import { walkScriptLocal } from "../../../core/rule-authoring.js";
import { ownerRoot } from "./inventory.js";

const classEvidenceByProject = new WeakMap<
  ProjectInfo,
  Map<string, Promise<ReadonlySet<string>>>
>();
const sourceExclude = ["**/{node_modules,.git,.nuxt,.output,dist,coverage}/**"];
const selectorMethods = new Set(["querySelector", "querySelectorAll", "matches", "closest"]);
const selectorCall = /\b(?:querySelector(?:All)?|matches|closest)\s*\(/;

export function projectClassEvidence(ctx: RuleContext): Promise<ReadonlySet<string>> {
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
): Promise<ReadonlySet<string>> {
  const [{ parse }, { default: createSelectorParser }] = await Promise.all([
    import("postcss"),
    import("postcss-selector-parser"),
  ]);
  const parser = createSelectorParser();
  const cwd = resolve(ctx.project.root, owner);
  const packages = projectWorkspacePackages(ctx.project);
  const classes = new Set<string>();
  const seenCss = new Set<string>();
  const files = (pattern: string) =>
    ctx.fs
      .glob(pattern, { cwd, exclude: sourceExclude })
      .filter(
        (file) => owningWorkspacePackage(packages, relative(ctx.project.root, file)) === owner,
      );
  const visitCss = (file: string) => {
    const path = ctx.fs.realpath(file) ?? file;
    if (seenCss.has(path)) return;
    seenCss.add(path);
    const css = ctx.fs.readText(file);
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
      const source = /^(?:url\(\s*)?(['"])(.*?)\1/.exec(params)?.[2];
      if (!source || /^(?:[\w+.-]+:|\/\/|tailwindcss(?:\/|$))/.test(source)) return;
      const local = resolve(dirname(path), source);
      const target =
        source.startsWith(".") || ctx.fs.stat(local)?.isFile()
          ? local
          : resolvePackageCss(ctx.fs, path, source);
      if (target) visitCss(target);
    });
  };

  for (const file of files("**/*.css")) visitCss(file);
  for (const file of files("{README.md,docs/**/*.md}")) {
    const markdown = ctx.fs.readText(file);
    if (!markdown) continue;
    for (const [, name] of markdown.matchAll(/(?<!`)`\.([-_a-zA-Z][\w-]*)`(?!`)/g)) {
      if (name) classes.add(name);
    }
  }
  for (const file of files("**/*.{vue,js,mjs,cjs,jsx,ts,mts,cts,tsx}")) {
    const source = ctx.fs.readText(file);
    if (!source || !selectorCall.test(source)) continue;
    if (file.endsWith(".vue")) {
      const { script, scriptSetup } = loadVueCompilerSfc().parse(source).descriptor;
      for (const block of [script, scriptSetup]) {
        if (block)
          collectScriptClasses(parser, `${file}.${block.lang ?? "js"}`, block.content, classes);
      }
    } else collectScriptClasses(parser, file, source, classes);
  }
  return classes;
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
  file: string,
  source: string,
  classes: Set<string>,
) {
  const { program } = parseScriptSync(file, source, { preserveParens: false });
  walkScriptLocal(program, (node: ScriptAstNode) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return;
    const { property, computed } = node.callee;
    if (computed || property.type !== "Identifier" || !selectorMethods.has(property.name)) return;
    const selector = node.arguments[0];
    if (selector?.type === "Literal" && typeof selector.value === "string")
      collectSelectorClasses(parser, selector.value, classes);
  });
}

function resolvePackageCss(fs: RuleFileSystem, from: string, source: string): string | undefined {
  const [, name, subpath] = /^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/([\w./-]+))?$/.exec(source) ?? [];
  if (!name) return undefined;
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const root = resolve(dir, "node_modules", name);
    const manifest = fs.readJson(resolve(root, "package.json"));
    if (manifest && typeof manifest === "object") {
      const exports = "exports" in manifest ? manifest.exports : undefined;
      const key = subpath ? `./${subpath}` : ".";
      const target =
        exports && typeof exports === "object" && key in exports
          ? Reflect.get(exports, key)
          : subpath
            ? undefined
            : exports;
      const exported = cssExport(target);
      const fallback = subpath ?? ("style" in manifest ? manifest.style : undefined);
      const file = exported ?? (exports === undefined ? fallback : undefined);
      if (typeof file === "string" && file.endsWith(".css")) {
        const path = resolve(root, file);
        if (relative(root, path).startsWith("../")) return undefined;
        if (fs.stat(path)?.isFile()) return path;
      }
      return undefined;
    }
    if (dir === dirname(dir)) return undefined;
  }
}

function cssExport(target: unknown): string | undefined {
  if (typeof target === "string")
    return target.startsWith("./") && target.endsWith(".css") ? target : undefined;
  if (!target || typeof target !== "object") return undefined;
  for (const condition of ["style", "import", "default"]) {
    if (!(condition in target)) continue;
    const file = cssExport(Reflect.get(target, condition));
    if (file) return file;
  }
}
