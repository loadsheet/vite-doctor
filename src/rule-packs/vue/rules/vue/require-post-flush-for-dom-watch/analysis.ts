import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../../core/index.js";
import type { ScopeVariable, ScriptScope } from "../../../../../core/internal/script-scope.js";
import type { ConditionPaths } from "./template-refs.js";

/** What one file's watcher analysis shares between its steps. */
export interface Analysis {
  ctx: RuleContext;
  references: ScriptScope["references"];
  visitorKeys: ScriptScope["visitorKeys"];
  vIfRefs: Map<string, ConditionPaths>;
  setupBindings: Set<ScopeVariable>;
  watchedPaths: Set<string>;
  reactiveSources: Map<string, { object: AnyNode; depth: number }>;
  earlyTemplateRef: string | undefined;
  earlyDomReads: Set<AnyNode>;
  lateDomReads: Set<AnyNode>;
}

export function vueFunction(analysis: Analysis, node: AnyNode, names: string[]): boolean {
  const namespace = node?.type === "MemberExpression";
  const name = namespace ? (node.computed ? node.property.value : node.property.name) : node?.name;
  const target = namespace ? node.object : node;
  if (target?.type !== "Identifier") return false;
  const variable = analysis.references.get(target)?.resolved;
  if (!variable) return !namespace && names.includes(name);
  return variable.defs.some((definition) => {
    if (
      definition.type !== "ImportBinding" ||
      definition.parent.type !== "ImportDeclaration" ||
      definition.parent.importKind === "type" ||
      (definition.parent.source.value !== "vue" &&
        !(
          analysis.ctx.project.framework === "nuxt" && definition.parent.source.value === "#imports"
        ))
    )
      return false;
    return namespace
      ? definition.node.type === "ImportNamespaceSpecifier" && names.includes(name)
      : definition.node.type === "ImportSpecifier" &&
          definition.node.importKind !== "type" &&
          names.includes(
            definition.node.imported.type === "Identifier"
              ? definition.node.imported.name
              : String(definition.node.imported.value),
          );
  });
}
