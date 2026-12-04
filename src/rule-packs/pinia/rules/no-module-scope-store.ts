import type { Argument } from "oxc-parser";
import { relative } from "pathe";
import { createRule, type NuxtProjectInfo, type RuleContext } from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import { isPiniaSource, nuxtForFile } from "./shared.js";
import {
  calleeBinding,
  collectStores,
  findStoreCalls,
  implicitImportsEnabled,
  storeRange,
  type StoreCall,
} from "./store-inventory.js";
import {
  scopeNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  scopeProgram,
} from "../../../core/ast.js";

const RULE_ID = "pinia/stores/no-module-scope-store";

export const noModuleScopeStore = createRule({
  meta: {
    id: RULE_ID,
    title: "Call stores inside setup or functions, not at module scope",
    description:
      "Report useXStore() calls that run when a module is first imported instead of inside setup, a composable, an action, or a callback.",
    why: 'useXStore() finds its Pinia instance through the current app\'s injection context, falling back to the active Pinia. At module scope there is no app context: before app.use(pinia) runs, Pinia throws "getActivePinia()" was called but there was no active Pinia, and with server-side rendering the module runs once per server process, so every request shares the store it got.',
    recommendedReplacement:
      "Move the useXStore() call into the function that needs the store: <script setup>, setup(), a composable, a store action, a router guard, or a Nuxt plugin or middleware callback.",
    examples: [
      {
        title: "Call the store inside the guard that uses it",
        language: "ts",
        invalid:
          "const user = useUserStore()\n\nrouter.beforeEach((to) => {\n  if (to.meta.requiresAuth && !user.isLoggedIn) return '/login'\n})",
        valid:
          "router.beforeEach((to) => {\n  const user = useUserStore()\n  if (to.meta.requiresAuth && !user.isLoggedIn) return '/login'\n})",
      },
    ],
    category: "stores",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    diagnosticCodes: ["PINIA0006"],
    docsUrl: "https://pinia.vuejs.org/core-concepts/outside-component-usage.html",
    execution: "workspace",
    cacheScope: "none",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph", "runtime"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const collection = await collectStores(ctx);
        if (!collection.stores.length) return;
        const serverReachable = nuxtServerReachability(ctx);
        for (const call of await findStoreCalls(ctx, collection)) {
          if (call.context !== "module") continue;
          const argument = call.call.arguments.at(0);
          if (argument && !isMissingInstance(call, argument)) continue;
          const nuxt = nuxtForFile(ctx, call.file);
          const active = hasPriorActivation(ctx, call);
          const server = await serverReachable(nuxt, call.file);
          if (active && !server) continue;
          const consequences = [];
          if (!active)
            consequences.push(
              'If the module is imported before app.use(pinia), Pinia throws "getActivePinia()" was called but there was no active Pinia.',
            );
          if (server)
            consequences.push(
              "If this module runs during server-side rendering, every request shares the store it got.",
            );
          const id = call.store.located.store.id;
          const callee = unwrapExpression(call.call.callee, TYPE_AND_PARENS);
          const name = call.text.slice(callee.start, callee.end);
          const byName = call.byName
            ? ` Doctor found no import of the store here, so it matched the call to the only store exported under that name, as an auto-import from @pinia/nuxt or unplugin-auto-import would resolve it.`
            : "";
          const range = storeRange(ctx, call.file, call.text, call.call);
          ctx.report(
            diagnostics.PINIA0006({
              why: `${name}() for store "${id}" runs at module scope, when this module is first imported, outside any component setup or app context. ${consequences.join(" ")}${byName}`,
              fix: `Move ${name}() into the function that uses the store, such as <script setup>, a composable, an action, a router guard, or a plugin or middleware callback.`,
            }),
            {
              ruleId: RULE_ID,
              severity: ctx.severity,
              category: "stores",
              file: call.file,
              range,
              confidence: call.byName ? "heuristic-medium" : "heuristic-high",
              evidence: [
                {
                  kind: "ast",
                  file: call.file,
                  range,
                  summary: `Module-scope call to store "${id}" defined in ${relative(ctx.project.root, call.store.located.module.file)}.`,
                },
              ],
            },
          );
        }
      },
    };
  },
});

function nuxtServerReachability(ctx: RuleContext) {
  const entries = new Map<NuxtProjectInfo, Set<string>>();
  return async (nuxt: NuxtProjectInfo | undefined, file: string): Promise<boolean> => {
    if (!nuxt?.manifest?.isCurrent || nuxt.ssr === false) return false;
    let roots = entries.get(nuxt);
    if (!roots) {
      roots = new Set(nuxt.manifest.serverAppEntryFiles);
      entries.set(nuxt, roots);
    }
    if (!roots.size) return false;
    const graph = await ctx.inventory.importGraph();
    const pending = [file];
    const visited = new Set(pending);
    for (const path of pending) {
      if (roots.has(path)) return true;
      for (const edge of graph.importersOf(path)) {
        if (edge.typeOnly || edge.kind === "dynamic-import" || visited.has(edge.from)) continue;
        visited.add(edge.from);
        pending.push(edge.from);
      }
    }
    return false;
  };
}

function isMissingInstance(call: StoreCall, argument: Argument): boolean {
  const node = unwrapExpression(argument, TYPE_AND_PARENS);
  return (
    (node.type === "Literal" && !node.value) ||
    (node.type === "UnaryExpression" && node.operator === "void") ||
    (node.type === "Identifier" &&
      node.name === "undefined" &&
      !call.source.scope.references.get(node)?.resolved?.defs.length)
  );
}

function hasPriorActivation(ctx: RuleContext, call: StoreCall): boolean {
  const { scope } = call.source;
  const nuxt = nuxtForFile(ctx, call.file);
  const implicit = implicitImportsEnabled(ctx, call.file);
  function api(node: Node | null | undefined) {
    return node?.type === "CallExpression"
      ? calleeBinding(unwrapExpression(node.callee, TYPE_AND_PARENS), scope, nuxt, implicit)
      : undefined;
  }
  function initializer(value: Node | undefined, before: number) {
    const node = unwrapExpression(value, TYPE_AND_PARENS);
    if (node?.type !== "Identifier") return node;
    const definitions = scope.references.get(node)?.resolved?.defs;
    const definition = definitions?.length === 1 ? definitions[0] : undefined;
    return definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id === definition.name &&
      scopeNode(definition.node).end < before
      ? unwrapExpression(scopeNode(definition.node.init), TYPE_AND_PARENS)
      : undefined;
  }
  function testingPinia(node: Node | null | undefined) {
    const binding = api(node);
    return binding?.from === "@pinia/testing" && binding.name === "createTestingPinia";
  }
  function piniaInstance(value: Node | undefined, before: number) {
    const init = initializer(value, before);
    const binding = api(init);
    return (binding?.name === "createPinia" && isPiniaSource(binding.from)) || testingPinia(init);
  }
  let active = false;
  for (const statement of scopeProgram(scope).body) {
    if (statement.end > call.call.start) break;
    if (call.contextOf(statement) !== "module") continue;
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration") {
      if (
        declaration.declarations.some((item) =>
          testingPinia(unwrapExpression(item.init, TYPE_AND_PARENS)),
        )
      )
        active = true;
      continue;
    }
    if (statement.type !== "ExpressionStatement") continue;
    const expression = unwrapExpression(statement.expression, TYPE_AND_PARENS);
    if (expression.type !== "CallExpression" || expression.optional) continue;
    const binding = api(expression);
    if (testingPinia(expression)) active = true;
    else if (binding?.name === "setActivePinia" && isPiniaSource(binding.from))
      active = piniaInstance(expression.arguments.at(0), expression.start);
    else {
      const callee = unwrapExpression(expression.callee, TYPE_AND_PARENS);
      if (
        callee.type !== "MemberExpression" ||
        callee.optional ||
        callee.computed ||
        callee.property.name !== "use"
      )
        continue;
      const receiver = api(initializer(callee.object, expression.start));
      if (
        receiver?.from === "vue" &&
        ["createApp", "createSSRApp"].includes(receiver.name) &&
        piniaInstance(expression.arguments.at(0), expression.start)
      )
        active = true;
    }
  }
  return active;
}
