import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  unwrapExpression,
} from "../../../../core/internal/request-values.js";
import { importedName } from "./module-scope-state.js";
import { AnyNode, createRule, report } from "./shared.js";

const SCRIPT_SOURCE_FIELDS = new Set(["src", "innerHTML", "textContent", "children"]);
const VUE_VALUE_WRAPPERS = new Set([
  "computed",
  "reactive",
  "ref",
  "shallowReactive",
  "shallowRef",
  "toValue",
  "unref",
]);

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
        const resolve = createValueResolver(ctx);
        if (!resolve(node.arguments?.[0], (head) => hasDynamicScript(resolve, head))) return;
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

function hasDynamicScript(resolve: ResolveValue, head: AnyNode): boolean {
  if (head.type !== "ObjectExpression") return false;
  return resolve(objectProperties(head).get("script"), (list) =>
    hasDynamicScriptValue(resolve, list),
  );
}

type ValuePredicate = (node: AnyNode) => boolean;
type ResolveValue = (input: AnyNode, matches: ValuePredicate) => boolean;
const MISSING_VALUE = { type: "MissingValue" };

function createValueResolver(ctx: RuleContext): ResolveValue {
  const seen = new Set<AnyNode>();
  const resolve: ResolveValue = (input, matches) =>
    someValue(input, (node) => {
      if (node.type === "Identifier") {
        const binding = resolveLexicalBinding(node);
        if (isConstant(binding)) {
          if (seen.has(binding)) return matches(MISSING_VALUE);
          seen.add(binding);
          const found = resolve(binding.init, matches);
          seen.delete(binding);
          return found;
        }
      }
      if (node.type === "CallExpression") {
        const wrapper = importedName(ctx, node.callee, (source) => source === "vue");
        if (wrapper && VUE_VALUE_WRAPPERS.has(wrapper)) {
          const argument = node.arguments[0];
          const getter = wrapper === "computed" ? objectProperties(argument).get("get") : null;
          return resolve(getter ?? argument, matches);
        }
      }
      return matches(node);
    });
  return resolve;
}

function someValue(input: AnyNode, matches: ValuePredicate): boolean {
  const node = unwrapExpression(input);
  if (!node) return matches(MISSING_VALUE);
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") {
    if (node.body.type !== "BlockStatement") return someValue(node.body, matches);
    const result = returnedValue(node.body, matches);
    return result.found || (!result.terminates && matches(MISSING_VALUE));
  }
  if (node.type === "ConditionalExpression") {
    const truthiness = staticTruthiness(node.test);
    if (truthiness !== null)
      return someValue(truthiness ? node.consequent : node.alternate, matches);
    return someValue(node.consequent, matches) || someValue(node.alternate, matches);
  }
  if (node.type === "LogicalExpression") {
    const truthiness = staticTruthiness(node.left);
    if (node.operator === "&&")
      return (
        (truthiness !== false && someValue(node.right, matches)) ||
        (truthiness !== true && matches(MISSING_VALUE))
      );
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

function hasDynamicScriptValue(resolve: ResolveValue, node: AnyNode): boolean {
  if (node.type === "ArrayExpression")
    return node.elements.some((value: AnyNode) =>
      value?.type === "SpreadElement"
        ? resolve(value.argument, (list) => hasDynamicScriptValue(resolve, list))
        : resolve(value, (entry) => hasDynamicScriptEntry(resolve, entry)),
    );
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    staticMemberName(node.callee) === "map"
  )
    return resolve(node.arguments[0], (entry) => hasDynamicScriptEntry(resolve, entry));
  return node.type === "ObjectExpression" && hasDynamicScriptEntry(resolve, node);
}

function hasDynamicScriptEntry(resolve: ResolveValue, node: AnyNode): boolean {
  if (node.type !== "ObjectExpression") {
    const value = node.type === "ChainExpression" ? node.expression : node;
    return (
      (["Identifier", "MemberExpression", "TemplateLiteral"].includes(value.type) ||
        (value.type === "BinaryExpression" && value.operator === "+")) &&
      isRuntimeSource(resolve, value)
    );
  }
  const properties = new Map<string, AnyNode>();
  for (const [key, value] of objectProperties(node)) {
    if (key === "innerHTML" || key === "textContent" || key === "children") {
      properties.set(key, value);
    } else {
      const name = key.toLowerCase();
      if (name === "src" || name === "type") properties.set(name, value);
    }
  }
  if (isDataScriptType(resolve, properties.get("type"))) return false;
  for (const name of SCRIPT_SOURCE_FIELDS) {
    if (resolve(properties.get(name), (value) => isRuntimeSource(resolve, value))) return true;
  }
  return false;
}

function isDataScriptType(resolve: ResolveValue, input: AnyNode): boolean {
  let hasDataType = false;
  const hasOtherType = resolve(input, (node) => {
    const value =
      node.type === "Literal"
        ? node.value
        : node.type === "TemplateLiteral" && node.expressions.length === 0
          ? node.quasis[0].value.cooked
          : null;
    if (typeof value !== "string" || !NON_EXECUTABLE_SCRIPT_TYPES.has(value.toLowerCase()))
      return true;
    hasDataType = true;
    return false;
  });
  return hasDataType && !hasOtherType;
}

function isRuntimeSource(resolve: ResolveValue, node: AnyNode): boolean {
  const inspect = (value: AnyNode) => resolve(value, (part) => isRuntimeSource(resolve, part));
  switch (node.type) {
    case "MissingValue":
    case "Literal":
      return false;
    case "Identifier": {
      const binding = resolveLexicalBinding(node);
      if (!binding || binding.__doctorParent?.type === "ImportDeclaration") return false;
      return !isConstant(binding);
    }
    case "TemplateLiteral":
      return node.expressions.some(inspect);
    case "BinaryExpression":
      return inspect(node.left) || inspect(node.right);
    default:
      return true;
  }
}

function objectProperties(node: AnyNode): Map<string, AnyNode> {
  const properties = new Map<string, AnyNode>();
  const seen = new Set<AnyNode>();
  const apply = (input: AnyNode): void => {
    const value = unwrapExpression(input);
    if (value?.type === "Identifier") {
      const binding = resolveLexicalBinding(value);
      if (isConstant(binding) && !seen.has(binding)) {
        seen.add(binding);
        apply(binding.init);
        seen.delete(binding);
        return;
      }
    }
    if (value?.type !== "ObjectExpression") {
      if (value?.type !== "Literal") properties.clear();
      return;
    }
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        apply(property.argument);
      } else {
        const key = propertyKeyName(property);
        if (key === null) properties.clear();
        else if (property.kind !== "set") properties.set(key, property.value);
      }
    }
  };
  apply(node);
  return properties;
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
