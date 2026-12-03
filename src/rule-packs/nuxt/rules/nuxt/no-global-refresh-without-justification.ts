import type { RuleContext } from "../../../../core/index.js";
import { resolveLexicalBinding } from "../../../../core/internal/request-values.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { nuxtSourcePath } from "./file-classification.js";
import {
  AnyNode,
  createRule,
  findAncestor,
  isExplicitPlugin,
  nearestFunctionOrProgram,
  report,
  resolveSameFile,
} from "./shared.js";
import {
  hasGlobalRefreshIntentionalMarker,
  isFunctionNode,
  isInsideRouteHook,
  propertyKeyName,
  unwrapExpression,
} from "./async-data.js";
import { parentOf } from "../../../../core/ast.js";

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
    const entrypointsByProgram = new WeakMap<object, Set<AnyNode>>();
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "refreshNuxtData")) return;
        if ((node.arguments?.length ?? 0) > 0) return;
        if (hasGlobalRefreshIntentionalMarker(ctx, node)) return;
        const owner = nearestFunctionOrProgram(node);
        let highBlastRadius = isInsideRouteHook(ctx, node);
        if (!highBlastRadius && owner?.type === "Program") {
          highBlastRadius = lifecycle !== undefined;
        } else if (!highBlastRadius && owner) {
          const program = findAncestor(owner, (parent) => parent.type === "Program");
          if (program) {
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

function collectEntrypoints(program: AnyNode, lifecycle: Lifecycle | undefined): Set<AnyNode> {
  const entrypoints = new Set<AnyNode>();
  const addEntrypoint = (input: AnyNode, kind: Lifecycle) => {
    let value = resolveLocalValue(input);
    const seen = new Set<AnyNode>();
    while (value?.type === "CallExpression" && registrationName(value.callee) === kind) {
      if (seen.has(value)) return;
      seen.add(value);
      value = resolveLocalValue(value.arguments[0]);
      if (kind === "defineNuxtPlugin" && value?.type === "ObjectExpression") {
        value = resolveLocalValue(effectiveSetup(value));
        break;
      }
    }
    if (isFunctionNode(value)) entrypoints.add(value);
  };

  if (lifecycle) {
    for (const statement of program.body) {
      if (statement.exportKind === "type") continue;
      if (statement.type === "ExportDefaultDeclaration") {
        addEntrypoint(statement.declaration, lifecycle);
      }
      if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
      for (const specifier of statement.specifiers ?? []) {
        if (
          specifier.exportKind !== "type" &&
          (specifier.exported.name ?? specifier.exported.value) === "default"
        ) {
          addEntrypoint(specifier.local, lifecycle);
        }
      }
    }
  }

  for (const call of scriptNodesOfType(program, "CallExpression")) {
    if (registrationName(call.callee) === "addRouteMiddleware") {
      const [first, second] = call.arguments;
      addEntrypoint(second ?? first, "defineNuxtRouteMiddleware");
    }
  }
  return entrypoints;
}

function effectiveSetup(plugin: AnyNode): AnyNode {
  for (const property of plugin.properties.toReversed()) {
    if (property.type === "SpreadElement") {
      const source = unwrapExpression(property.argument);
      if (source?.type !== "ObjectExpression") return null;
      const setup = effectiveSetup(source);
      if (setup !== undefined) return setup;
      continue;
    }
    if (property.type !== "Property") return null;
    const name = propertyKeyName(property);
    if (name === null) return null;
    if (name === "setup") return property.kind === "init" ? property.value : null;
  }
  return undefined;
}

function resolveLocalValue(input: AnyNode): AnyNode {
  let value = unwrapExpression(input);
  const seen = new Set<AnyNode>();
  while (value?.type === "Identifier") {
    const binding = resolveLexicalBinding(value);
    if (binding?.type === "FunctionDeclaration" || binding?.type === "FunctionExpression") {
      return binding;
    }
    if (
      binding?.type !== "VariableDeclarator" ||
      binding.id.type !== "Identifier" ||
      parentOf(binding)?.kind !== "const" ||
      seen.has(binding)
    ) {
      return null;
    }
    seen.add(binding);
    value = unwrapExpression(binding.init);
  }
  return value;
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

function registrationName(input: AnyNode): string | undefined {
  const callee = unwrapExpression(input);
  if (callee?.type !== "Identifier") return;
  const binding = resolveLexicalBinding(callee);
  if (!binding) return REGISTRATION_NAMES.has(callee.name) ? callee.name : undefined;
  if (
    binding.type === "ImportSpecifier" &&
    NUXT_SOURCES.has(parentOf(binding)?.source?.value) &&
    REGISTRATION_NAMES.has(binding.imported.name)
  ) {
    return binding.imported.name;
  }
}
