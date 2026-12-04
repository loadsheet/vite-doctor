import {
  fileScriptScope,
  perFile,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import type { RuleContext } from "../../../../core/index.js";
import {
  memberName,
  moduleExportName,
  scopeNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
} from "../../../../core/ast.js";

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
  input: Node,
  sources: RegExp,
): string | undefined {
  const callee = unwrapExpression(input, TYPE_AND_PARENS);
  const member = callee.type === "MemberExpression";
  const identifier = member ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (identifier.type !== "Identifier") return;
  const reference = routingReferences(ctx).get(identifier.start);
  if (!reference) return;
  if (!reference.resolved)
    return member ? undefined : autoImportedName(ctx, identifier.name, sources, true);
  const definition = reference.resolved.defs.at(0);
  if (
    definition?.type !== "ImportBinding" ||
    definition.parent.type !== "ImportDeclaration" ||
    definition.parent.importKind === "type"
  )
    return;
  const source = definition.parent.source.value;
  const specifier = scopeNode(definition.node);
  let name: string | undefined;
  if (member && specifier.type === "ImportNamespaceSpecifier") name = memberName(callee);
  if (!member && specifier.type === "ImportSpecifier" && specifier.importKind !== "type")
    name = moduleExportName(specifier.imported);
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
