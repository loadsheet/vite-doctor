import { builtinModules } from "node:module";
import { relative } from "pathe";
import type { ImportGraph, RuleContext } from "../../../../core/index.js";
import { analyzeScript, scopeDialect } from "../../../../core/internal/script-scope.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { AnyNode, NUXT_AUTO_IMPORTS, createRule, namePattern, report } from "./shared.js";
import {
  boundaryFile,
  importSource,
  importVisitor,
  isTypeOnly,
  layerFor,
  resolveSpecifier,
  sideOf,
  staticString,
  TEST_FILE,
  type BoundaryFile,
} from "./import-boundaries.js";

const RULE_ID = "nuxt/shared/no-vue-or-nitro-context-in-shared";
const RUNTIME_PACKAGES = new Set(["vue", "nuxt", "nuxt/app", "h3", "nitropack"]);
const RUNTIME_ALIASES = /^(?:#app|#imports|#ui|nitropack\/runtime|nitro)(?:\/|$)/;
const COMPOSABLE_NAMES = namePattern([...NUXT_AUTO_IMPORTS]);
// Bare names that browser polyfill packages also publish, such as `events` or `buffer`; only
// their `node:` form is unambiguous.
const POLYFILLED = new Set(
  "assert buffer console constants crypto domain events http https os path punycode process querystring stream string_decoder sys timers tty url util vm zlib".split(
    " ",
  ),
);
const NODE_BUILTINS = new Set(builtinModules.filter((name) => !POLYFILLED.has(name)));

type Problem = {
  source: AnyNode;
  message: string;
  suggestion: string;
};

const IMPORT_TYPES = [
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "ImportExpression",
];

export const noVueOrNitroContextInShared = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep shared code runtime-neutral",
    category: "architecture",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/directory-structure/shared#usage",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    const importer = boundaryFile(ctx);
    if (importer?.side !== "shared") return;
    const script = ctx.file.scriptAst;
    const graph = needsImportGraph(ctx, script, importer)
      ? await ctx.inventory.importGraph()
      : undefined;
    const nodeProblems: Problem[] = [];
    const appImports: { source: AnyNode; specifier: string }[] = [];
    const emit = ({ source, message, suggestion }: Problem) =>
      report(ctx, source, RULE_ID, "error", "architecture", message, suggestion);

    const visitImport = (node: AnyNode) => {
      const source = importSource(node);
      const specifier = staticString(source);
      if (!specifier || isTypeOnly(node)) return;
      if (isRuntimePackage(specifier)) {
        emit({
          source,
          message: `shared/ code imports ${specifier}, which needs the Vue app or the Nitro runtime. shared/ code should be usable by both without that context.`,
          suggestion:
            "Move Vue composables to app/composables/, Nitro utilities to server/utils/, or keep shared/ pure.",
        });
      } else if (isNodeImport(specifier)) {
        nodeProblems.push({
          source,
          message: `shared/ code imports the Node API ${specifier}, which is not available when the app bundle runs in the browser.`,
          suggestion:
            "Move code that needs Node to server/utils/, or pass its result into the shared function.",
        });
      } else if (isAppImport(ctx, specifier, importer)) {
        appImports.push({ source, specifier });
      }
    };

    const visitEnv = (source: AnyNode) => {
      if (!isProcessEnvRead(ctx, source)) return;
      nodeProblems.push({
        source,
        message:
          "shared/ code reads process.env, which holds the server's environment on the server and is empty or replaced at build time in the browser.",
        suggestion:
          "Pass the value in as a parameter, and read it with useRuntimeConfig() in app/ or server/ code.",
      });
    };

    const finish = () => {
      if (!graph) return;
      const firstProblem = nodeProblems[0];
      if (firstProblem && hasAppImporter(ctx, graph, importer)) {
        for (const problem of nodeProblems) emit(problem);
      } else if (firstProblem) {
        report(
          ctx,
          firstProblem.source,
          RULE_ID,
          "warn",
          "architecture",
          "shared/ code uses Node APIs or reads process.env. Doctor found no app importer in this run.",
          "Move this code to server/utils/, or pass the values into a runtime-neutral shared helper.",
        );
      }
      const edges = graph.importsOf(importer.file);
      for (const { source, specifier } of appImports) {
        const target = edges.find((edge) => edge.specifier === specifier && !edge.typeOnly)?.to;
        if (!target || !needsFrameworkRuntime(ctx, graph, target)) continue;
        emit({
          source,
          message: `shared/ code imports ${specifier}, which depends on the Vue app or Nitro runtime.`,
          suggestion: "Move the code both sides need into shared/, or keep the caller in app/.",
        });
      }
    };

    const visitCall = (node: AnyNode) => {
      const name = ctx.helpers.getCalleeName(node);
      if (!name || !NUXT_AUTO_IMPORTS.has(name)) return;
      emit({
        source: node,
        message: "shared/ code should not call Nuxt app composables or Nitro context helpers.",
        suggestion:
          "Move context-aware logic into app/ or server/ and keep shared/ utilities pure.",
      });
    };
    return {
      ...importVisitor(visitImport),
      MemberExpression: visitEnv,
      CallExpression: visitCall,
      NewExpression: visitCall,
      "Program:exit": finish,
    };
  },
});

function needsImportGraph(ctx: RuleContext, script: AnyNode, importer: BoundaryFile) {
  return (
    scriptNodesOfType(script, "MemberExpression").some(isProcessEnvMember) ||
    scriptNodesOfType(script, ...IMPORT_TYPES).some((node) => {
      const specifier = staticString(importSource(node));
      return (
        !!specifier &&
        !isTypeOnly(node) &&
        (isNodeImport(specifier) || isAppImport(ctx, specifier, importer))
      );
    })
  );
}

function isAppImport(ctx: RuleContext, specifier: string, importer: BoundaryFile) {
  const resolved = resolveSpecifier(ctx, specifier, importer);
  return !!resolved && sideOf(resolved, layerFor(ctx, resolved, importer.layers)) === "app";
}

function hasAppImporter(ctx: RuleContext, graph: ImportGraph, importer: BoundaryFile) {
  const paths = [importer.file];
  const visited = new Set(paths);
  for (const file of paths) {
    for (const edge of graph.importersOf(file)) {
      if (edge.typeOnly || edge.clientReachable === false || visited.has(edge.from)) continue;
      const path = relative(ctx.project.root, edge.from);
      if (TEST_FILE.test(path)) continue;
      const layer = layerFor(ctx, edge.from, importer.layers);
      const side = sideOf(edge.from, layer);
      if (side === "app" && !/\.(?:server|island(?:\.global)?)\.[^/]+$/.test(path)) return true;
      if (side === "server") continue;
      visited.add(edge.from);
      paths.push(edge.from);
    }
  }
  return false;
}

function needsFrameworkRuntime(ctx: RuleContext, graph: ImportGraph, root: string): boolean {
  const paths = [root];
  const visited = new Set(paths);
  for (const file of paths) {
    if (file.endsWith(".vue") || callsContextHelper(ctx, file)) return true;
    for (const edge of graph.importsOf(file)) {
      if (edge.typeOnly) continue;
      if (isRuntimePackage(edge.specifier)) return true;
      if (!edge.to || visited.has(edge.to)) continue;
      visited.add(edge.to);
      paths.push(edge.to);
    }
  }
  return false;
}

function callsContextHelper(ctx: RuleContext, file: string): boolean {
  const text = ctx.fs.readText(file);
  if (!text || !COMPOSABLE_NAMES.test(text)) return false;
  const scope = analyzeScript(text, scopeDialect(file));
  return (
    !!scope &&
    [...scope.references.values()].some(
      (reference) =>
        !reference.resolved &&
        reference.isValueReference &&
        NUXT_AUTO_IMPORTS.has(reference.identifier.name),
    )
  );
}

function isRuntimePackage(specifier: string) {
  return RUNTIME_PACKAGES.has(specifier) || RUNTIME_ALIASES.test(specifier);
}

function isNodeImport(specifier: string) {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier);
}

function isProcessEnvMember(node: AnyNode) {
  return (
    (node.computed ? staticString(node.property) : node.property?.name) === "env" &&
    node.object?.type === "Identifier" &&
    node.object.name === "process"
  );
}

// `process.env.NODE_ENV` is replaced at build time on both sides.
function isProcessEnvRead(ctx: RuleContext, node: AnyNode) {
  if (!isProcessEnvMember(node)) return false;
  if (ctx.helpers.isTypeOnlyContext(node) || ctx.helpers.hasLocalBinding(node.object)) return false;
  const parent = node.parent ?? node.__doctorParent;
  const access = parent?.type === "MemberExpression" && parent.object === node ? parent : node;
  if (isWriteOnly(access)) return false;
  return (
    access === node || node.computed || access.computed || access.property?.name !== "NODE_ENV"
  );
}

function isWriteOnly(node: AnyNode) {
  const parent = node.parent ?? node.__doctorParent;
  return (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete" && parent.argument === node)
  );
}
