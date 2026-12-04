import { isServerOnlyOgImageTemplate } from "./og-image-template.js";
import { createRule, nearestFunctionOrProgram, report } from "./shared.js";
import { blockRange, inRange } from "./module-scope-state.js";
import type { RuleContext } from "../../../../core/index.js";
import { isNodeOf, parentOf, type FunctionNode, type Node } from "../../../../core/ast.js";
import type { Program } from "oxc-parser";

export const noRawFetchInSetup = createRule({
  meta: {
    id: "nuxt/fetch/no-raw-fetch-in-setup",
    title: "Use Nuxt data fetching primitives for SSR render data",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    docsUrl:
      "https://nuxt.com/docs/4.x/getting-started/data-fetching#the-need-for-usefetch-and-useasyncdata",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    const appSurface =
      ctx.file.isVueSfc &&
      (ctx.file.inAppDir("pages") ||
        ctx.file.inAppDir("components") ||
        ctx.file.inAppDir("layouts"));
    if (!appSurface || (await isServerOnlyOgImageTemplate(ctx))) return;
    return {
      AwaitExpression(node) {
        const call = node.argument;
        const name = ctx.helpers.getCalleeName(call);
        if (name !== "$fetch" && name !== "fetch" && name !== "axios.get") return;
        if (!isSetupScope(ctx, nearestFunctionOrProgram(node), node)) return;
        report(
          ctx,
          call,
          "nuxt/fetch/no-raw-fetch-in-setup",
          "warn",
          "fetching",
          "This fetch runs in setup for SSR-rendered data. Use useFetch() or useAsyncData() to avoid duplicate fetching and hydration issues.",
          "Replace with await useFetch(...) or await useAsyncData(key, () => $fetch(...)).",
        );
      },
    };
  },
});

function isSetupScope(ctx: RuleContext, scope: FunctionNode | Program | null, node: Node): boolean {
  if (!scope) return false;
  if (scope.type === "Program") return inRange(node, blockRange(ctx, "scriptSetup"));
  const owner = parentOf(scope);
  if (owner?.type !== "Property" && owner?.type !== "MethodDefinition") return false;
  if (owner.value !== scope || owner.computed) return false;
  const key = owner.key;
  const name =
    key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
  if (name !== "setup") return false;
  const program = ctx.file.scriptAst;
  return isComponentOptions(parentOf(owner), isNodeOf(program, "Program") ? program : undefined);
}

const COMPONENT_DEFINERS = new Set(["defineComponent", "defineNuxtComponent"]);

function isComponentOptions(object: Node | undefined, program: Program | undefined): boolean {
  if (object?.type !== "ObjectExpression") return false;
  const parent = parentOf(object);
  if (parent?.type === "ExportDefaultDeclaration") return true;
  if (parent?.type !== "CallExpression" || parent.arguments.at(0) !== object) return false;
  return isComponentDefiner(parent.callee, program);
}

function isComponentDefiner(callee: Node, program: Program | undefined): boolean {
  if (callee.type === "Identifier") {
    if (COMPONENT_DEFINERS.has(callee.name)) return true;
    return componentImports(program).aliases.has(callee.name);
  }
  if (callee.type !== "MemberExpression") return false;
  if (callee.computed || callee.property.type !== "Identifier") return false;
  if (!COMPONENT_DEFINERS.has(callee.property.name)) return false;
  return (
    callee.object.type === "Identifier" &&
    componentImports(program).namespaces.has(callee.object.name)
  );
}

/** The local names of component definer imports and of namespace imports from Vue or Nuxt. */
function componentImports(program: Program | undefined) {
  const aliases = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of program?.body ?? []) {
    if (statement.type !== "ImportDeclaration" || !isComponentModule(statement.source.value))
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
      else if (
        specifier.type === "ImportSpecifier" &&
        specifier.imported.type === "Identifier" &&
        COMPONENT_DEFINERS.has(specifier.imported.name)
      )
        aliases.add(specifier.local.name);
    }
  }
  return { aliases, namespaces };
}

function isComponentModule(source: string): boolean {
  return source === "vue" || source === "#app" || source.startsWith("nuxt/");
}
