import type { SFCDescriptor, SFCScriptBlock } from "@vue/compiler-sfc";
import { scriptScope, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import { isNode, scopeProgram, type Node, type NodeOf } from "../../../../core/ast.js";
import { memberName } from "./vue-api.js";
import { type RuleContext } from "../../../../core/index.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

export const definePropsWatchGetter = createRule({
  meta: {
    id: "vue/reactivity/defineprops-watch-getter",
    title: "Watch destructured props with a getter",
    category: "reactivity",
    severity: "error",
    confidence: "proven",
    fixable: "safe",
    docsUrl: "https://vuejs.org/api/sfc-script-setup.html#reactive-props-destructure",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const setup = descriptor?.scriptSetup;
    if (!setup) return;
    let propArguments: Set<number> | undefined;
    return {
      CallExpression(node) {
        const id = node.arguments.at(0);
        if (
          id?.type === "Identifier" &&
          (propArguments ??= propWatchArguments(ctx, setup, descriptor.script)).has(id.start)
        ) {
          ctx.report(
            diagnostics.VUE0005({
              why: `watch(${id.name}, ...) passes the current prop value. Use a getter so Vue tracks the destructured prop.`,
              fix: `Use watch(() => ${id.name}, ...).`,
            }),
            {
              ruleId: "vue/reactivity/defineprops-watch-getter",
              severity: "error",
              category: "reactivity",
              file: ctx.file.path,
              range: ctx.range(id),
              fix: {
                kind: "safe",
                edits: [{ range: { start: id.start, end: id.end }, text: `() => ${id.name}` }],
              },
            },
          );
        }
      },
    };
  },
});

function propWatchArguments(
  ctx: RuleContext,
  setup: SFCScriptBlock,
  script: SFCScriptBlock | null,
): Set<number> {
  const setupScope = scriptScope(
    ctx,
    setup.content,
    ["jsx", "tsx"].includes(setup.lang ?? "") ? "tsx" : "ts",
  );
  const moduleScope = script ? scriptScope(ctx, script.content, "ts") : undefined;
  if (!setupScope || moduleScope === null) return new Set();
  try {
    const { references, visitorKeys } = setupScope;
    const ast = scopeProgram(setupScope);
    const moduleVariables = moduleScope
      ? moduleScope.scopeManager.scopes.find((scope) => scope.type === "module")?.variables
      : [];
    const variableFor = (node: NodeOf<"Identifier">) =>
      references.get(node)?.resolved ??
      moduleVariables?.find((variable) => variable.name === node.name);
    const isVueImport = (node: NodeOf<"Identifier">, name: string, namespace = false) =>
      variableFor(node)?.defs.some((definition) => {
        if (definition.type !== "ImportBinding") return false;
        const declaration = definition.parent;
        if (
          declaration.type !== "ImportDeclaration" ||
          declaration.importKind === "type" ||
          (declaration.source.value !== "vue" &&
            !(ctx.project.framework === "nuxt" && declaration.source.value === "#imports"))
        )
          return false;
        return namespace
          ? definition.node.type === "ImportNamespaceSpecifier"
          : definition.node.type === "ImportSpecifier" &&
              definition.node.importKind !== "type" &&
              (definition.node.imported.type === "Identifier"
                ? definition.node.imported.name
                : definition.node.imported.value) === name;
      });
    const isVueFunction = (node: Node, name: string): boolean =>
      node.type === "Identifier" &&
      (isVueImport(node, name) || (node.name === name && !variableFor(node)));
    const props = new Set<ScopeVariable>();
    for (const statement of ast.body) {
      if (statement.type !== "VariableDeclaration") continue;
      for (const declaration of statement.declarations) {
        if (
          declaration.id.type !== "ObjectPattern" ||
          declaration.init?.type !== "CallExpression" ||
          declaration.init.callee.type !== "Identifier" ||
          declaration.init.callee.name !== "defineProps" ||
          !isVueFunction(declaration.init.callee, "defineProps")
        )
          continue;
        for (const property of declaration.id.properties) {
          if (property.type !== "Property") continue;
          const binding =
            property.value.type === "AssignmentPattern" ? property.value.left : property.value;
          const variable = binding.type === "Identifier" ? variableFor(binding) : undefined;
          if (variable) props.add(variable);
        }
      }
    }
    const result = new Set<number>();
    const visit = (node: Node) => {
      const argument = node.type === "CallExpression" ? node.arguments.at(0) : undefined;
      const variable = argument?.type === "Identifier" ? variableFor(argument) : undefined;
      if (node.type === "CallExpression" && argument && variable && props.has(variable)) {
        const callee = node.callee;
        const namespaceWatch =
          callee.type === "MemberExpression" &&
          callee.object.type === "Identifier" &&
          memberName(callee) === "watch" &&
          isVueImport(callee.object, "watch", true);
        if (isVueFunction(callee, "watch") || namespaceWatch)
          result.add(setup.loc.start.offset + argument.start);
      }
      for (const key of visitorKeys[node.type] ?? []) {
        const value: unknown = Reflect.get(node, key);
        if (Array.isArray(value)) {
          for (const child of value) if (isNode(child)) visit(child);
        } else if (isNode(value)) visit(value);
      }
    };
    visit(ast);
    return result;
  } catch {
    return new Set();
  }
}
