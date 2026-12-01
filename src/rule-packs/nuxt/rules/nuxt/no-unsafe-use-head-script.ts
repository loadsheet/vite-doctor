import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
  unwrapExpression,
} from "../../../../core/internal/request-values.js";
import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../core/rule-authoring.js";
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
    const writes = new WeakMap<object, AnyNode[]>();
    return {
      CallExpression(node: AnyNode) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        const reader = createValueReader(ctx, node, writes);
        if (!reader.resolve(node.arguments?.[0], (head) => hasDynamicScript(reader, head))) return;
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

function hasDynamicScript(reader: ValueReader, head: AnyNode): boolean {
  if (head.type !== "ObjectExpression") return false;
  return reader.resolve(reader.properties(head).get("script"), (list) =>
    hasDynamicScriptValue(reader, list),
  );
}

type ValuePredicate = (node: AnyNode) => boolean;
type ResolveValue = (input: AnyNode, matches: ValuePredicate) => boolean;
interface ValueReader {
  resolve: ResolveValue;
  properties: (node: AnyNode) => Map<string, AnyNode>;
  elements: (node: AnyNode) => AnyNode[];
}
const MISSING_VALUE = { type: "MissingValue" };
const UNKNOWN_VALUE = { type: "UnknownValue" };
const REF_WRAPPERS = new Set(["ref", "shallowRef", "computed"]);
const ARRAY_MUTATORS = new Set([
  "push",
  "unshift",
  "pop",
  "shift",
  "splice",
  "fill",
  "copyWithin",
  "reverse",
  "sort",
]);

interface HeadWrite {
  node: AnyNode;
  key: string | undefined;
  value: AnyNode;
  method?: string;
}

function createValueReader(
  ctx: RuleContext,
  call: AnyNode,
  cache: WeakMap<object, AnyNode[]>,
): ValueReader {
  let at = call;
  const mutations = new Map<AnyNode, HeadWrite[]>();
  const wrapperName = (node: AnyNode) =>
    importedName(ctx, node.callee, (source) => source === "vue");
  const changes = (node: AnyNode, read: AnyNode) =>
    (mutations.get(node) ?? []).flatMap((write) => {
      const relation = writeRelation(write.node, read, call);
      return relation ? [{ ...write, definite: relation === "definite" }] : [];
    });

  const ownProperties = (node: AnyNode, read: AnyNode): Map<string, AnyNode> =>
    objectProperties(node, stored, (object, properties, readSite) => {
      for (const { key, value, definite } of changes(object, readSite ?? read)) {
        if (key === undefined) {
          for (const [name, previous] of properties) {
            properties.set(name, alternatives(previous, value));
          }
        } else if (definite && value === MISSING_VALUE) {
          properties.delete(key);
        } else if (definite) {
          properties.set(key, value);
        } else {
          properties.set(key, alternatives(properties.get(key), value));
        }
      }
    });

  const elements = (node: AnyNode, read: AnyNode): AnyNode[] => {
    let entries: AnyNode[] = node.elements;
    for (const { key, value, method, definite } of changes(node, read)) {
      if (method === "push" || method === "unshift") {
        entries = method === "push" ? [...entries, ...value] : [...value, ...entries];
      } else if (method === "reverse" || method === "sort") {
        if (method === "reverse") entries = [...entries].reverse();
      } else if (method === "pop" || method === "shift") {
        if (definite) entries = method === "pop" ? entries.slice(0, -1) : entries.slice(1);
      } else if (
        key === "length" &&
        value?.type === "Literal" &&
        Number.isInteger(value.value) &&
        value.value >= 0
      ) {
        if (definite) entries = entries.slice(0, value.value);
      } else if (
        key !== undefined &&
        /^(?:0|[1-9]\d*)$/.test(key) &&
        Number(key) <= entries.length
      ) {
        const index = Number(key);
        entries = entries.slice();
        entries[index] = definite ? value : alternatives(entries[index], value);
      } else {
        entries = [];
      }
    }
    return entries;
  };

  function refValue(node: AnyNode, read: AnyNode): AnyNode {
    let value = node.arguments[0];
    for (const write of changes(node, read)) {
      if (write.key !== "value" && write.key !== undefined) continue;
      value =
        write.definite && write.key === "value" ? write.value : alternatives(value, write.value);
    }
    return value;
  }

  const projecting = new Set<AnyNode>();
  function stored(input: AnyNode, read: AnyNode): AnyNode {
    const node = unwrapExpression(input);
    if (!node || projecting.has(node)) return null;
    projecting.add(node);
    try {
      if (node.type === "Identifier") {
        const binding = resolveLexicalBinding(node);
        return isConstant(binding) ? stored(binding.init, binding) : null;
      }
      if (node.type === "MemberExpression") {
        const object = stored(node.object, read);
        const key = staticMemberName(node);
        if (key === undefined) return null;
        if (object?.type === "CallExpression" && key === "value")
          return stored(refValue(object, read), read);
        if (object?.type === "ObjectExpression")
          return stored(ownProperties(object, read).get(key), read);
        if (object?.type === "ArrayExpression" && /^(?:0|[1-9]\d*)$/.test(key))
          return stored(elements(object, read)[Number(key)], read);
        return null;
      }
      if (node.type === "CallExpression") {
        const wrapper = wrapperName(node);
        if (wrapper === "reactive" || wrapper === "shallowReactive")
          return stored(node.arguments[0], read);
        if (!wrapper || !REF_WRAPPERS.has(wrapper)) return null;
      }
      return node;
    } finally {
      projecting.delete(node);
    }
  }

  for (const operation of precedingWrites(call, cache)) {
    const target = unwrapExpression(operation.left ?? operation.argument ?? operation.callee);
    if (target?.type !== "MemberExpression") continue;
    const receiver = stored(target.object, operation);
    const key = staticMemberName(target);
    const method = operation.type === "CallExpression" ? key : undefined;
    if (operation.type === "CallExpression" && (receiver?.type !== "ArrayExpression" || !method))
      continue;
    if (!["ObjectExpression", "ArrayExpression", "CallExpression"].includes(receiver?.type))
      continue;
    const value = method
      ? operation.arguments
      : operation.operator === "="
        ? operation.right
        : operation.operator === "delete"
          ? MISSING_VALUE
          : UNKNOWN_VALUE;
    const write = { node: operation, key, value, method };
    const previous = mutations.get(receiver);
    if (previous) previous.push(write);
    else mutations.set(receiver, [write]);
  }

  const seen = new Set<AnyNode>();
  const resolve: ResolveValue = (input, matches) =>
    someValue(input, (node, getterRead) => {
      const previous = at;
      if (getterRead) at = getterRead;
      try {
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
        if (node.type === "MemberExpression" && staticMemberName(node) === "value") {
          const ref = stored(node.object, node);
          if (ref?.type === "CallExpression" && !seen.has(node)) {
            seen.add(node);
            const found = resolve(refValue(ref, node), matches);
            seen.delete(node);
            return found;
          }
        }
        if (node.type === "CallExpression") {
          const wrapper = wrapperName(node);
          if (wrapper && VUE_VALUE_WRAPPERS.has(wrapper)) {
            const argument = REF_WRAPPERS.has(wrapper) ? refValue(node, at) : node.arguments[0];
            const getter = wrapper === "computed" ? objectProperties(argument).get("get") : null;
            return resolve(getter ?? argument, matches);
          }
        }
        return matches(node);
      } finally {
        at = previous;
      }
    });
  return {
    resolve,
    properties: (node) => ownProperties(node, at),
    elements: (node) => elements(node, at),
  };
}

function alternatives(previous: AnyNode, value: AnyNode): AnyNode {
  return { type: "ConditionalExpression", consequent: previous ?? MISSING_VALUE, alternate: value };
}

function precedingWrites(call: AnyNode, cache: WeakMap<object, AnyNode[]>): AnyNode[] {
  let program = call;
  while (program.__doctorParent) program = program.__doctorParent;
  let writes = cache.get(program);
  if (!writes) {
    const collected: AnyNode[] = [];
    walkScriptLocal(program, (node) => {
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        (node.type === "UnaryExpression" && node.operator === "delete") ||
        (node.type === "CallExpression" &&
          node.callee.type === "MemberExpression" &&
          ARRAY_MUTATORS.has(staticMemberName(node.callee) ?? ""))
      )
        collected.push(node);
    });
    writes = collected.sort((left, right) => left.end - right.end);
    cache.set(program, writes);
  }
  return writes;
}

function writeRelation(
  write: AnyNode,
  read: AnyNode,
  call: AnyNode,
): "definite" | "possible" | undefined {
  const scope = nearestFunctionOrProgram(write);
  let anchor = read;
  if (nearestFunctionOrProgram(read) !== scope && nearestFunctionOrProgram(call) === scope) {
    anchor = call;
  }
  const ancestors = new Set<AnyNode>();
  for (let node = anchor; node; node = node.__doctorParent) {
    ancestors.add(node);
    if (node === scope) break;
    if (nearestFunctionOrProgram(node) === node) anchor = node;
  }
  if (!ancestors.has(scope) || write.end > anchor.start) return;
  let definite = true;
  for (
    let child = write, parent = child.__doctorParent;
    parent && parent !== scope;
    child = parent, parent = parent.__doctorParent
  ) {
    if (ancestors.has(child)) return;
    if (ancestors.has(parent) && (parent.type === "BlockStatement" || parent.type === "Program"))
      break;
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      child !== parent.test
    ) {
      if (ancestors.has(parent)) return;
      const truthiness = staticTruthiness(parent.test);
      if (truthiness !== null && child !== (truthiness ? parent.consequent : parent.alternate))
        return;
      definite &&= truthiness !== null;
    } else if (parent.type === "LogicalExpression" && child === parent.right) {
      const fallback = logicalFallback(parent.operator);
      if (!expressionResults(parent.left, (_, kind) => (kind & fallback) !== 0)) return;
      definite &&= !expressionResults(parent.left, (_, kind) => (kind & ~fallback) !== 0);
    } else if (
      [
        "SwitchCase",
        "CatchClause",
        "TryStatement",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "WhileStatement",
        "DoWhileStatement",
      ].includes(parent.type)
    ) {
      definite = false;
    }
  }
  return definite ? "definite" : "possible";
}

type ReadPredicate = (node: AnyNode, getterRead?: AnyNode) => boolean;
const TRUTHY = 1;
const FALSY = 2;
const NULLISH = 4;
const ANY_VALUE = TRUTHY | FALSY | NULLISH;

function logicalFallback(operator: string): number {
  return operator === "&&" ? TRUTHY : operator === "||" ? FALSY | NULLISH : NULLISH;
}

function someValue(input: AnyNode, matches: ReadPredicate): boolean {
  return expressionResults(input, (node) => {
    if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression")
      return matches(node);
    if (node.body.type !== "BlockStatement")
      return someValue(node.body, (value, read) => matches(value, read ?? node.body));
    const result = returnedValue(node.body, matches);
    return result.found || (!result.terminates && matches(MISSING_VALUE));
  });
}

function expressionResults(
  input: AnyNode,
  visit: (node: AnyNode, kind: number) => boolean,
): boolean {
  const node = unwrapExpression(input);
  if (
    !node ||
    node === MISSING_VALUE ||
    (node.type === "UnaryExpression" && node.operator === "void")
  )
    return visit(MISSING_VALUE, NULLISH);
  if (node.type === "ConditionalExpression") {
    const truthiness = staticTruthiness(node.test);
    return (
      (truthiness !== false && expressionResults(node.consequent, visit)) ||
      (truthiness !== true && expressionResults(node.alternate, visit))
    );
  }
  if (node.type === "LogicalExpression") {
    const fallback = logicalFallback(node.operator);
    let canFallBack = false;
    const found = expressionResults(node.left, (value, kind) => {
      canFallBack ||= (kind & fallback) !== 0;
      const kept = kind & ~fallback;
      return (
        kept !== 0 &&
        visit(
          node.operator === "&&" && staticTruthiness(value) === null ? MISSING_VALUE : value,
          kept,
        )
      );
    });
    return found || (canFallBack && expressionResults(node.right, visit));
  }
  const truthiness = staticTruthiness(node);
  const kind =
    node.type === "Literal" && node.value === null
      ? NULLISH
      : truthiness === null
        ? ANY_VALUE
        : truthiness
          ? TRUTHY
          : FALSY;
  return visit(node, kind);
}

function returnedValue(
  node: AnyNode,
  matches: ReadPredicate,
): { found: boolean; terminates: boolean } {
  const empty = { found: false, terminates: false };
  if (!node) return empty;
  if (node.type === "ReturnStatement")
    return {
      found: someValue(node.argument, (value, read) => matches(value, read ?? node)),
      terminates: true,
    };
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
  if (
    [
      "ObjectExpression",
      "ArrayExpression",
      "ArrowFunctionExpression",
      "FunctionExpression",
    ].includes(node?.type)
  )
    return true;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return Boolean(node.quasis[0].value.cooked);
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

function hasDynamicScriptValue(reader: ValueReader, node: AnyNode): boolean {
  const { resolve } = reader;
  if (node.type === "ArrayExpression")
    return reader
      .elements(node)
      .some((value) =>
        value?.type === "SpreadElement"
          ? resolve(value.argument, (list) => hasDynamicScriptValue(reader, list))
          : resolve(value, (entry) => hasDynamicScriptEntry(reader, entry)),
      );
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    staticMemberName(node.callee) === "map"
  )
    return resolve(node.arguments[0], (entry) => hasDynamicScriptEntry(reader, entry));
  return node.type === "ObjectExpression" && hasDynamicScriptEntry(reader, node);
}

function hasDynamicScriptEntry(reader: ValueReader, node: AnyNode): boolean {
  const { resolve } = reader;
  if (node.type !== "ObjectExpression") {
    const value = node.type === "ChainExpression" ? node.expression : node;
    return (
      (["Identifier", "MemberExpression", "TemplateLiteral"].includes(value.type) ||
        (value.type === "BinaryExpression" && value.operator === "+")) &&
      isRuntimeSource(resolve, value)
    );
  }
  const properties = new Map<string, AnyNode>();
  for (const [key, value] of reader.properties(node)) {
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

function objectProperties(
  node: AnyNode,
  readSpread?: (node: AnyNode, read: AnyNode) => AnyNode,
  applyWrites?: (node: AnyNode, properties: Map<string, AnyNode>, read: AnyNode) => void,
): Map<string, AnyNode> {
  const seen = new Set<AnyNode>();
  const readObject = (
    input: AnyNode,
    read?: AnyNode,
  ): { properties: Map<string, AnyNode>; opaque: boolean } => {
    const value = unwrapExpression(input);
    if (value?.type === "Identifier") {
      const binding = resolveLexicalBinding(value);
      if (isConstant(binding) && !seen.has(binding)) {
        seen.add(binding);
        const result = readObject(binding.init, read);
        seen.delete(binding);
        return result;
      }
    }
    const properties = new Map<string, AnyNode>();
    if (value?.type !== "ObjectExpression" || seen.has(value))
      return { properties, opaque: value?.type !== "Literal" };
    seen.add(value);
    let opaque = false;
    for (const property of value.properties) {
      if (property.type === "SpreadElement") {
        const spread = property.argument;
        const source = readObject(readSpread ? readSpread(spread, spread) : spread, spread);
        if (source.opaque) {
          opaque = true;
          properties.clear();
        }
        for (const [key, entry] of source.properties) properties.set(key, entry);
      } else {
        const key = propertyKeyName(property);
        if (key === null) {
          opaque = true;
          properties.clear();
        } else if (property.kind !== "set") properties.set(key, property.value);
      }
    }
    applyWrites?.(value, properties, read);
    seen.delete(value);
    return { properties, opaque };
  };
  return readObject(node).properties;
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
