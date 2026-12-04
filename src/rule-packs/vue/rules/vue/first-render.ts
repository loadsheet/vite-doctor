import type { RuleContext } from "../../../../core/index.js";
import type { ScopeReference } from "../../../../core/internal/script-scope.js";
import { indexedScript, vueApiCall, type IndexedScript } from "./vue-api.js";
import { parentOf, scopeNode, type Node } from "../../../../core/ast.js";

/** Prove a render branch cannot run until a false ref is enabled after mount. */
export function isPostMountBranch(ctx: RuleContext, node: Node): boolean {
  const script = indexedScript(ctx);
  if (!script) return false;
  for (
    let child = node, parent = parentOf(node);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    if (parent.type !== "ConditionalExpression" || parent.consequent !== child) continue;
    const test = parent.test;
    if (
      test.type !== "MemberExpression" ||
      test.computed ||
      test.property.name !== "value" ||
      test.object.type !== "Identifier"
    )
      continue;
    const variable = script.references.get(
      script.nodeAt("Identifier", test.object.start),
    )?.resolved;
    const definition = variable?.defs.at(0);
    const declaration = definition && scopeNode(definition.node);
    const init = declaration?.type === "VariableDeclarator" ? declaration.init : undefined;
    const first = init?.type === "CallExpression" ? init.arguments.at(0) : undefined;
    if (
      !variable ||
      init?.type !== "CallExpression" ||
      !vueApiCall(script, init.callee, new Set(["ref", "shallowRef"])) ||
      first?.type !== "Literal" ||
      first.value !== false
    )
      continue;
    const writes = variable.references.map((reference) => valueWrite(script, reference));
    if (!writes.includes("unsafe") && writes.includes("enable")) return true;
  }
  return false;
}

/**
 * How one reference writes the ref's `.value`: `enable` sets it to `true` in `onMounted`, `safe`
 * leaves it alone, and `unsafe` writes it any other way.
 */
function valueWrite(
  script: IndexedScript,
  reference: ScopeReference,
): "safe" | "enable" | "unsafe" {
  const member = script.parent(reference.identifier);
  if (member?.type !== "MemberExpression" || member.object !== scopeNode(reference.identifier))
    return reference.init ? "safe" : "unsafe";
  if (member.computed || member.property.name !== "value") return "unsafe";
  const assignment = script.parent(member);
  if (
    assignment?.type === "UpdateExpression" ||
    (assignment?.type === "UnaryExpression" && assignment.operator === "delete")
  )
    return "unsafe";
  if (assignment?.type !== "AssignmentExpression" || assignment.left !== member) return "safe";
  const fn = script.owner(assignment);
  const call = fn && script.parent(fn);
  const mounted =
    call?.type === "CallExpression" && vueApiCall(script, call.callee, new Set(["onMounted"]));
  return mounted &&
    assignment.operator === "=" &&
    assignment.right.type === "Literal" &&
    assignment.right.value === true
    ? "enable"
    : "unsafe";
}
