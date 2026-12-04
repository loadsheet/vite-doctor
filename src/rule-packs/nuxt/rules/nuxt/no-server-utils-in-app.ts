import { staticString } from "../../../../core/ast.js";
import type { Expression } from "oxc-parser";
import { relative } from "pathe";
import { gte, valid } from "semver";
import type { ImportGraph, RuleContext } from "../../../../core/index.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { fileScriptScope } from "../../../../core/internal/script-scope.js";
import { createRule, toPosixPath } from "./shared.js";
import { isServerSuffixedPluginServerOnly } from "./client-only-files.js";
import {
  boundaryFile,
  importSource,
  importVisitor,
  type ImportNode,
  isTypeOnly,
  layerFor,
  layerSrcDir,
  resolveSpecifier,
  rootLayer,
  sideOf,
  type BoundaryFile,
  type LayerDirs,
} from "./import-boundaries.js";
import { isInside } from "../../../../core/project-paths.js";
import { diagnostics } from "../../diagnostics.js";
import { importsInferredServerTypes } from "./server-type-origin.js";
import { excludesRuntime, scriptParents } from "./runtime-branches.js";

const VALUE_RULE_ID = "nuxt/structure/no-server-utils-in-app";
const TYPE_RULE_ID = "nuxt/structure/no-server-types-in-app";
const NUXT_PROTECTED_SERVER_SUBDIR = /^(api|routes|middleware|plugins)(\/|$)/;
const SERVER_PLUGIN_PATH = /^plugins\/[^/]+\.server\.[^/]+$/;
const SERVER_COMPONENT_PATH = /^components\/.+\.server\.vue$/;

interface ServerImport {
  node: Expression;
  specifier: string;
  target: string;
  typeOnly: boolean;
  declaration: ImportNode;
  resolved: string;
  importer: BoundaryFile;
}

type ClientSide = "app" | "shared";

export const noServerUtilsInApp = createRule({
  meta: {
    id: VALUE_RULE_ID,
    title: "Do not import server code into app or shared code",
    category: "architecture",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/directory-structure/shared",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  create(ctx) {
    return serverImportVisitor(ctx, false, (found, side) => {
      ctx.report(
        diagnostics.NUXT0075({
          why: `${found.specifier} resolves to ${found.target}, which Nuxt's import protection does not block. Importing it from ${side} code bundles server code into the client.`,
          fix: "Move code needed by both sides to shared/utils/, which Nuxt auto-imports in the app and the server. Call server-only logic through an API route with $fetch() or useFetch().",
        }),
        {
          ruleId: VALUE_RULE_ID,
          severity: "error",
          category: "architecture",
          file: ctx.file.path,
          range: ctx.range(found.node),
        },
      );
    });
  },
});

export const noServerTypesInApp = createRule({
  meta: {
    id: TYPE_RULE_ID,
    title: "Keep types shared by app and server in shared/types",
    category: "architecture",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/directory-structure/shared",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  create(ctx) {
    return serverImportVisitor(ctx, true, (found, side) => {
      // A type computed from a server value can't move to shared/types without the same import.
      if (importsInferredServerTypes(ctx, found.declaration, found.resolved, found.importer))
        return;
      ctx.report(
        diagnostics.NUXT0076({
          why: `${side === "app" ? "App" : "Shared"} code imports types from ${found.target}, which couples it to server internals.`,
          fix: "Move the shared types to shared/types/, which Nuxt auto-imports in the app and the server, and import them from there in server code too.",
        }),
        {
          ruleId: TYPE_RULE_ID,
          severity: "info",
          category: "architecture",
          file: ctx.file.path,
          range: ctx.range(found.node),
        },
      );
    });
  },
});

async function serverImportVisitor(
  ctx: RuleContext,
  typeOnly: boolean,
  onImport: (found: ServerImport, side: ClientSide) => void,
) {
  const importer = boundaryFile(ctx);
  if (!importer || importer.side === "server") return;
  const side = importer.side;
  if (
    isServerOnlyAppEntry(ctx, importer.file, importer.layer) &&
    !hasClientCapableImporter(ctx, await ctx.inventory.importGraph(), importer)
  )
    return;
  let serverOnly: Set<number> | undefined;
  return importVisitor((node) => {
    const found = serverImport(ctx, node, importer);
    if (!found || found.typeOnly !== typeOnly) return;
    if (node.type === "ImportExpression" && (serverOnly ??= serverOnlyImports(ctx)).has(node.start))
      return;
    onImport(found, side);
  });
}

function isServerOnlyAppEntry(ctx: RuleContext, file: string, layer: LayerDirs): boolean {
  if (sideOf(file, layer) !== "app") return false;
  const path = relative(layerSrcDir(file, layer), file);
  return (
    SERVER_COMPONENT_PATH.test(path) ||
    (SERVER_PLUGIN_PATH.test(path) && isServerSuffixedPluginServerOnly(ctx, file))
  );
}

function hasClientCapableImporter(ctx: RuleContext, graph: ImportGraph, importer: BoundaryFile) {
  const pending = [importer.file];
  const visited = new Set(pending);
  for (const file of pending) {
    for (const edge of graph.importersOf(file)) {
      if (edge.typeOnly || edge.clientReachable === false || visited.has(edge.from)) continue;
      if (!isServerOnlyAppEntry(ctx, edge.from, layerFor(ctx, edge.from, importer.layers)))
        return true;
      visited.add(edge.from);
      pending.push(edge.from);
    }
  }
  return false;
}

function serverOnlyImports(ctx: RuleContext): Set<number> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Set();
  const parents = scriptParents(scope);
  return new Set(
    scriptNodesOfType(scope.ast, "ImportExpression")
      .filter((node) =>
        excludesRuntime(parents, node, scope, "client", undefined, { buildTime: true }),
      )
      .map((node) => node.start),
  );
}

function serverImport(
  ctx: RuleContext,
  node: ImportNode,
  importer: BoundaryFile,
): ServerImport | undefined {
  const source = importSource(node);
  if (!source) return;
  const specifier = staticString(source);
  if (!specifier) return;
  const resolved = resolveSpecifier(ctx, specifier, importer);
  if (!resolved) return;
  const targetLayer = layerFor(ctx, resolved, importer.layers);
  const serverDir = targetLayer.serverDirs.find((dir) => isInside(resolved, dir));
  if (!serverDir) return;
  const foundTypeOnly = isTypeOnly(node);
  const isRootLayer = targetLayer.root === toPosixPath(ctx.project.root);
  if (
    isRootLayer &&
    !foundTypeOnly &&
    NUXT_PROTECTED_SERVER_SUBDIR.test(relative(serverDir, resolved)) &&
    nuxtProtectsServerDir(ctx)
  )
    return;
  return {
    node: source,
    specifier,
    target: toPosixPath(relative(ctx.project.root, resolved)) || ".",
    typeOnly: foundTypeOnly,
    declaration: node,
    resolved,
    importer,
  };
}

// Before 4.4.0 Nuxt built the pattern relative to srcDir, so with srcDir app/ it was
// `../server/(api|...)/` and never matched the rootDir-relative paths impound checks.
function nuxtProtectsServerDir(ctx: RuleContext) {
  const nuxt = ctx.project.runtimeGraph?.packages.nuxt;
  const version =
    nuxt?.state === "resolved" && nuxt.version && valid(nuxt.version) ? nuxt.version : undefined;
  if (!version || gte(version, "4.4.0")) return true;
  const root = rootLayer(ctx);
  return !root.srcDir || root.srcDir === root.root;
}
