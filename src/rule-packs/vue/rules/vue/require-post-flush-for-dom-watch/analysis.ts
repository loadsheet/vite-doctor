import type { RuleContext } from "../../../../../core/index.js";
import type { ScopeVariable, ScriptScope } from "../../../../../core/internal/script-scope.js";
import { isNode, scopeNode, type Node } from "../../../../../core/ast.js";
import { memberName, propertyName } from "../vue-api.js";
import type { ConditionPaths } from "./template-refs.js";

/** What one file's watcher analysis shares between its steps. */
export interface Analysis {
  ctx: RuleContext;
  references: ScriptScope["references"];
  visitorKeys: ScriptScope["visitorKeys"];
  vIfRefs: Map<string, ConditionPaths>;
  setupBindings: Set<ScopeVariable>;
  watchedPaths: Set<string>;
  reactiveSources: Map<string, { object: Node | null | undefined; depth: number }>;
  earlyTemplateRef: string | undefined;
  earlyDomReads: Set<Node>;
  lateDomReads: Set<Node>;
}

/** The nodes below `node`, in the scope AST's visitor-key order. */
export function childNodes(analysis: Analysis, node: Node): Node[] {
  const children: Node[] = [];
  for (const key of analysis.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) children.push(child);
  }
  return children;
}

/** The variable an identifier in the scope AST refers to. */
export function bindingOf(analysis: Analysis, node: Node | null | undefined) {
  return analysis.references.get(node)?.resolved;
}

/** Whether `node` names one of the Vue APIs `names`, imported from Vue or left unbound. */
export function vueFunction(
  analysis: Analysis,
  node: Node | null | undefined,
  names: string[],
): boolean {
  const namespace = node?.type === "MemberExpression";
  const target = namespace ? node.object : node;
  if (target?.type !== "Identifier") return false;
  const name = namespace ? memberName(node) : target.name;
  const has = name !== undefined && names.includes(name);
  const variable = bindingOf(analysis, target);
  if (!variable) return !namespace && has;
  return variable.defs.some((definition) => {
    if (definition.type !== "ImportBinding") return false;
    const declaration = scopeNode(definition.parent);
    if (
      declaration.type !== "ImportDeclaration" ||
      declaration.importKind === "type" ||
      (declaration.source.value !== "vue" &&
        !(analysis.ctx.project.framework === "nuxt" && declaration.source.value === "#imports"))
    )
      return false;
    const specifier = scopeNode(definition.node);
    if (namespace) return specifier.type === "ImportNamespaceSpecifier" && has;
    if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") return false;
    const imported = propertyName(specifier.imported);
    return imported !== undefined && names.includes(imported);
  });
}
