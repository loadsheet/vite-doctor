import { propertyName, unwrapExpression, TYPE_AND_PARENS, memberName } from "../../core/ast.js";
import { basename, join } from "pathe";
import type { RuleContext, TemplateAstNode, TemplateExpressionNode } from "../../core/index.js";
import type { Node, NodeOf } from "../../core/ast.js";
import {
  analyzeScriptProgram,
  parseScriptScope,
  type ScopeManager,
  type ScopeVariable,
} from "../../core/internal/script-scope.js";
import { parseScript, parseScriptResult } from "../../core/internal/script.js";
import { TemplateNodeType, templateDirectiveBindings } from "../../core/internal/template.js";
import { walkScriptLocal } from "../../core/rule-authoring.js";
import type { NuxtAppSource } from "../nuxt/rules/nuxt/file-classification.js";
import { nuxtLayerSources, type PageRoute, readSfc } from "../nuxt/rules/nuxt/page-structure.js";

/** Where the app may pick a layout at runtime, outside `definePageMeta`. */
export interface RuntimeLayouts {
  /** Pages whose own `defineRouteRules` may set `appLayout`. */
  pages: Set<string>;
  /** Route rule patterns that set `appLayout`. */
  patterns: string[];
}

const SET_PAGE_LAYOUT = /\bsetPageLayout\b/;
const LAYOUT_API = "setPageLayout";
const LAYOUT_IMPORTS = ["#imports", "#app", "nuxt", "nuxt/app", "#app/composables/router"];
const DEFINE_ROUTE_RULES = /\bdefineRouteRules\b/;
export const NUXT_CONFIGS = ["ts", "mts", "js", "mjs", "cjs", "cts"].map(
  (ext) => `nuxt.config.${ext}`,
);

/**
 * `setPageLayout()` can switch any route's layout, so a reference in the app's sources, or in a file no
 * app owns, leaves the app without Views. An `appLayout` route rule removes the routes it may match
 * when Nuxt's manifest records the rules, and the whole app when only the config text shows it.
 */
export async function runtimeLayouts(
  ctx: RuleContext,
  layers: NuxtAppSource[],
  main: boolean,
  sources: readonly string[],
  routes: PageRoute[],
): Promise<RuntimeLayouts | { everywhere: "api" | "rules" | "config"; file: string }> {
  const owners = nuxtLayerSources(ctx).flat();
  const owns = (file: string) => layers.some(({ root }) => file.startsWith(`${root}/`));
  const pages = new Set(routes.map(({ file }) => file));
  const found: RuntimeLayouts = { pages: new Set(), patterns: [] };
  for (const file of sources) {
    if (!owns(file) && owners.some(({ root }) => file.startsWith(`${root}/`))) continue;
    if (/\.d\.[cm]?ts$/.test(file)) continue;
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const mayUseLayoutApi =
      SET_PAGE_LAYOUT.test(text) || LAYOUT_IMPORTS.some((source) => text.includes(source));
    if (!mayUseLayoutApi && !DEFINE_ROUTE_RULES.test(text)) continue;
    const sfc = file.endsWith(".vue") ? await readSfc(ctx, file) : undefined;
    const script = file.endsWith(".vue")
      ? sfc?.script
      : parseScriptResult(file, text, undefined, { astType: "ts", range: true }).ast;
    if (mayUseLayoutApi && usesLayoutApi(script, sfc?.template)) return { everywhere: "api", file };
    if (
      NUXT_CONFIGS.includes(basename(file)) ||
      !callsApi(script, "defineRouteRules", maySetRouteLayout)
    )
      continue;
    if (!owns(file) || !pages.has(file)) return { everywhere: "rules", file };
    found.pages.add(file);
  }
  const manifest = main ? ctx.project.nuxt?.manifest : undefined;
  const recorded = manifest?.hasManifest && manifest.isCurrent;
  for (const { root } of layers)
    for (const name of NUXT_CONFIGS)
      if (!recorded) {
        const file = join(root, name);
        const text = ctx.fs.readText(file);
        if (!text || !/\bappLayout\b/.test(text)) continue;
        const ast = parseScript(file, text);
        if (hasProperty(ast, "routeRules") && hasProperty(ast, "appLayout"))
          return { everywhere: "config", file };
      }
  if (recorded)
    for (const rules of [ctx.project.nuxt?.routeRules, manifest.resolvedRouteRules])
      for (const [pattern, rule] of Object.entries(rules ?? {}))
        if (rule && typeof rule === "object" && "appLayout" in rule) found.patterns.push(pattern);
  return found;
}

function layoutImport(binding: ScopeVariable | null | undefined, namespace: boolean): boolean {
  return !!binding?.defs.some(({ type, node, parent }) => {
    if (
      type !== "ImportBinding" ||
      parent.type !== "ImportDeclaration" ||
      parent.importKind === "type" ||
      !LAYOUT_IMPORTS.includes(parent.source.value)
    )
      return false;
    if (namespace) return node.type === "ImportNamespaceSpecifier";
    return (
      node.type === "ImportSpecifier" &&
      node.importKind !== "type" &&
      (node.imported.type === "Identifier" ? node.imported.name : node.imported.value) ===
        LAYOUT_API
    );
  });
}

function usesLayoutApi(
  script: NodeOf<"Program"> | null | undefined,
  template: TemplateAstNode | null | undefined,
): boolean {
  let scope: ScopeManager | undefined;
  try {
    if (script) scope = analyzeScriptProgram(script, "module");
  } catch {
    return true;
  }
  if (scope && referencesLayoutApi(script, scope)) return true;
  if (!template) return false;
  const bindings = scope?.scopes.find(({ type }) => type === "module")?.set;
  const names = [
    LAYOUT_API,
    ...[...(bindings ?? [])].flatMap(([name, binding]) =>
      layoutImport(binding, false) || layoutImport(binding, true) ? [name] : [],
    ),
  ];
  return visit(template, []);

  function scan(source: string, locals: string[]) {
    if (!names.some((name) => source.includes(name))) return false;
    try {
      const { ast, scopeManager } = parseScriptScope(source, { sourceType: "module" });
      return referencesLayoutApi(ast, scopeManager, bindings, locals);
    } catch {
      return false;
    }
  }

  function reads(expression: TemplateExpressionNode | undefined, locals: string[], event = false) {
    if (expression?.isStatic || !expression?.content) return false;
    const source = expression.content;
    return scan(event ? `($event) => {\n${source}\n}` : `(\n${source}\n)`, locals);
  }

  function readsParams(params: Array<TemplateExpressionNode | undefined>, locals: string[]) {
    const source = params.flatMap((param) => (param?.content ? [param.content] : [])).join(", ");
    return scan(`(${source}) => {}`, locals);
  }

  function visit(node: TemplateAstNode, locals: string[]): boolean {
    if (node.type === TemplateNodeType.INTERPOLATION) return reads(node.content, locals);
    if (node.type === TemplateNodeType.ROOT)
      return node.children.some((child) => visit(child, locals));
    if (node.type !== TemplateNodeType.ELEMENT) return false;
    const directives = node.props.filter((prop) => prop.type === TemplateNodeType.DIRECTIVE);
    const loop = directives.find(({ name }) => name === "for");
    const slot = directives.find(({ name }) => name === "slot");
    if (reads(loop?.forParseResult?.source, locals)) return true;
    const loopParams = loop?.forParseResult;
    if (loopParams && readsParams([loopParams.value, loopParams.key, loopParams.index], locals))
      return true;
    const inLoop = loop ? [...locals, ...templateDirectiveBindings(loop)] : locals;
    if (
      directives.some(
        ({ arg, exp, name }) =>
          reads(arg, inLoop) ||
          (name !== "for" &&
            name !== "slot" &&
            reads(
              exp,
              name === "if" || name === "else-if" ? locals : inLoop,
              name === "on" && !!arg,
            )),
      )
    )
      return true;
    if (slot && readsParams([slot.exp], inLoop)) return true;
    const inSlot = slot ? [...inLoop, ...templateDirectiveBindings(slot)] : inLoop;
    return node.children.some((child) => visit(child, inSlot));
  }
}

function referencesLayoutApi(
  ast: Node | null | undefined,
  scope: ScopeManager,
  outer?: ReadonlyMap<string, ScopeVariable>,
  locals: string[] = [],
): boolean {
  const namespaces = new Set<unknown>();
  for (const { references } of scope.scopes)
    for (const ref of references) {
      if (!ref.isValueReference || !ref.isRead()) continue;
      const { identifier, resolved } = ref;
      if (!resolved && locals.includes(identifier.name)) continue;
      const binding = resolved ?? outer?.get(identifier.name);
      if (binding?.isValueVariable) {
        if (layoutImport(binding, false)) return true;
        if (layoutImport(binding, true)) namespaces.add(identifier);
      } else if (identifier.name === LAYOUT_API) return true;
    }
  if (!namespaces.size) return false;
  walkScriptLocal(ast, (node: Node) => {
    if (node.type === "MemberExpression") {
      const member = memberName(node);
      if (member !== undefined && member !== LAYOUT_API)
        namespaces.delete(unwrapExpression(node.object, TYPE_AND_PARENS));
    } else if (node.type === "VariableDeclarator") {
      clearDestructure(node.id, node.init);
    } else if (node.type === "ExpressionStatement") {
      const expression = unwrapExpression(node.expression, TYPE_AND_PARENS);
      if (expression.type === "AssignmentExpression" && expression.operator === "=")
        clearDestructure(expression.left, expression.right);
    }
  });
  return namespaces.size > 0;

  function clearDestructure(pattern: Node, source: Node | null | undefined) {
    const read = unwrapExpression(source, TYPE_AND_PARENS);
    if (!namespaces.has(read)) return;
    const target = unwrapExpression(pattern, TYPE_AND_PARENS);
    if (
      target.type === "ObjectPattern" &&
      target.properties.every((property) => {
        if (property.type !== "Property") return false;
        const member = propertyName(property);
        return member !== undefined && member !== LAYOUT_API;
      })
    )
      namespaces.delete(read);
  }
}

function hasProperty(ast: Node | null, name: string): boolean {
  let found = false;
  walkScriptLocal(ast, (node: Node) => {
    if (node.type === "Property" && propertyName(node) === name) found = true;
  });
  return found;
}

function maySetRouteLayout(argument: Node | null | undefined): boolean {
  const value: Node | null | undefined = unwrapExpression(argument, TYPE_AND_PARENS);
  return (
    value?.type !== "ObjectExpression" ||
    value.properties.some((property) => {
      if (property.type !== "Property") return true;
      const key = propertyName(property);
      return key === undefined || key === "appLayout";
    })
  );
}

function callsApi(
  ast: Node | null | undefined,
  name: string,
  matches?: (argument: Node | undefined) => boolean,
): boolean {
  let found = false;
  const names = new Set([name]);
  walkScriptLocal(ast, (node: Node) => {
    if (
      node.type === "ImportSpecifier" &&
      node.imported.type === "Identifier" &&
      node.imported.name === name
    )
      names.add(node.local.name);
  });
  walkScriptLocal(ast, (node: Node) => {
    if (found || node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    const invoked =
      callee.type === "Identifier"
        ? names.has(callee.name)
        : callee.type === "MemberExpression" &&
          (callee.computed
            ? callee.property.type === "Literal" && callee.property.value === name
            : callee.property.name === name);
    if (!invoked) return;
    found = matches?.(node.arguments.at(0)) ?? true;
  });
  return found;
}
