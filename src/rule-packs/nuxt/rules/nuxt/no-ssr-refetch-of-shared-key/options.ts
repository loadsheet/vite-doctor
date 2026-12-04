import {
  type FunctionNode,
  type Node,
  isFunctionNode,
  isUndefined,
  type IsGlobal,
  propertyName,
  staticString,
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { FETCH_KEY_OPTIONS, type Factory, type ObjectNode, type OptionVerdict } from "./model.js";
import { completions, guardOf, walkServer } from "./server-walk.js";
import { property } from "./source.js";

interface OptionValue {
  node: Node;
  text: string;
}

const TRACKED_OPTIONS = new Set(["server", "immediate", "enabled", "getCachedData", "dedupe"]);

export function optionVerdict(
  text: string,
  options: Node | null | undefined,
  factory: Factory | undefined,
): OptionVerdict | "unknown" {
  const own = readOptions(text, options);
  if (!own) return "unknown";
  const factoryOptions = unwrapExpression(factory?.options, TYPE_PARENS_CHAIN_AWAIT);
  if (!factory || !factoryOptions) return classifyOptions(own);
  const overrides = isFunctionNode(factoryOptions);
  const objects: Array<Node | null> | null = overrides
    ? serverReturns(factoryOptions)
    : [factoryOptions];
  if (!objects) return "unknown";
  let verdict: OptionVerdict | undefined;
  for (const object of objects.length ? objects : [null]) {
    const defaults = readOptions(factory.text, object);
    if (!defaults) return "unknown";
    const layers = overrides ? [own, defaults] : [defaults, own];
    const effective = new Map<string, OptionValue>();
    for (const layer of layers) {
      for (const [key, option] of layer) {
        if (factory.kind === "asyncData" && isUndefined(option.node, unscoped)) continue;
        effective.set(key, option);
      }
    }
    const immediateOverride =
      factory.kind === "asyncData" && overrides ? defaults.get("immediate") : undefined;
    const result = classifyOptions(effective, immediateOverride);
    if (verdict && JSON.stringify(verdict) !== JSON.stringify(result)) return "unknown";
    verdict = result;
  }
  return verdict ?? "unknown";
}

function readOptions(text: string, node: Node | null | undefined): Map<string, OptionValue> | null {
  const result = new Map<string, OptionValue>();
  if (!node || isUndefined(node, unscoped)) return result;
  if (node.type !== "ObjectExpression") return null;
  for (const item of node.properties) {
    if (item.type === "SpreadElement") {
      const spread = unwrapExpression(item.argument, TYPE_PARENS_CHAIN_AWAIT);
      if (spread.type !== "LogicalExpression" || spread.operator !== "&&") return null;
      const guard = guardOf(spread.left);
      if (guard === "client") continue;
      if (guard !== "server") return null;
      const nested = readOptions(text, unwrapExpression(spread.right, TYPE_PARENS_CHAIN_AWAIT));
      if (!nested) return null;
      for (const [key, value] of nested) result.set(key, value);
    } else {
      const key = propertyName(item, TYPE_PARENS_CHAIN_AWAIT);
      if (key === undefined) return null;
      if (TRACKED_OPTIONS.has(key)) {
        if (item.kind !== "init") return null;
        result.set(key, { text, node: unwrapExpression(item.value, TYPE_PARENS_CHAIN_AWAIT) });
      }
    }
  }
  return result;
}

// The rule resolves no scopes, so every `undefined` identifier is the global.
const unscoped: IsGlobal = () => true;

function classifyOptions(
  options: Map<string, OptionValue>,
  immediateOverride?: OptionValue,
): OptionVerdict {
  const conditions: string[] = [];
  const server = flagValue(options.get("server"), "server");
  const immediate = flagValue(
    options.get("immediate"),
    "immediate",
    !immediateOverride || isUndefined(immediateOverride.node, unscoped),
  );
  if (typeof server === "string") conditions.push(server);
  if (typeof immediate === "string") conditions.push(immediate);
  const cache = options.get("getCachedData")?.node;
  return {
    fetches: server !== false && immediate !== false,
    defer: isDeferDedupe(options.get("dedupe")?.node),
    cached:
      !!cache &&
      !isUndefined(cache, unscoped) &&
      !(cache.type === "Literal" && cache.value === null),
    cacheReference:
      cache?.type === "Identifier" && !isUndefined(cache, unscoped) ? cache.name : undefined,
    conditions,
    enabled: flagValue(options.get("enabled"), "enabled"),
  };
}

function flagValue(
  option: OptionValue | undefined,
  flag: "server" | "immediate" | "enabled",
  defaults = true,
) {
  if (!option || isUndefined(option.node, unscoped)) return true;
  const { node, text } = option;
  if (node.type === "Literal") {
    if (node.value === null && defaults) return true;
    return flag === "immediate" ? Boolean(node.value) : node.value !== false;
  }
  if (
    node.type === "MemberExpression" ||
    (node.type === "UnaryExpression" && node.operator === "!")
  ) {
    const guard = guardOf(node);
    if (guard === "server" || guard === "client") return guard === "server";
  }
  const label = flag === "enabled" ? "the shared entry's enabled" : flag;
  return `${label} (${text.slice(node.start, node.end)}) is ${flag === "immediate" ? "true" : "not false"}`;
}

function isDeferDedupe(node: Node | null | undefined): boolean {
  const value = unwrapExpression(node, TYPE_PARENS_CHAIN_AWAIT);
  if (staticString(value, TYPE_PARENS_CHAIN_AWAIT) === "defer") return true;
  return (
    value?.type === "LogicalExpression" &&
    (value.operator === "??" || value.operator === "||") &&
    staticString(value.right, TYPE_PARENS_CHAIN_AWAIT) === "defer"
  );
}

/** Object literals a factory function returns on the server; null when one is not a literal. */
function serverReturns(fn: FunctionNode): Array<ObjectNode | null> | null {
  const body = unwrapExpression(fn.body, TYPE_PARENS_CHAIN_AWAIT);
  if (body?.type !== "BlockStatement") return body?.type === "ObjectExpression" ? [body] : null;
  const objects: Array<ObjectNode | null> = [];
  const unresolved: Node[] = [];
  walkServer(guardOf, body.body, (node) => {
    if (node.type === "IfStatement" && guardOf(node.test) === "mixed") unresolved.push(node);
    if (node.type !== "ReturnStatement") return;
    const value = unwrapExpression(node.argument, TYPE_PARENS_CHAIN_AWAIT);
    if (!value || isUndefined(value, unscoped)) objects.push(null);
    else if (value.type === "ObjectExpression") objects.push(value);
    else unresolved.push(value);
  });
  if (completions(body, guardOf).has("normal")) objects.push(null);
  return unresolved.length ? null : objects;
}

/** A factory whose server options never add a key or key-shaping option of their own. */
export function factoryKeepsKey(factory: Factory): boolean {
  const options = unwrapExpression(factory.options, TYPE_PARENS_CHAIN_AWAIT);
  if (!options) return true;
  const objects =
    options.type === "ObjectExpression"
      ? [options]
      : isFunctionNode(options)
        ? (serverReturns(options) ?? [])
        : [];
  return objects.every(
    (object) => !["key", ...FETCH_KEY_OPTIONS].some((name) => property(object, name)),
  );
}
