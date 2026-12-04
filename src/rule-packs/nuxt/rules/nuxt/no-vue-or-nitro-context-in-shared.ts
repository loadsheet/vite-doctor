import { builtinModules } from "node:module";
import { parse } from "@vue/compiler-sfc";
import type { Expression } from "oxc-parser";
import { relative, resolve } from "pathe";
import type { ComponentUsageGraph, ImportGraph, RuleContext } from "../../../../core/index.js";
import { isTransformedAppFile, runtimeReads } from "../../../../core/internal/auto-import-edges.js";
import { analyzeScript, scopeDialect } from "../../../../core/internal/script-scope.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { createVueScriptForParsing } from "../../../../core/internal/sfc.js";
import {
  readStaticConfigOptions,
  staticOptionValue,
} from "../../../nitro/rules/nitro-static-config.js";
import { excludesRuntime, scriptParents } from "./runtime-branches.js";
import { NUXT_AUTO_IMPORTS, createRule, namePattern, report } from "./shared.js";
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
  type ImportNode,
} from "./import-boundaries.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

const RULE_ID = "nuxt/shared/no-vue-or-nitro-context-in-shared";
const RUNTIME_PACKAGES = new Set(["vue", "nuxt", "nuxt/app", "h3", "nitropack"]);
const RUNTIME_ALIASES = /^(?:#app|#imports|#ui|nitropack\/runtime|nitro)(?:\/|$)/;
const VUE_PRESET_NAMES =
  "withCtx withDirectives withKeys withMemo withModifiers withScopeId onActivated onBeforeMount onBeforeUnmount onBeforeUpdate onDeactivated onErrorCaptured onMounted onRenderTracked onRenderTriggered onServerPrefetch onUnmounted onUpdated computed customRef isProxy isReactive isReadonly isRef markRaw proxyRefs reactive readonly ref shallowReactive shallowReadonly shallowRef toRaw toRef toRefs triggerRef unref watch watchEffect watchPostEffect watchSyncEffect onWatcherCleanup isShallow effect effectScope getCurrentScope onScopeDispose defineComponent defineAsyncComponent resolveComponent getCurrentInstance h inject hasInjectionContext nextTick provide toValue useModel useAttrs useCssModule useCssVars useSlots useTransitionState useId useTemplateRef useShadowRoot".split(
    " ",
  );
// Bare names that browser polyfill packages also publish, such as `events` or `buffer`; only
// their `node:` form is unambiguous.
const POLYFILLED = new Set(
  "assert buffer console constants crypto domain events http https os path punycode process querystring stream string_decoder sys timers tty url util vm zlib".split(
    " ",
  ),
);
const NODE_BUILTINS = new Set(builtinModules.filter((name) => !POLYFILLED.has(name)));

type Problem = {
  source: Node;
  message: string;
  suggestion: string;
};

const IMPORT_TYPES = [
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "ImportExpression",
] as const;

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
    const hasNodeDependency =
      scriptNodesOfType(script, "MemberExpression").some(isProcessEnvMember) ||
      hasRuntimeImport(script, isNodeImport);
    const graph =
      hasNodeDependency ||
      hasRuntimeImport(script, (specifier) => isAppImport(ctx, specifier, importer))
        ? await ctx.inventory.importGraph()
        : undefined;
    const browserReachable =
      hasNodeDependency && graph && (await hasBrowserImporter(ctx, graph, importer));
    const nodeProblems: Problem[] = [];
    const appImports: { source: Expression; specifier: string }[] = [];
    const emit = ({ source, message, suggestion }: Problem) =>
      report(ctx, source, RULE_ID, "error", "architecture", message, suggestion);

    const visitImport = (node: ImportNode) => {
      const source = importSource(node);
      if (!source) return;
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

    const visitEnv = (source: NodeOf<"MemberExpression">) => {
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
      const firstProblem = nodeProblems.at(0);
      if (firstProblem && browserReachable) {
        for (const problem of nodeProblems) emit(problem);
      } else if (firstProblem) {
        report(
          ctx,
          firstProblem.source,
          RULE_ID,
          "warn",
          "architecture",
          "shared/ code uses Node APIs or reads process.env. Doctor found no app importer reachable from a browser entry in this run.",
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

    const visitCall = (node: NodeOf<"CallExpression" | "NewExpression">) => {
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

function hasRuntimeImport(
  script: RuleContext["file"]["scriptAst"],
  matches: (specifier: string) => boolean,
) {
  return scriptNodesOfType(script, ...IMPORT_TYPES).some((node) => {
    const specifier = staticString(importSource(node));
    return !!specifier && !isTypeOnly(node) && matches(specifier);
  });
}

function isAppImport(ctx: RuleContext, specifier: string, importer: BoundaryFile) {
  const resolved = resolveSpecifier(ctx, specifier, importer);
  return !!resolved && sideOf(resolved, layerFor(ctx, resolved, importer.layers)) === "app";
}

async function hasBrowserImporter(ctx: RuleContext, graph: ImportGraph, importer: BoundaryFile) {
  const { root, nuxt } = ctx.project;
  const manifest = nuxt?.manifest;
  const browserEntries = new Set<string>();
  const serverPlugins = new Set<string>();
  if (manifest?.isCurrent) {
    for (const { file, mode } of manifest.resolvedPlugins ?? [])
      (mode === "server" ? serverPlugins : browserEntries).add(resolve(root, file));
    for (const { file, mode } of manifest.pages ?? [])
      if (file && mode !== "server") browserEntries.add(resolve(root, file));
    for (const file of manifest.resolvedMiddleware ?? []) browserEntries.add(resolve(root, file));
    const registrations = manifest.resolvedComponents ?? [...(nuxt?.components.values() ?? [])];
    const globalNames = new Set(
      registrations.filter((entry) => entry.global).map(({ name }) => name),
    );
    for (const { name, file, mode } of registrations)
      if ((mode === "all" || mode === "client") && globalNames.has(name))
        browserEntries.add(resolve(root, file));
  }
  if (browserEntries.has(importer.file)) return true;
  const paths = [importer.file];
  const visited = new Set(paths);
  const visit = (from: string) => {
    if (
      visited.has(from) ||
      serverPlugins.has(from) ||
      /\.(?:server|island)(?:\.global)?\.[^/]+$/.test(from)
    )
      return false;
    if (TEST_FILE.test(relative(root, from))) return false;
    const layer = layerFor(ctx, from, importer.layers);
    if (sideOf(from, layer) === "server") return false;
    if (browserEntries.has(from) || isConventionalBrowserEntry(from, layer)) return true;
    visited.add(from);
    paths.push(from);
    return false;
  };
  let components: ComponentUsageGraph | undefined;
  for (const file of paths) {
    for (const edge of graph.importersOf(file)) {
      if (edge.typeOnly || edge.clientReachable === false || visited.has(edge.from)) continue;
      const { from, range } = edge;
      if (edge.kind === "dynamic-import" && range && serverOnlyImports(ctx, from).has(range.start))
        continue;
      if (visit(from)) return true;
    }
    if (file.endsWith(".vue")) {
      components ??= await ctx.inventory.componentUsage();
      for (const edge of components.components.get(file)?.callers ?? []) {
        if (edge.nuxtRuntimeBinding && edge.nuxtMode !== "server" && visit(edge.from)) return true;
      }
    }
  }
  return false;
}

function isConventionalBrowserEntry(file: string, layer: BoundaryFile["layer"]) {
  const srcDir = layer.srcDir;
  const dirs = srcDir ? [srcDir] : [resolve(layer.root, "app"), layer.root];
  return dirs.some((dir) => {
    const path = relative(dir, file);
    return (
      /^(?:(?:app|error)\.vue|(?:pages|layouts)\/.+\.vue)$/.test(path) ||
      /^(?:plugins\/(?:[^/]+\/index|[^/]+)|middleware\/[^/]+)\.[cm]?[jt]sx?$/.test(path)
    );
  });
}

function serverOnlyImports(ctx: RuleContext, file: string): Set<number> {
  const key = `${RULE_ID}:server-only-imports:${file}`;
  const cached = ctx.cache.get<Set<number>>(key);
  if (cached) return cached;
  const serverOnly = new Set<number>();
  ctx.cache.set(key, serverOnly);
  const text = ctx.fs.readText(file);
  if (!text) return serverOnly;
  const script = file.endsWith(".vue")
    ? createVueScriptForParsing(parse(text, { filename: file }).descriptor, text)
    : undefined;
  const scope = analyzeScript(
    script?.text ?? text,
    scopeDialect(file, script?.lang === "jsx" || script?.lang === "tsx"),
  );
  if (!scope) return serverOnly;
  const parents = scriptParents(scope);
  for (const node of scriptNodesOfType(scope.ast, "ImportExpression"))
    if (excludesRuntime(parents, node, scope, "client", () => false)) serverOnly.add(node.start);
  return serverOnly;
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
  const nuxt = ctx.project.nuxt;
  if (!nuxt || !isTransformedAppFile(file, nuxt)) return false;
  if (
    nuxt.autoImportsAuthoritative
      ? !nuxt.autoImportEnabled
      : staticOptionValue(
          readStaticConfigOptions(ctx, "nuxt"),
          (path) => path.join(".") === "imports.autoImport",
        ) === false
  )
    return false;
  const key = `${RULE_ID}:framework-auto-imports`;
  let names = ctx.cache.get<{ pattern: RegExp; values: Set<string> }>(key);
  if (!names) {
    const entries = nuxt.runtimeAutoImportEntries ?? nuxt.autoImportEntries ?? [];
    const registry = new Map(
      entries.filter((entry) => !entry.type).map((entry) => [entry.as ?? entry.name, entry]),
    );
    const values = new Set(
      nuxt.autoImportsAuthoritative ? [] : [...NUXT_AUTO_IMPORTS, ...VUE_PRESET_NAMES],
    );
    if (nuxt.autoImportsAuthoritative || !nuxt.manifest?.hasManifest) {
      for (const [name, entry] of registry) {
        if (
          isRuntimePackage(entry.from) ||
          /(?:^|\/)node_modules\/(?:vue|nuxt|h3|nitropack)(?:\/|$)/.test(entry.from)
        )
          values.add(name);
      }
    }
    if (!values.size) return false;
    names = { pattern: namePattern([...values]), values };
    ctx.cache.set(key, names);
  }
  const text = ctx.fs.readText(file);
  if (!text || /@(?:unimport|imports)-disable\b/.test(text)) return false;
  if (!text.includes("\\u") && !names.pattern.test(text)) return false;
  const scope = analyzeScript(text, scopeDialect(file));
  return (
    !!scope && runtimeReads(scope).some((reference) => names.values.has(reference.identifier.name))
  );
}

function isRuntimePackage(specifier: string) {
  return RUNTIME_PACKAGES.has(specifier) || RUNTIME_ALIASES.test(specifier);
}

function isNodeImport(specifier: string) {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier);
}

function isProcessEnvMember(node: NodeOf<"MemberExpression">) {
  return (
    (node.computed ? staticString(node.property) : node.property.name) === "env" &&
    node.object.type === "Identifier" &&
    node.object.name === "process"
  );
}

// `process.env.NODE_ENV` is replaced at build time on both sides.
function isProcessEnvRead(ctx: RuleContext, node: NodeOf<"MemberExpression">) {
  if (!isProcessEnvMember(node)) return false;
  if (ctx.helpers.isTypeOnlyContext(node) || ctx.helpers.hasLocalBinding(node.object)) return false;
  const parent = node.parent ?? parentOf(node);
  const access = parent?.type === "MemberExpression" && parent.object === node ? parent : node;
  if (isWriteOnly(access)) return false;
  return access === node || node.computed || access.computed || access.property.name !== "NODE_ENV";
}

function isWriteOnly(node: Node) {
  const parent = node.parent ?? parentOf(node);
  return (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete" && parent.argument === node)
  );
}
