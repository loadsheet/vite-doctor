import { dirname, isAbsolute, relative, resolve } from "pathe";
import type { RuleContext, NuxtProjectInfo, TemplateRootNode } from "../../../../../core/index.js";
import { TemplateNodeType } from "../../../../../core/rule-authoring.js";
import { nuxtAliasBase } from "../app-source-directory.js";
import { isExplicitPlugin, isNuxtStoryPath } from "../file-classification.js";
import { escapeRegExp } from "../../../../../core/internal/utils.js";
import type { Program } from "oxc-parser";
import { parentOf } from "../../../../../core/ast.js";
import {
  AUTO_IMPORTED_PATH,
  callerNuxt,
  moduleName,
  readSource,
  sameSource,
  type Source,
  sourceFiles,
  sourceRoot,
  withoutExtension,
} from "./sources.js";
import { localEvidence, moduleExportName, staticMemberName } from "./syntax.js";
import { camelize, walkTemplate } from "./template-uses.js";

export function autoImportNames(ctx: RuleContext, file: string, root: string, exported: string) {
  const nuxt = callerNuxt(ctx, file);
  if (nuxt?.autoImportsAuthoritative) {
    const entries = nuxt.runtimeAutoImportEntries ?? [...nuxt.autoImports.values()];
    return entries.flatMap((entry) =>
      !entry.type && entry.name === exported && sameSource(ctx, entry.from, file)
        ? [entry.as ?? entry.name]
        : [],
    );
  }
  if (isNuxtStoryPath(file) && !isExplicitPlugin(ctx, file)) return [];
  return AUTO_IMPORTED_PATH.test(relative(root, file))
    ? [exported === "default" ? camelize(moduleName(file)) : exported]
    : [];
}

export function resolveSourceImport(
  ctx: RuleContext,
  source: Source,
  specifier: unknown,
): Source | null {
  if (typeof specifier !== "string") return null;
  const root = sourceRoot(ctx, source.file);
  const nuxt = ctx.project.nuxt;
  const alias = /^([^/]+)\/(.+)$/.exec(specifier);
  const aliasRoot =
    alias &&
    (nuxt?.manifest?.aliases[alias[1]] ??
      (["~", "@"].includes(alias[1]) ? nuxt?.appDir : undefined) ??
      (["~~", "@@"].includes(alias[1]) ? root : undefined));
  const path = specifier.startsWith(".")
    ? resolve(dirname(resolve(ctx.project.root, source.file)), specifier)
    : alias && aliasRoot && resolve(root, aliasRoot, alias[2]);
  if (!path) return null;
  const matches = sourceFiles(ctx, root).filter((file) => {
    const candidate = resolve(ctx.project.root, file);
    return (
      candidate === path ||
      (withoutExtension(path) === path &&
        [path, `${path}/index`].includes(withoutExtension(candidate)))
    );
  });
  return matches.length === 1 ? readSource(ctx, matches[0]) : null;
}

export function importedNames(
  program: Program,
  name: string,
  matchesImport: (specifier: string) => boolean,
): string[] {
  const locals: string[] = [];
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    if (!matchesImport(statement.source.value)) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportDefaultSpecifier" && name === "default")
        locals.push(specifier.local.name);
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        moduleExportName(specifier.imported) === name
      )
        locals.push(specifier.local.name);
    }
  }
  return locals;
}

export function hasNamespaceReference(
  source: Source,
  name: string,
  matchesImport: (specifier: string) => boolean,
): boolean {
  return source.program.body.some((statement) => {
    const path =
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportAllDeclaration"
        ? statement.source?.value
        : undefined;
    if (path === undefined || !matchesImport(path)) return false;
    return (
      (statement.type === "ExportAllDeclaration" &&
        statement.exportKind !== "type" &&
        Boolean(statement.exported)) ||
      (statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.specifiers.some((specifier) => {
          if (specifier.type !== "ImportNamespaceSpecifier") return false;
          if (templateMentionsNamespace(source.template, specifier.local.name)) return true;
          return localEvidence(source.program)
            .references(specifier.local)
            .some((node) => {
              const parent = parentOf(node);
              if (parent?.type !== "MemberExpression" || parent.object !== node) return true;
              const member = staticMemberName(parent);
              return member === null || member === name;
            });
        }))
    );
  });
}

function templateMentionsNamespace(template: TemplateRootNode | null, name: string): boolean {
  if (!template) return false;
  const mentions = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
  let found = false;
  walkTemplate(template.children, false, (node) => {
    if (found) return false;
    if (node.type === TemplateNodeType.INTERPOLATION)
      found = mentions.test(node.content.loc.source);
    if (node.type === TemplateNodeType.ELEMENT)
      found =
        node.tag.startsWith(`${name}.`) ||
        node.props.some(
          (prop) =>
            prop.type === TemplateNodeType.DIRECTIVE &&
            (mentions.test(prop.exp?.loc.source ?? "") ||
              (prop.arg && !prop.arg.isStatic && mentions.test(prop.arg.loc.source))),
        );
  });
  return found;
}

/** The name a barrel re-exports `name` from `target` under, such as `export { x as y } from`. */
export function reexportedName(
  program: Program,
  name: string,
  matchesImport: (specifier: string) => boolean,
): string | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" && statement.type !== "ExportAllDeclaration")
      continue;
    if (statement.exportKind === "type") continue;
    if (!statement.source || !matchesImport(statement.source.value)) continue;
    if (statement.type === "ExportAllDeclaration")
      return statement.exported || name === "default" ? null : name;
    for (const specifier of statement.specifiers)
      if (moduleExportName(specifier.local) === name) return moduleExportName(specifier.exported);
  }
  return null;
}

/** A test for the import specifiers in `from` that resolve to `target`. */
export function importMatcher(
  ctx: RuleContext,
  from: string,
  target: string,
  nuxt = callerNuxt(ctx, from),
): (specifier: string) => boolean {
  return (specifier) => resolvesTo(ctx, specifier, from, target, nuxt);
}

export function resolvesTo(
  ctx: RuleContext,
  specifier: string,
  from: string,
  target: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const file = resolve(ctx.project.root, target);
  let resolved: string;
  if (isAbsolute(specifier)) {
    resolved = resolve(specifier);
  } else if (specifier.startsWith(".")) {
    resolved = resolve(ctx.project.root, dirname(from), specifier);
  } else {
    const alias = /^(~~|@@|~|@)\/(.+)$/.exec(specifier);
    if (!alias) return false;
    const base = nuxtAliasBase(ctx, from, alias[1], nuxt);
    if (!base) return false;
    resolved = resolve(base, alias[2]);
  }
  if (resolved === file) return true;
  if (ctx.fs.stat(resolved)?.isFile()) return false;
  const jsExtension = /\.(?:js|mjs|cjs|jsx)$/.exec(resolved)?.[0];
  if (jsExtension) {
    const stem = resolved.slice(0, -jsExtension.length);
    const ts = stem + jsExtension.replace("js", "ts");
    return (
      file === ts || (jsExtension === ".js" && file === `${stem}.tsx` && !ctx.fs.stat(ts)?.isFile())
    );
  }
  if (withoutExtension(resolved) !== resolved) return false;
  const targetPath = withoutExtension(file);
  return resolved === targetPath || resolved === targetPath.replace(/\/index$/, "");
}
