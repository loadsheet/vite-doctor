import { resolveLexicalBinding } from "../../../../core/internal/request-values.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { AnyNode, createRule, findAncestor, nearestFunctionOrProgram, report } from "./shared.js";
import {
  hasGlobalRefreshIntentionalMarker,
  isFunctionNode,
  isInsideRouteHook,
  propertyKeyName,
  unwrapExpression,
} from "./async-data.js";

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
    const lifecycleFile = /(^|\/)(plugins|middleware)\//.test(ctx.file.relativePath);
    const entrypointsByProgram = new WeakMap<object, Set<AnyNode>>();
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "refreshNuxtData")) return;
        if ((node.arguments?.length ?? 0) > 0) return;
        if (hasGlobalRefreshIntentionalMarker(ctx, node)) return;
        const owner = nearestFunctionOrProgram(node);
        let highBlastRadius = isInsideRouteHook(ctx, node);
        if (!highBlastRadius && owner?.type === "Program") {
          highBlastRadius = lifecycleFile;
        } else if (!highBlastRadius && owner) {
          const program = findAncestor(owner, (parent) => parent.type === "Program");
          if (program) {
            let entrypoints = entrypointsByProgram.get(program);
            if (!entrypoints) {
              entrypoints = collectEntrypoints(program, lifecycleFile);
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

function collectEntrypoints(program: AnyNode, lifecycleFile: boolean): Set<AnyNode> {
  const entrypoints = new Set<AnyNode>();
  const addFunction = (input: AnyNode) => {
    const value = resolveLocalValue(input);
    if (isFunctionNode(value)) entrypoints.add(value);
  };

  if (lifecycleFile) {
    for (const statement of program.body) {
      if (statement.type === "ExportDefaultDeclaration") addFunction(statement.declaration);
      if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
      for (const specifier of statement.specifiers ?? []) {
        if ((specifier.exported.name ?? specifier.exported.value) === "default") {
          addFunction(specifier.local);
        }
      }
    }
  }

  for (const call of scriptNodesOfType(program, "CallExpression")) {
    const name = registrationName(call.callee);
    const [first, second] = call.arguments;
    if (name === "addRouteMiddleware") {
      addFunction(second ?? first);
    } else if (lifecycleFile && name === "defineNuxtRouteMiddleware") {
      addFunction(first);
    } else if (lifecycleFile && name === "defineNuxtPlugin") {
      const plugin = resolveLocalValue(first);
      if (isFunctionNode(plugin)) entrypoints.add(plugin);
      if (plugin?.type !== "ObjectExpression") continue;
      const setup = plugin.properties.findLast(
        (property: AnyNode) =>
          property.type === "Property" && propertyKeyName(property) === "setup",
      );
      if (setup?.kind === "init") addFunction(setup.value);
    }
  }
  return entrypoints;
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
      binding.__doctorParent?.kind !== "const" ||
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
    NUXT_SOURCES.has(binding.__doctorParent?.source?.value) &&
    REGISTRATION_NAMES.has(binding.imported.name)
  ) {
    return binding.imported.name;
  }
}
