import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  unwrapExpression,
} from "../../../../core/internal/request-values.js";
import { importedName } from "./module-scope-state.js";
import { AnyNode, createRule, report } from "./shared.js";

const SCRIPT_SOURCE_FIELDS = new Set(["src", "innerHTML", "textContent", "children"]);
const VUE_VALUE_WRAPPERS = new Set(["computed", "ref", "shallowRef", "toValue", "unref"]);

const NON_EXECUTABLE_SCRIPT_TYPES = new Set([
  "application/importmap+json",
  "application/json",
  "application/ld+json",
  "importmap",
  "speculationrules",
]);

export const noUnsafeUseHeadScript = createRule({
  meta: {
    id: "nuxt/security/no-unsafe-usehead-script",
    title: "Avoid unsafe scripts in useHead",
    category: "security",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-head-safe#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useHead"] },
  },
  create(ctx) {
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!someValue(node.arguments?.[0], (head) => hasDynamicScript(ctx, head))) return;
        report(
          ctx,
          node,
          "nuxt/security/no-unsafe-usehead-script",
          "error",
          "security",
          "This executable head script gets its code or URL from a runtime expression.",
          "Use fixed code for inline scripts. For an external script, allowlist the URL or register a trusted URL with Nuxt Scripts.",
        );
      },
    };
  },
});

function hasDynamicScript(ctx: RuleContext, head: AnyNode): boolean {
  if (head.type !== "ObjectExpression") return false;
  const script = head.properties.findLast(
    (property: AnyNode) => propertyKeyName(property) === "script",
  );
  return someValue(script?.value, (value) => hasDynamicScriptValue(ctx, value));
}

type ValuePredicate = (node: AnyNode) => boolean;

function someValue(input: AnyNode, matches: ValuePredicate): boolean {
  const node = unwrapExpression(input);
  if (!node) return false;
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") {
    return node.body.type === "BlockStatement"
      ? returnedValue(node.body, matches).found
      : someValue(node.body, matches);
  }
  if (node.type === "ConditionalExpression") {
    const truthiness = staticTruthiness(node.test);
    if (truthiness !== null)
      return someValue(truthiness ? node.consequent : node.alternate, matches);
    return someValue(node.consequent, matches) || someValue(node.alternate, matches);
  }
  if (node.type === "LogicalExpression") {
    const truthiness = staticTruthiness(node.left);
    if (node.operator === "&&") return truthiness !== false && someValue(node.right, matches);
    if (node.operator === "||")
      return (
        someValue(node.left, matches) || (truthiness !== true && someValue(node.right, matches))
      );
    const left = unwrapExpression(node.left);
    const canBeNullish = truthiness === null || (left.type === "Literal" && left.value === null);
    return someValue(left, matches) || (canBeNullish && someValue(node.right, matches));
  }
  return matches(node);
}

function returnedValue(
  node: AnyNode,
  matches: ValuePredicate,
): { found: boolean; terminates: boolean } {
  const empty = { found: false, terminates: false };
  if (!node) return empty;
  if (node.type === "ReturnStatement")
    return { found: someValue(node.argument, matches), terminates: true };
  if (node.type === "ThrowStatement") return { found: false, terminates: true };
  if (node.type === "BreakStatement" || node.type === "ContinueStatement")
    return { found: false, terminates: true };
  if (node.type === "BlockStatement") {
    let found = false;
    for (const statement of node.body) {
      const result = returnedValue(statement, matches);
      found ||= result.found;
      if (result.terminates) return { found, terminates: true };
    }
    return { found, terminates: false };
  }
  if (node.type === "TryStatement") {
    const finalizer = returnedValue(node.finalizer, matches);
    if (finalizer.terminates) return finalizer;
    const block = returnedValue(node.block, matches);
    const canThrow = mayThrow(node.block);
    const handler = canThrow ? returnedValue(node.handler?.body, matches) : empty;
    return {
      found: finalizer.found || block.found || handler.found,
      terminates: block.terminates && (!node.handler || !canThrow || handler.terminates),
    };
  }
  if (node.type === "IfStatement") {
    const truthiness = staticTruthiness(node.test);
    if (truthiness !== null)
      return returnedValue(truthiness ? node.consequent : node.alternate, matches);
    const consequent = returnedValue(node.consequent, matches);
    const alternate = returnedValue(node.alternate, matches);
    return {
      found: consequent.found || alternate.found,
      terminates: consequent.terminates && alternate.terminates,
    };
  }
  if (
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement" ||
    node.type === "LabeledStatement"
  ) {
    if (node.type === "LabeledStatement") {
      const result = returnedValue(node.body, matches);
      return result.terminates && containsBreakToLabel(node.body, node.label?.name)
        ? { found: result.found, terminates: false }
        : result;
    }
    if (node.type !== "DoWhileStatement" && node.test && staticTruthiness(node.test) === false)
      return empty;
    return { found: returnedValue(node.body, matches).found, terminates: false };
  }
  if (node.type === "SwitchStatement") {
    let found = false;
    for (const switchCase of node.cases ?? []) {
      const result = returnedValue(
        { type: "BlockStatement", body: switchCase.consequent ?? [] },
        matches,
      );
      found ||= result.found;
    }
    return { found, terminates: false };
  }
  return empty;
}

function containsBreakToLabel(node: AnyNode, label: string | undefined): boolean {
  if (!node || typeof node !== "object" || !label) return false;
  if (node.type === "BreakStatement") return node.label?.name === label;
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
  return Object.entries(node).some(([key, value]) => {
    if (["type", "loc", "range", "start", "end", "parent", "raw"].includes(key)) return false;
    if (Array.isArray(value))
      return value.some((child) => containsBreakToLabel(child as AnyNode, label));
    return (
      typeof value === "object" && value !== null && containsBreakToLabel(value as AnyNode, label)
    );
  });
}

function staticTruthiness(input: AnyNode): boolean | null {
  const node = unwrapExpression(input);
  if (node?.type === "ObjectExpression" || node?.type === "ArrayExpression") return true;
  return node?.type === "Literal" ? Boolean(node.value) : null;
}

function mayThrow(node: AnyNode): boolean {
  if (!node || typeof node !== "object") return false;
  if (
    [
      "Identifier",
      "ThrowStatement",
      "CallExpression",
      "NewExpression",
      "MemberExpression",
      "ChainExpression",
      "AwaitExpression",
      "YieldExpression",
      "SpreadElement",
      "BinaryExpression",
      "AssignmentExpression",
      "UpdateExpression",
    ].includes(node.type)
  )
    return true;
  if (node.type === "Property")
    return (node.computed && mayThrow(node.key)) || mayThrow(node.value);
  if (["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type))
    return false;
  return Object.entries(node).some(([key, value]) => {
    if (["type", "loc", "range", "start", "end", "parent", "raw"].includes(key)) return false;
    if (Array.isArray(value)) return value.some((child) => mayThrow(child as AnyNode));
    return typeof value === "object" && value !== null && mayThrow(value as AnyNode);
  });
}

function hasDynamicScriptValue(
  ctx: RuleContext,
  node: AnyNode,
  seen = new Set<AnyNode>(),
): boolean {
  const inspect = (value: AnyNode) => hasDynamicScriptValue(ctx, value, seen);
  if (node.type === "Identifier")
    return someConstantValue(resolveLexicalBinding(node), inspect, seen);
  if (node.type === "ArrayExpression")
    return node.elements.some((value: AnyNode) => someValue(value, inspect));
  if (node.type === "SpreadElement") return someValue(node.argument, inspect);
  if (node.type === "CallExpression") {
    const wrapper = importedName(ctx, node.callee, (source) => source === "vue");
    return (
      (VUE_VALUE_WRAPPERS.has(wrapper ?? "") ||
        (node.callee.type === "MemberExpression" && staticMemberName(node.callee) === "map")) &&
      someValue(node.arguments[0], inspect)
    );
  }
  if (node.type !== "ObjectExpression") return false;
  const type = unwrapExpression(
    node.properties.findLast((property: AnyNode) => propertyKeyName(property) === "type")?.value,
  );
  if (typeof type?.value === "string" && NON_EXECUTABLE_SCRIPT_TYPES.has(type.value.toLowerCase()))
    return false;
  for (const name of SCRIPT_SOURCE_FIELDS) {
    const property = node.properties.findLast((entry: AnyNode) => propertyKeyName(entry) === name);
    if (someValue(property?.value, (value) => isRuntimeSource(value, new Set()))) return true;
  }
  return false;
}

function isRuntimeSource(node: AnyNode, seen: Set<AnyNode>): boolean {
  switch (node.type) {
    case "Literal":
      return false;
    case "Identifier": {
      const binding = resolveLexicalBinding(node);
      if (!binding || binding.__doctorParent?.type === "ImportDeclaration") return false;
      return (
        !isConstant(binding) ||
        someConstantValue(binding, (value) => isRuntimeSource(value, seen), seen)
      );
    }
    case "TemplateLiteral":
      return node.expressions.some((value: AnyNode) =>
        someValue(value, (part) => isRuntimeSource(part, seen)),
      );
    case "BinaryExpression":
      return [node.left, node.right].some((value) =>
        someValue(value, (part) => isRuntimeSource(part, seen)),
      );
    default:
      return true;
  }
}

function someConstantValue(binding: AnyNode, matches: ValuePredicate, seen: Set<AnyNode>): boolean {
  if (!isConstant(binding) || seen.has(binding)) return false;
  seen.add(binding);
  const found = someValue(binding.init, matches);
  seen.delete(binding);
  return found;
}

function isConstant(binding: AnyNode): boolean {
  return (
    binding?.type === "VariableDeclarator" &&
    binding.id.type === "Identifier" &&
    binding.__doctorParent?.kind === "const"
  );
}

function propertyKeyName(property: AnyNode): string | null {
  if (property?.type !== "Property") return null;
  const key = property.key;
  if (!property.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
}
