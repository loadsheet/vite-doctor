import { unwrapExpression } from "../../../../core/internal/request-values.js";
import {
  fileScriptScope,
  perFile,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import type { RuleContext } from "../../../../core/index.js";
import type { AnyNode } from "./shared.js";

export function routingReferences(ctx: RuleContext) {
  return perFile(ctx, "nuxt:routing:references", () => {
    const references = new Map<number, ScopeReference>();
    for (const reference of fileScriptScope(ctx)?.references.values() ?? []) {
      references.set(reference.identifier.range[0], reference);
    }
    return references;
  });
}

export function routingCalleeName(
  input: AnyNode,
  references: ReturnType<typeof routingReferences>,
  sources: ReadonlySet<string>,
): string | undefined {
  const callee = unwrapExpression(input);
  const member = callee?.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object) : callee;
  if (identifier?.type !== "Identifier") return;
  const reference = references.get(identifier.start);
  if (!reference) return;
  if (!reference.resolved) return member ? undefined : identifier.name;
  const definition = reference.resolved.defs[0];
  if (
    definition?.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type" ||
    !sources.has(definition.parent.source.value)
  )
    return;
  if (member && definition.node.type === "ImportNamespaceSpecifier") {
    if (!callee.computed) return callee.property.name;
    if (callee.property.type === "Literal" && typeof callee.property.value === "string")
      return callee.property.value;
  }
  if (
    !member &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type"
  ) {
    const imported = definition.node.imported;
    return imported.type === "Identifier" ? imported.name : imported.value;
  }
}
