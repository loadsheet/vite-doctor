import {
  codeForRuleId,
  createRule,
  diagnosticForCode,
  type RuleContext,
} from "../../../core/index.js";
import type { AnyNode } from "../../../core/rule-authoring.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import { diagnosticCodesByRuleId, diagnostics } from "../diagnostics.js";
import { parentOf } from "../../../core/ast.js";

export { createRule };
export {
  nearestFunctionOrProgram,
  sourceForNode,
  walkScriptLocal,
  type AnyNode,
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
  node: AnyNode,
  ruleId: string,
  severity: any,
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

const CLASS_MEMBERS = new Set([
  "PropertyDefinition",
  "MethodDefinition",
  "AccessorProperty",
  "TSAbstractPropertyDefinition",
  "TSAbstractMethodDefinition",
]);

export function isObjectPropertyKey(node: AnyNode) {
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
    (CLASS_MEMBERS.has(parent?.type) && parent.key === node && !parent.computed) ||
    (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) ||
    (parent?.type === "StaticMemberExpression" && parent.property === node)
  );
}
