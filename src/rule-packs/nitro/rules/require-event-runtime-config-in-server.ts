import type { RuleContext } from "../../../core/index.js";
import {
  fileTextScope,
  type ScopeReference,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import {
  memberName,
  nitroHandlerFunction,
  nitroHandlerFunctions,
  resolvesToImport,
  resolvedVariable,
  walk,
} from "./nitro-handlers.js";
import { type AnyNode, createRule, isNitroRouteFile, isNitroServerFile, report } from "./shared.js";
import { unwrapExpression, TYPE_PARENS_CHAIN } from "../../../core/ast.js";

export const requireEventRuntimeConfigInServer = createRule({
  meta: {
    id: "nitro/runtime/require-event-runtime-config-in-server",
    title: "Pass event to useRuntimeConfig in server handlers",
    description: "Read runtime config with the Nitro event inside server handlers.",
    why: "Passing the event lets Nitro resolve request-aware runtime config consistently in server code.",
    recommendedReplacement: "Use useRuntimeConfig(event).",
    category: "runtime-config",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://v2.nitro.build/guide/configuration#runtime-configuration",
    requires: { script: true, nitro: true },
    prefilter: { calls: ["useRuntimeConfig"] },
    applicability: { runtimes: { nitro: ">=2 <3" } },
  },
  create(ctx) {
    const path = ctx.file.relativePath.replace(/\\/g, "/");
    const nitroUtility =
      ctx.project.framework === "nitro" &&
      /^(?:server\/)?(?:plugins|utils)\/.+\.[cm]?[jt]s$/.test(path);
    if (!isNitroServerFile(ctx) && !nitroUtility) return;
    const isRouteOrMiddleware =
      isNitroRouteFile(ctx) || /^(?:(?:app\/)?server\/)?middleware\//.test(path);
    let requestScope: ReturnType<typeof collectRequestScope> | undefined;
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useRuntimeConfig")) return;
        if (node.callee?.type !== "Identifier" || node.arguments?.length) return;
        requestScope ??= collectRequestScope(ctx, isRouteOrMiddleware);
        const advice = requestScope?.get(node.callee.start);
        if (!advice) return;
        report(
          ctx,
          node,
          "nitro/runtime/require-event-runtime-config-in-server",
          "warn",
          "runtime-config",
          "Server handlers should read runtime config with the request event.",
          advice,
        );
      },
    };
  },
});

const RUNTIME_MODULES = new Set(["nitropack/runtime", "#imports", "#internal/nitro"]);
const RUNTIME_CONFIG_MODULES = new Set([...RUNTIME_MODULES, "nitropack/runtime/config"]);

function collectRequestScope(ctx: RuleContext, isRouteOrMiddleware: boolean) {
  const advice = new Map<number, string>();
  const scope = fileTextScope(ctx);
  if (!scope) return advice;
  const registered = isRouteOrMiddleware ? nitroHandlerFunctions(scope) : [];
  const handlers = new Set(registered);
  const pluginApps = new Set<ScopeVariable>();
  const calls: AnyNode[] = [];
  const names = new Set<string>();
  walk(scope, scope.ast, (node) => {
    if (node.type === "Identifier") names.add(node.name);
    if (node.type !== "CallExpression") return;
    calls.push(node);
    const handler = nitroHandlerFunction(scope, node);
    if (handler) handlers.add(handler);
    if (
      !resolvesToImport(
        scope,
        unwrapExpression(node.callee, TYPE_PARENS_CHAIN),
        "defineNitroPlugin",
        RUNTIME_MODULES,
      )
    )
      return;
    const plugin = nitroHandlerFunction(scope, node.arguments[0]);
    const app = parameterBinding(scope, plugin, plugin?.params[0]);
    if (app) pluginApps.add(app);
  });
  for (const call of calls) {
    const hook = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
    const hooks = unwrapExpression(hook?.object, TYPE_PARENS_CHAIN);
    const app = resolvedVariable(scope, unwrapExpression(hooks?.object, TYPE_PARENS_CHAIN));
    if (
      app &&
      pluginApps.has(app) &&
      memberName(hook) === "hook" &&
      memberName(hooks) === "hooks" &&
      call.arguments[0]?.type === "Literal" &&
      call.arguments[0].value === "request"
    ) {
      const handler = nitroHandlerFunction(scope, call.arguments[1]);
      if (handler) handlers.add(handler);
    }
  }
  let newName = "event";
  for (let suffix = 2; names.has(newName); suffix++) newName = `event${suffix}`;

  for (const call of calls) {
    const callee = call.callee;
    if (
      callee?.type !== "Identifier" ||
      callee.name !== "useRuntimeConfig" ||
      call.arguments.length
    )
      continue;
    const reference = scope.references.get(callee);
    if (!reference || !resolvesToImport(scope, callee, "useRuntimeConfig", RUNTIME_CONFIG_MODULES))
      continue;
    for (
      let lexical: ScopeReference["from"] | null = reference.from;
      lexical;
      lexical = lexical.upper
    ) {
      const fn = lexical.block;
      if (
        (fn.type !== "FunctionDeclaration" &&
          fn.type !== "FunctionExpression" &&
          fn.type !== "ArrowFunctionExpression") ||
        call.range[0] < fn.body.range[0]
      )
        continue;
      const handler = handlers.has(fn);
      const params = handler
        ? fn.params.slice(0, 1)
        : fn.params.filter((param: AnyNode) => isH3EventParameter(scope, param));
      const event = params
        .map((param: AnyNode) => parameterBinding(scope, fn, param))
        .find(
          (param: ScopeVariable | undefined) =>
            param && visibleValue(reference, param.name) === param,
        );
      if (event) {
        advice.set(callee.range[0], `Use useRuntimeConfig(${event.name}).`);
        break;
      }
      if (handler && isRouteOrMiddleware && !fn.params.length) {
        advice.set(
          callee.range[0],
          `Add ${newName} as a handler parameter and pass it to useRuntimeConfig(${newName}).`,
        );
        break;
      }
    }
  }
  return advice;
}

function parameterBinding(scope: ScriptScope, fn: AnyNode, param: AnyNode) {
  if (param?.type !== "Identifier") return;
  const binding = scope.scopeManager
    .getDeclaredVariables(fn)
    .find(
      (variable) =>
        variable.defs.length === 1 &&
        variable.defs[0]?.type === "Parameter" &&
        variable.defs[0].name === param,
    );
  return binding && !binding.references.some((reference) => reference.isWrite())
    ? binding
    : undefined;
}

function visibleValue(reference: ScopeReference, name: string) {
  for (
    let lexical: ScopeReference["from"] | null = reference.from;
    lexical;
    lexical = lexical.upper
  ) {
    const variable = lexical.set.get(name);
    if (variable?.isValueVariable) return variable;
  }
}

function isH3EventParameter(scope: ScriptScope, param: AnyNode) {
  const annotation = param?.typeAnnotation?.typeAnnotation;
  const name = annotation?.typeName;
  if (annotation?.type !== "TSTypeReference" || name?.type !== "Identifier") return false;
  return resolvedVariable(scope, name)?.defs.some(
    (definition) =>
      definition.type === "ImportBinding" &&
      definition.parent.type === "ImportDeclaration" &&
      ["h3", "nitro/h3"].includes(String(definition.parent.source.value)) &&
      definition.node.type === "ImportSpecifier" &&
      (definition.node.imported.type === "Identifier"
        ? definition.node.imported.name
        : definition.node.imported.value) === "H3Event",
  );
}
