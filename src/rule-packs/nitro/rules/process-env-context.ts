import type { Expression, Program } from "oxc-parser";
import { relative, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { namedImportSource } from "../../../core/internal/doctor-helpers.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import { isRecord } from "../../../core/internal/utils.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import { isFunction, memberName, resolvedVariable, walk } from "./nitro-handlers.js";
import {
  resolveStandaloneNitroDirectory,
  runtimeMajor,
  standaloneNitroDirectoryOption,
} from "./server-layout.js";
import { readStaticConfigOptions, staticOptionValue } from "./nitro-static-config.js";
import { isNitroServerFile } from "./shared.js";
import { parentOf, unwrapExpression, TYPE_PARENS_CHAIN, type Node } from "../../../core/ast.js";

const STANDALONE_SERVER_SCRIPT = /^(?:api|routes|middleware|plugins|utils)\/.+\.[cm]?[jt]s$/;

export function isServerEnvFile(ctx: RuleContext) {
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  const packages = ctx.project.workspacePackages ?? [];
  const ownerRoot = owningWorkspacePackage(packages, path);
  const owner = packages.find((item) => item.root === ownerRoot);
  if ((owner?.framework ?? ctx.project.framework) !== "nitro") return isNitroServerFile(ctx);

  const root = resolve(ctx.project.root, ownerRoot);
  const relativePath = relative(root, ctx.file.path);
  const conventional = STANDALONE_SERVER_SCRIPT.test(relativePath.replace(/^server\//, ""));
  const major =
    ownerRoot === "." ? (runtimeMajor(ctx.project, "nitro") ?? 2) : owner?.packages.nitro ? 3 : 2;
  const options = readStaticConfigOptions(ctx, "nitro", root);
  const matchesOption = (path: string[], name: string) =>
    path.at(-1) === name && path.at(-2) !== "output";
  const rootDir = staticOptionValue(options, (path) => matchesOption(path, "rootDir"));
  const directory = standaloneNitroDirectoryOption(options, major);
  const scanDirs = options.findLast(({ path }) => matchesOption(path, "scanDirs"));
  const uncertain =
    options.some(
      ({ path }) => !path.length || path.at(-1) === "extends" || path.at(-1)?.startsWith("$"),
    ) ||
    (rootDir !== undefined && typeof rootDir !== "string") ||
    directory === null ||
    (scanDirs && !scanDirs.strings);
  if (conventional && (uncertain || (directory === undefined && rootDir === undefined)))
    return true;

  if (rootDir !== undefined && typeof rootDir !== "string") return false;
  const configRoot = resolve(root, rootDir ?? ".");
  const serverDir = resolveStandaloneNitroDirectory(configRoot, directory, major);
  const scanBase = major >= 3 ? configRoot : serverDir;
  const matchesRoot = (dir: string) => STANDALONE_SERVER_SCRIPT.test(relative(dir, ctx.file.path));
  return Boolean(
    (serverDir && matchesRoot(serverDir)) ||
    (scanBase && scanDirs?.strings?.some((dir) => matchesRoot(resolve(scanBase, dir)))),
  );
}

const SCRIPT_ENTRY =
  /(?:^|&&|;|\|\|)\s*(?:node|tsx|ts-node|bun)\s+(?:--(?:tsconfig|import|loader)(?:=|\s+)\S+\s+)*["']?([\w./-]+\.[cm]?[jt]sx?)["']?(?=\s|$)/g;

function standaloneEntrypoints(ctx: RuleContext) {
  const owner = owningWorkspacePackage(ctx.project.workspacePackages ?? [], ctx.file.relativePath);
  const root = resolve(ctx.project.root, owner);
  const cacheKey = `nitro:standalone-entrypoints:${root}`;
  let entries = ctx.cache.get<Set<string>>(cacheKey);
  if (entries) return entries;
  const manifest = ctx.fs.readJson(resolve(root, "package.json"));
  const scripts = isRecord(manifest) ? manifest.scripts : undefined;
  entries = new Set(
    Object.values(isRecord(scripts) ? scripts : {}).flatMap((script) =>
      typeof script === "string"
        ? [...script.matchAll(SCRIPT_ENTRY)].map(([, path]) => resolve(root, path))
        : [],
    ),
  );
  ctx.cache.set(cacheKey, entries);
  return entries;
}

export async function standaloneConsumers(ctx: RuleContext) {
  const entries = standaloneEntrypoints(ctx);
  if (!entries.size) return;
  const graph = await ctx.inventory.importGraph();
  const importers = graph
    .importersOf(ctx.file.path)
    .filter((edge) => edge.kind === "import" && !edge.typeOnly && entries.has(edge.from));
  const calledExports = new Set<string>();
  let runtimeImport = false;
  for (const edge of importers) {
    const source = ctx.fs.readText(edge.from);
    if (!source) continue;
    const scope = analyzeScript(source, scopeDialect(edge.from));
    if (!scope) continue;
    // Boundary: ScriptScope types `ast` as any; oxc parsed it, so it is an oxc Program.
    const program: Program = scope.ast;
    if (
      !program.body.some(
        (node) =>
          node.type === "ImportDeclaration" &&
          node.source.value === edge.specifier &&
          node.importKind !== "type" &&
          (!node.specifiers.length ||
            node.specifiers.some(
              (specifier) =>
                specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
            )),
      )
    )
      continue;
    runtimeImport = true;
    walk(scope, program, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
      if (callee.type !== "Identifier") return;
      for (const definition of resolvedVariable(scope, callee)?.defs ?? []) {
        if (
          definition.type === "ImportBinding" &&
          definition.parent.type === "ImportDeclaration" &&
          definition.parent.source.value === edge.specifier &&
          definition.node.type === "ImportSpecifier" &&
          definition.node.importKind !== "type"
        ) {
          const imported = definition.node.imported;
          calledExports.add(
            imported.type === "Identifier" ? imported.name : String(imported.value),
          );
        }
      }
    });
  }
  return runtimeImport ? calledExports : undefined;
}

export function onlyDevOrOutsideWorkerd(node: Node) {
  return (
    excludedInMode(node, (test) =>
      test.type === "MemberExpression" &&
      memberName(test) === "dev" &&
      test.object.type === "MetaProperty" &&
      test.object.meta.name === "import" &&
      test.object.property.name === "meta"
        ? false
        : undefined,
    ) ||
    excludedInMode(node, (test) => {
      if (test.type !== "BinaryExpression" || !["===", "!=="].includes(test.operator))
        return undefined;
      const left = unwrapExpression(test.left, TYPE_PARENS_CHAIN);
      const right = unwrapExpression(test.right, TYPE_PARENS_CHAIN);
      const [runtime, value] = left.type === "Literal" ? [right, left] : [left, right];
      if (value.type !== "Literal" || value.value !== "workerd") return undefined;
      if (namedImportSource(runtime, "runtime") !== "std-env") return undefined;
      return test.operator === "===";
    })
  );
}

function excludedInMode(node: Node, valueOf: (test: Expression) => boolean | undefined) {
  const evaluate = (input: Expression): boolean | undefined => {
    const test = unwrapExpression(input, TYPE_PARENS_CHAIN);
    if (test.type === "UnaryExpression" && test.operator === "!") {
      const value = evaluate(test.argument);
      return value === undefined ? undefined : !value;
    }
    if (test.type === "LogicalExpression") {
      const left = evaluate(test.left);
      const right = evaluate(test.right);
      if (test.operator === "&&") return left === false || right === false ? false : left && right;
      if (test.operator === "||")
        return left === true || right === true ? true : left === false ? right : undefined;
    }
    return valueOf(test);
  };
  for (
    let child = node, parent = parentOf(node);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    if (isFunction(parent)) return false;
    if (parent.type === "ConditionalExpression" || parent.type === "IfStatement") {
      const value = evaluate(parent.test);
      if (parent.consequent === child && value === false) return true;
      if (parent.alternate === child && value === true) return true;
    }
    if (parent.type === "LogicalExpression" && parent.right === child) {
      const value = evaluate(parent.left);
      if (parent.operator === "&&" && value === false) return true;
      if (parent.operator === "||" && value === true) return true;
    }
    if (parent.type === "BlockStatement" || parent.type === "Program") {
      for (const statement of parent.body) {
        if (statement === child) break;
        if (statement.type !== "IfStatement") continue;
        const reachesConsequent = evaluate(statement.test);
        if (
          reachesConsequent !== undefined &&
          exits(reachesConsequent ? statement.consequent : statement.alternate)
        )
          return true;
      }
    }
  }
  return false;
}

function exits(statement: Node | null): boolean {
  if (statement?.type === "BlockStatement") return statement.body.some(exits);
  return statement?.type === "ReturnStatement" || statement?.type === "ThrowStatement";
}
