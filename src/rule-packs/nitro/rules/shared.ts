import type { AccessorProperty, MethodDefinition, PropertyDefinition, Span } from "oxc-parser";
import {
  codeForRuleId,
  createRule,
  diagnosticForCode,
  type DoctorSeverity,
  type RuleContext,
} from "../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import { diagnosticCodesByRuleId, diagnostics } from "../diagnostics.js";
import { parentOf, type Node } from "../../../core/ast.js";

export { createRule };
export {
  nearestFunctionOrProgram,
  sourceForNode,
  walkScriptLocal,
} from "../../../core/rule-authoring.js";
export { isNitroRouteFile, isNitroServerFile } from "../../../core/internal/server-files.js";

export const BROWSER_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "ResizeObserver",
  "IntersectionObserver",
]);

export function report(
  ctx: RuleContext,
  node: Span,
  ruleId: string,
  severity: DoctorSeverity,
  category: string,
  message: string,
  suggestion: string,
) {
  const code = codeForRuleId(diagnosticCodesByRuleId, ruleId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId, code });
  ctx.helpers.report(ctx, node, diagnostic({ why: message, fix: suggestion }), {
    ruleId,
    severity,
    category,
  });
}

/** Class members whose key names a member, not a value: abstract accessors are left out. */
function isClassMember(
  node: Node | null | undefined,
): node is PropertyDefinition | MethodDefinition | AccessorProperty {
  switch (node?.type) {
    case "PropertyDefinition":
    case "MethodDefinition":
    case "AccessorProperty":
    case "TSAbstractPropertyDefinition":
    case "TSAbstractMethodDefinition":
      return true;
    default:
      return false;
  }
}

export function isObjectPropertyKey(node: Node) {
  const parent = node.parent ?? parentOf(node);
  if (
    parent?.type === "Property" &&
    (parent.key === node || parent.value === node) &&
    !parent.computed
  ) {
    const container = parent.parent ?? parentOf(parent);
    if (parent.shorthand && container?.type === "ObjectPattern") return true;
    return parent.key === node && !parent.shorthand;
  }
  return (
    (isClassMember(parent) && parent.key === node && !parent.computed) ||
    (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
  );
}
