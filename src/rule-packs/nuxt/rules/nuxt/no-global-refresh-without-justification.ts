import type { RuleContext } from "../../../../core/index.js";
import { resolveLexicalBinding } from "../../../../core/internal/request-values.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { nuxtSourcePath } from "./file-classification.js";
import {
  createRule,
  findAncestor,
  isExplicitPlugin,
  nearestFunctionOrProgram,
  report,
  resolveSameFile,
} from "./shared.js";
import { hasGlobalRefreshIntentionalMarker, isInsideRouteHook } from "./async-data.js";
import {
  isFunctionNode,
  parentOf,
  coercedPropertyKey,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

export const noGlobalRefreshWithoutJustification = createRule({
  meta: {
    id: "nuxt/no-global-refresh-without-justification",
    title: "Avoid unscoped refreshNuxtData calls",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/utils/refresh-nuxt-data#refresh-all-data",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["refreshNuxtData"] },
  },
  create(ctx) {
    const lifecycle = fileLifecycle(ctx);
    const entrypointsByProgram = new WeakMap<Node, Set<Node>>();
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "refreshNuxtData")) return;
        if (node.arguments.length > 0) return;
        if (hasGlobalRefreshIntentionalMarker(ctx, node)) return;
        const owner = nearestFunctionOrProgram(node);
        let highBlastRadius = isInsideRouteHook(ctx, node);
        if (!highBlastRadius && owner?.type === "Program") {
          highBlastRadius = lifecycle !== undefined;
        } else if (!highBlastRadius && owner) {
          const program = findAncestor(owner, (parent) => parent.type === "Program");
          if (program?.type === "Program") {
            let entrypoints = entrypointsByProgram.get(program);
            if (!entrypoints) {
              entrypoints = collectEntrypoints(program, lifecycle);
              entrypointsByProgram.set(program, entrypoints);
            }
            highBlastRadius = entrypoints.has(owner);
          }
        }
        report(
          ctx,
          node,
          "nuxt/no-global-refresh-without-justification",
          highBlastRadius ? "error" : "warn",
          "fetching",
          "refreshNuxtData() without keys refreshes every active async-data entry.",
          "Pass a specific key or key list. If global refresh is intentional, add a nuxt-doctor: global-refresh-intentional comment.",
        );
      },
    };
  },
});

type Lifecycle = "defineNuxtPlugin" | "defineNuxtRouteMiddleware";

function fileLifecycle(ctx: RuleContext): Lifecycle | undefined {
  const manifest = ctx.project.nuxt?.manifest;
  if (
    manifest?.resolvedPlugins?.some(({ file }) => resolveSameFile(file, ctx.file.path)) ??
    (manifest?.isCurrent && isExplicitPlugin(ctx))
  ) {
    return "defineNuxtPlugin";
  }
  if (manifest?.resolvedMiddleware?.some((file) => resolveSameFile(file, ctx.file.path))) {
    return "defineNuxtRouteMiddleware";
  }
  const directory = /^(plugins|middleware)\/[^/]+(?:\/index)?\.[cm]?[jt]sx?$/.exec(
    nuxtSourcePath(ctx) ?? "",
  )?.[1];
  if (directory === "plugins" && manifest?.resolvedPlugins === undefined) {
    return "defineNuxtPlugin";
  }
  if (directory === "middleware" && manifest?.resolvedMiddleware === undefined) {
    return "defineNuxtRouteMiddleware";
  }
}

function collectEntrypoints(
  program: NodeOf<"Program">,
  lifecycle: Lifecycle | undefined,
): Set<Node> {
  const entrypoints = new Set<Node>();
  const addEntrypoint = (input: Node | undefined, kind: Lifecycle) => {
    let value = resolveLocalValue(input);
    const seen = new Set<Node>();
    while (value?.type === "CallExpression" && registrationName(value.callee) === kind) {
      if (seen.has(value)) return;
      seen.add(value);
      value = resolveLocalValue(value.arguments.at(0));
      if (kind === "defineNuxtPlugin" && value?.type === "ObjectExpression") {
        value = resolveLocalValue(effectiveSetup(value));
        break;
      }
    }
    if (isFunctionNode(value)) entrypoints.add(value);
  };

  if (lifecycle) {
    for (const statement of program.body) {
      if (statement.type === "ExportDefaultDeclaration") {
        addEntrypoint(statement.declaration, lifecycle);
      }
      if (
        statement.type !== "ExportNamedDeclaration" ||
        statement.exportKind === "type" ||
        statement.source
      )
        continue;
      for (const { exported, exportKind, local } of statement.specifiers) {
        if (
          exportKind !== "type" &&
          (exported.type === "Literal" ? exported.value : exported.name) === "default"
        ) {
          addEntrypoint(local, lifecycle);
        }
      }
    }
  }

  for (const call of scriptNodesOfType(program, "CallExpression")) {
    if (registrationName(call.callee) === "addRouteMiddleware") {
      addEntrypoint(call.arguments.at(1) ?? call.arguments.at(0), "defineNuxtRouteMiddleware");
    }
  }
  return entrypoints;
}

/** The plugin's `setup` value: `null` when it cannot be read, `undefined` when there is none. */
function effectiveSetup(plugin: NodeOf<"ObjectExpression">): Node | null | undefined {
  for (const property of plugin.properties.toReversed()) {
    if (property.type === "SpreadElement") {
      const source = unwrapExpression(property.argument, TYPE_PARENS_CHAIN);
      if (source.type !== "ObjectExpression") return null;
      const setup = effectiveSetup(source);
      if (setup !== undefined) return setup;
      continue;
    }
    const name = coercedPropertyKey(property.key, property.computed, TYPE_PARENS_CHAIN);
    if (name === undefined) return null;
    if (name === "setup") return property.kind === "init" ? property.value : null;
  }
  return undefined;
}

function resolveLocalValue(input: Node | null | undefined): Node | null {
  let value = unwrapExpression(input, TYPE_PARENS_CHAIN);
  const seen = new Set<Node>();
  while (value?.type === "Identifier") {
    const binding = resolveLexicalBinding(value);
    if (binding?.type === "FunctionDeclaration" || binding?.type === "FunctionExpression") {
      return binding;
    }
    const declaration = parentOf(binding);
    if (
      binding?.type !== "VariableDeclarator" ||
      binding.id.type !== "Identifier" ||
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const" ||
      seen.has(binding)
    ) {
      return null;
    }
    seen.add(binding);
    value = unwrapExpression(binding.init, TYPE_PARENS_CHAIN);
  }
  return value ?? null;
}

const REGISTRATION_NAMES = new Set([
  "defineNuxtPlugin",
  "defineNuxtRouteMiddleware",
  "addRouteMiddleware",
]);
const NUXT_SOURCES = new Set([
  "#app",
  "#app/nuxt",
  "#app/composables/router",
  "#imports",
  "nuxt/app",
]);

function registrationName(input: Node): string | undefined {
  const callee = unwrapExpression(input, TYPE_PARENS_CHAIN);
  if (callee.type !== "Identifier") return;
  const binding = resolveLexicalBinding(callee);
  if (!binding) return REGISTRATION_NAMES.has(callee.name) ? callee.name : undefined;
  const declaration = parentOf(binding);
  if (
    binding.type === "ImportSpecifier" &&
    declaration?.type === "ImportDeclaration" &&
    NUXT_SOURCES.has(declaration.source.value) &&
    binding.imported.type === "Identifier" &&
    REGISTRATION_NAMES.has(binding.imported.name)
  ) {
    return binding.imported.name;
  }
}
