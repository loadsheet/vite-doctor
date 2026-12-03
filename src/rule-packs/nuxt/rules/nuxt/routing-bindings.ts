import {
  fileScriptScope,
  perFile,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import type { RuleContext } from "../../../../core/index.js";
import type { AnyNode } from "./shared.js";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";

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
  ctx: RuleContext,
  input: AnyNode,
  sources: RegExp,
): string | undefined {
  const callee = unwrapExpression(input, TYPE_AND_PARENS);
  const member = callee?.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (identifier?.type !== "Identifier") return;
  const reference = routingReferences(ctx).get(identifier.start);
  if (!reference) return;
  if (!reference.resolved)
    return member ? undefined : autoImportedName(ctx, identifier.name, sources, true);
  const definition = reference.resolved.defs[0];
  if (
    definition?.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type"
  )
    return;
  const source = definition.parent.source.value;
  let name: string | undefined;
  if (member && definition.node.type === "ImportNamespaceSpecifier") {
    if (!callee.computed) name = callee.property.name;
    else if (callee.property.type === "Literal" && typeof callee.property.value === "string")
      name = callee.property.value;
  }
  if (
    !member &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type"
  ) {
    const imported = definition.node.imported;
    name = imported.type === "Identifier" ? imported.name : imported.value;
  }
  if (name === undefined) return;
  return source === "#imports"
    ? autoImportedName(ctx, name, sources, false)
    : sources.test(source)
      ? name
      : undefined;
}

function autoImportedName(
  ctx: RuleContext,
  name: string,
  sources: RegExp,
  implicit: boolean,
): string | undefined {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return;
  const runtimeEntries = nuxt.autoImportsAuthoritative ? nuxt.runtimeAutoImportEntries : undefined;
  const hasResolver =
    (runtimeEntries ? nuxt.runtimeAutoImportHasResolver : undefined) ?? nuxt.autoImportHasResolver;
  if (implicit && (!nuxt.autoImportEnabled || hasResolver)) return;
  if (!nuxt.autoImportsAuthoritative) return name;
  const entry = runtimeEntries
    ? runtimeEntries.find((entry) => (entry.as ?? entry.name) === name)
    : nuxt.autoImports.get(name);
  return entry && !entry.type && sources.test(entry.from) ? entry.name : undefined;
}
