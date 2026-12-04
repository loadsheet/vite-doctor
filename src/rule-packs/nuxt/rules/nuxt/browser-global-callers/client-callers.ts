import { dirname, relative, resolve } from "pathe";
import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../../core/index.js";
import { nearestFunctionOrProgram } from "../../../../../core/rule-authoring.js";
import { staticRequestString } from "../../../../../core/internal/request-values.js";
import { isClientPluginRegistration } from "../client-only-files.js";
import { nuxtSourcePath } from "../file-classification.js";
import { escapeRegExp } from "../../../../../core/internal/utils.js";
import { hasNode, isNodeOf, parentOf, type Node } from "../../../../../core/ast.js";
import { autoImportNames, importedNames, importMatcher, resolvesTo } from "./module-links.js";
import {
  AUTO_IMPORTED_PATH,
  callerNuxt,
  fileSource,
  moduleName,
  parsedSource,
  sourceFiles,
  sourceRoot,
  type Trace,
} from "./sources.js";
import {
  declares,
  functionOwner,
  moduleExportName,
  outermostFunction,
  topLevelBinding,
  walk,
  walkWithParent,
} from "./syntax.js";
import { usesOf } from "./uses.js";

/**
 * Whether anything can call the top-level plain function of a script module that holds `node`.
 * It is `false` only when nothing else in the module names the function and no source file of its
 * app or package imports or auto-imports it. Tests, scripts and config files are not source files
 * here, so a helper only they call has no caller. `undefined` means `node` is not directly inside
 * such a function, so the caller decides from the file alone.
 */
export function topLevelFunctionHasCaller(ctx: RuleContext, node: Node): boolean | undefined {
  const program = ctx.file.scriptAst;
  if (ctx.file.isVueSfc || !isNodeOf(program, "Program")) return undefined;
  const fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return undefined;
  const declaration = fn.type === "FunctionDeclaration" ? fn : parentOf(parentOf(fn));
  const parent = parentOf(declaration);
  if (
    parent?.type !== "Program" &&
    !(parent?.type === "ExportNamedDeclaration" && parentOf(parent)?.type === "Program")
  )
    return undefined;
  const owner = functionOwner(fn);
  if (!owner) return undefined;
  if (namedOutsideDeclaration(program, owner.name)) return true;
  if (!owner.exports.length) return false;
  const target = ctx.file.path;
  const root = sourceRoot(ctx, target);
  const publicNames = owner.exports.flatMap((name) => autoImportNames(ctx, target, root, name));
  const names = new Set([
    owner.name,
    ...owner.exports.filter((name) => name !== "default"),
    ...publicNames,
  ]);
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names].map(escapeRegExp).join("|")})(?![\\w$])`,
    "g",
  );
  const moduleStem = moduleName(target);
  for (const file of sourceFiles(ctx, root)) {
    if (file === target) continue;
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const mentionedNames = new Set(Array.from(text.matchAll(mentions), ([name]) => name));
    if (!mentionedNames.size && !/\b(?:import|export)\b/.test(text)) continue;
    const caller = parsedSource(ctx, file, text);
    if (!caller) {
      if (mentionedNames.size || text.includes(moduleStem)) return true;
      continue;
    }
    const matchesImport = importMatcher(ctx, file, target);
    if (
      owner.exports.some((name) => importedNames(caller.program, name, matchesImport).length) ||
      publicNames.some(
        (name) => importedNames(caller.program, name, (id) => id === "#imports").length,
      ) ||
      moduleExposesFunction(caller.program, owner.exports, matchesImport) ||
      [...mentionedNames].some((name) => !declares(caller.program, name))
    )
      return true;
  }
  return false;
}

function namedOutsideDeclaration(program: Program, name: string): boolean {
  let found = false;
  walkWithParent(program, null, (node, parent) => {
    if (!found && node.type === "Identifier" && node.name === name && !isBindingName(node, parent))
      found = true;
  });
  return found;
}

function isBindingName(node: Node, parent: Node | null): boolean {
  switch (parent?.type) {
    case "FunctionDeclaration":
    case "VariableDeclarator":
      return parent.id === node;
    case "ExportSpecifier":
      return true;
    case "MemberExpression":
      return parent.property === node && !parent.computed;
    case "Property":
      return parent.key === node && !parent.computed && !parent.shorthand;
    default:
      return false;
  }
}

function moduleExposesFunction(
  program: Program,
  names: string[],
  matchesImport: (specifier: string) => boolean,
): boolean {
  return program.body.some((statement) => {
    switch (statement.type) {
      case "ImportDeclaration":
        return (
          statement.importKind !== "type" &&
          matchesImport(statement.source.value) &&
          statement.specifiers.some((item) => item.type === "ImportNamespaceSpecifier")
        );
      case "ExportAllDeclaration":
        return (
          statement.exportKind !== "type" &&
          matchesImport(statement.source.value) &&
          (statement.exported !== null || names.some((name) => name !== "default"))
        );
      case "ExportNamedDeclaration":
        return (
          statement.exportKind !== "type" &&
          statement.source !== null &&
          matchesImport(statement.source.value) &&
          statement.specifiers.some(
            (item) => item.exportKind !== "type" && names.includes(moduleExportName(item.local)),
          )
        );
      default:
        return false;
    }
  });
}

export function hasOnlyClientCallers(ctx: RuleContext, node: Node): boolean {
  const source = fileSource(ctx);
  if (ctx.file.isVueSfc || !source) return false;
  const fn = outermostFunction(node);
  const owner = fn ? functionOwner(fn) : null;
  if (!owner?.exports.length) return false;
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  const declaration = topLevelBinding(source.program, owner.name);
  const localUse = hasNode(source.program, (reference) => {
    if (reference.type !== "Identifier" || reference.name !== owner.name) return false;
    const parent = parentOf(reference);
    return (
      reference !== declaration &&
      parent?.type !== "ExportSpecifier" &&
      parent?.type !== "ExportDefaultDeclaration"
    );
  });
  if (localUse) return false;
  const root = resolve(ctx.project.root);
  const autoImported = AUTO_IMPORTED_PATH.test(relative(sourceRoot(ctx, source.file), source.file));
  const names = [owner.name, ...owner.exports.filter((name) => name !== "default")];
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names, moduleName(source.file)].map(escapeRegExp).join("|")})(?![\\w$])`,
  );
  let clientUse = false;
  for (const file of sourceFiles(ctx, root)) {
    if (file === source.file) continue;
    const text = ctx.fs.readText(file);
    if (!text || !mentions.test(text)) continue;
    if (!isIsolatedClientPlugin(ctx, file, root)) return false;
    const caller = parsedSource(ctx, file, text);
    if (!caller) continue;
    const matchesImport = importMatcher(ctx, file, source.file);
    for (const name of owner.exports) {
      const locals = importedNames(caller.program, name, matchesImport);
      if (!locals.length && autoImported && name === owner.name && !declares(caller.program, name))
        locals.push(name);
      if (locals.some((local) => usesOf(trace, caller, local).length)) clientUse = true;
    }
  }
  return clientUse;
}

function isIsolatedClientPlugin(ctx: RuleContext, file: string, root: string): boolean {
  const key = `nuxt:browser-global-callers:isolated-client-plugin:${file}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const registered =
    isClientPluginRegistration(ctx, file) ||
    (!ctx.project.nuxt?.manifest?.resolvedPlugins &&
      /^plugins\/(?:[^/]+|[^/]+\/index)\.client\.[cm]?[jt]sx?$/.test(
        nuxtSourcePath(ctx, file) ?? "",
      ));
  const isolated = registered && !hasDirectModuleReference(ctx, file, root);
  ctx.cache.set(key, isolated);
  return isolated;
}

function hasDirectModuleReference(ctx: RuleContext, target: string, root: string): boolean {
  const names = [moduleName(target), dirname(target).split("/").at(-1) ?? ""];
  for (const file of sourceFiles(ctx, root)) {
    if (file === target) continue;
    const text = ctx.fs.readText(file);
    if (!text || (!names.some((name) => text.includes(name)) && !text.includes("\\"))) continue;
    const source = parsedSource(ctx, file, text);
    if (!source) return true;
    const callerInventory = callerNuxt(ctx, file);
    const pluginReferences: Node[] = [];
    walk(source.program, (node) => {
      if (
        (node.type === "ImportDeclaration" && node.importKind === "type") ||
        ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
          node.exportKind === "type")
      )
        return;
      const request =
        node.type === "ImportDeclaration" ||
        node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression"
          ? node.source
          : node.type === "CallExpression" &&
              node.callee.type === "Identifier" &&
              node.callee.name === "require"
            ? node.arguments.at(0)
            : null;
      const specifier = staticRequestString(request);
      if (specifier && resolvesTo(ctx, specifier, file, target, callerInventory))
        pluginReferences.push(node);
    });
    if (pluginReferences.length) return true;
  }
  return false;
}
