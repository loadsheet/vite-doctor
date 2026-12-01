import { resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { namedImportSource } from "../../../core/internal/doctor-helpers.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import {
  isFunction,
  memberName,
  resolvedVariable,
  unwrapExpression,
  walk,
} from "./nitro-handlers.js";
import { nitroServerFile, readStaticConfigOptions } from "./server-layout.js";
import { type AnyNode, isNitroServerFile } from "./shared.js";

const STANDALONE_SERVER_SCRIPT =
  /^(?:server\/)?(?:api|routes|middleware|plugins|utils)\/.+\.[cm]?[jt]s$/;

export function isServerEnvFile(ctx: RuleContext) {
  const path = ctx.file.relativePath.replace(/\\/g, "/");
  if (ctx.project.framework !== "nitro") return isNitroServerFile(ctx);
  if (owningWorkspacePackage(ctx.project.workspacePackages ?? [], path) !== ".")
    return isNitroServerFile(ctx);
  const configuredDir = readStaticConfigOptions(ctx, "nitro").some(
    ({ path }) => ["srcDir", "serverDir"].includes(path.at(-1) ?? "") && path.at(-2) !== "output",
  );
  if (!configuredDir) return STANDALONE_SERVER_SCRIPT.test(path);
  const serverFile = nitroServerFile(ctx, ctx.file.path);
  return !!serverFile && STANDALONE_SERVER_SCRIPT.test(serverFile.path);
}

const SCRIPT_ENTRY =
  /(?:^|&&|;|\|\|)\s*(?:node|tsx|ts-node|bun)\s+(?:--(?:tsconfig|import|loader)(?:=|\s+)\S+\s+)*["']?([\w./-]+\.[cm]?[jt]sx?)["']?(?=\s|$)/g;

function standaloneEntrypoints(ctx: RuleContext) {
  const owner = owningWorkspacePackage(ctx.project.workspacePackages ?? [], ctx.file.relativePath);
  const root = resolve(ctx.project.root, owner);
  const cacheKey = `nitro:standalone-entrypoints:${root}`;
  let entries = ctx.cache.get<Set<string>>(cacheKey);
  if (entries) return entries;
  const manifest = ctx.fs.readJson(resolve(root, "package.json")) as {
    scripts?: Record<string, unknown>;
  } | null;
  entries = new Set(
    Object.values(manifest?.scripts ?? {}).flatMap((script) =>
      typeof script === "string"
        ? [...script.matchAll(SCRIPT_ENTRY)].map(([, path]) => resolve(root, path ?? ""))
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
    if (
      !scope.ast.body.some(
        (node: AnyNode) =>
          node.type === "ImportDeclaration" &&
          node.source.value === edge.specifier &&
          node.importKind !== "type" &&
          (!node.specifiers.length ||
            node.specifiers.some((specifier: AnyNode) => specifier.importKind !== "type")),
      )
    )
      continue;
    runtimeImport = true;
    walk(scope, scope.ast, (node) => {
      if (node.type !== "CallExpression") return;
      const callee = unwrapExpression(node.callee);
      if (callee?.type !== "Identifier") return;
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

export function onlyDevOrOutsideWorkerd(node: AnyNode) {
  return (
    excludedInMode(node, (test) =>
      memberName(test) === "dev" &&
      test.object?.type === "MetaProperty" &&
      test.object.meta.name === "import" &&
      test.object.property.name === "meta"
        ? false
        : undefined,
    ) ||
    excludedInMode(node, (test) => {
      if (test.type !== "BinaryExpression" || !["===", "!=="].includes(test.operator))
        return undefined;
      const left = unwrapExpression(test.left);
      const right = unwrapExpression(test.right);
      const [runtime, value] = left?.type === "Literal" ? [right, left] : [left, right];
      if (value?.type !== "Literal" || value.value !== "workerd") return undefined;
      if (namedImportSource(runtime, "runtime") !== "std-env") return undefined;
      return test.operator === "===";
    })
  );
}

function excludedInMode(node: AnyNode, valueOf: (test: AnyNode) => boolean | undefined) {
  const evaluate = (input: AnyNode): boolean | undefined => {
    const test = unwrapExpression(input);
    if (!test) return undefined;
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
    let child = node, parent = node.__doctorParent;
    parent;
    child = parent, parent = parent.__doctorParent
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

function exits(statement: AnyNode): boolean {
  if (statement?.type === "BlockStatement") return statement.body.some(exits);
  return statement?.type === "ReturnStatement" || statement?.type === "ThrowStatement";
}
