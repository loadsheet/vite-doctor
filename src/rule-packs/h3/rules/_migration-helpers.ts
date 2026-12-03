import {
  memberName as coreMemberName,
  staticString as coreStaticString,
  type Node,
} from "../../../core/ast.js";
import type { RuleContext, ScriptVisitor } from "../../../core/index.js";
import {
  canUseNativeH3,
  canUseNativeH3Source,
  H3_WRAPPERS,
  h3ExportName,
  isFunctionNode,
  isH3AppReceiver,
  isH3HandlerFile,
  isH3Source,
  referencesByOffset,
  scopeNode,
  soleDefinition,
  unwrap,
} from "./shared.js";

const h3SourcePattern = /["'](?:h3|nitro\/h3|h3\/[\w-]+)["']/;

/**
 * Whether the file can name an h3 app: an h3 handler file, or one that imports h3 only for types,
 * such as a module exporting a function that takes an `app: H3` parameter.
 */
export function mayReferenceH3App(ctx: RuleContext): boolean {
  return isH3HandlerFile(ctx) || h3SourcePattern.test(ctx.file.text);
}

/**
 * A member expression's static property name, written as `a.b`, `a["b"]`, or ``a[`b`]``.
 * Local: also looks through wrappers around the computed key, as in `a[("b" as string)]`, which
 * core memberName does not.
 */
export function memberName(node: Node | null | undefined): string | undefined {
  return node?.type === "MemberExpression" && node.computed
    ? coreStaticString(node.property, H3_WRAPPERS)
    : coreMemberName(node);
}

/** The value of a string literal or of a template literal without expressions. */
export function staticString(node: Node | null | undefined): string | undefined {
  return coreStaticString(node, H3_WRAPPERS);
}

/** The method `node` calls when it calls a method on an h3 app or router. */
export function h3AppMethod(ctx: RuleContext, node: Node): string | null {
  if (node.type !== "CallExpression") return null;
  const callee = unwrap(node.callee);
  const method = memberName(callee);
  return method && callee.type === "MemberExpression" && isH3AppReceiver(ctx, callee.object, true)
    ? method
    : null;
}

/**
 * What `node` evaluates to: itself, or for an identifier, the function it declares or the
 * initializer of a binding that is never reassigned. Null when the identifier does not resolve.
 */
export function constantValue(
  ctx: RuleContext,
  node: Node | null | undefined,
): Node | null | undefined {
  const expression = unwrap(node);
  if (expression?.type !== "Identifier") return expression;
  const variable = referencesByOffset(ctx)?.get(expression.start)?.resolved;
  const definition = soleDefinition(variable);
  if (definition?.type === "FunctionName") return scopeNode<Node>(definition.node);
  if (!variable || definition?.type !== "Variable" || definition.node.id.type !== "Identifier")
    return null;
  const writes = variable.references.filter((reference) => reference.isWrite());
  const init = definition.node.init;
  return writes.length <= 1 ? unwrap(init && scopeNode<Node>(init)) : null;
}

const middlewareFactories = new Set([
  "basicAuth",
  "bodyLimit",
  "defineEventHandler",
  "defineHandler",
  "defineLazyEventHandler",
  "defineMiddleware",
  "defineNodeHandler",
  "defineNodeListener",
  "defineNodeMiddleware",
  "eventHandler",
  "fromNodeHandler",
  "fromNodeMiddleware",
  "fromWebHandler",
  "lazyEventHandler",
  "onError",
  "onRequest",
  "onResponse",
  "toMiddleware",
]);

/**
 * Whether `node` is known to be a plain middleware or handler function rather than an H3 app:
 * a function, a binding to one, or a call of an h3 helper that returns a handler. Anything Doctor
 * cannot resolve, such as an import from another module, is not.
 */
export function isKnownMiddleware(ctx: RuleContext, node: Node): boolean {
  const value = constantValue(ctx, node);
  if (!value || isH3AppReceiver(ctx, node)) return false;
  if (isFunctionNode(value)) return true;
  return (
    value.type === "CallExpression" &&
    middlewareFactories.has(h3ExportName(ctx, value.callee) ?? "")
  );
}

/**
 * The visitor of a rule that flags one h3 export a later h3 renamed or replaced: its member reads
 * through an h3 namespace or auto-import, and its named imports.
 */
export function deprecatedExportVisitor(
  ctx: RuleContext,
  exportName: string,
  reportUse: (node: Node) => void,
): ScriptVisitor {
  return {
    MemberExpression(node) {
      if (canUseNativeH3(ctx, node) && h3ExportName(ctx, node) === exportName) reportUse(node);
    },
    ImportDeclaration(node) {
      if (
        node.importKind === "type" ||
        !isH3Source(node.source.value) ||
        !canUseNativeH3Source(ctx, node.source.value)
      )
        return;
      for (const specifier of node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.importKind !== "type" &&
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === exportName
        )
          reportUse(specifier);
      }
    },
  };
}
