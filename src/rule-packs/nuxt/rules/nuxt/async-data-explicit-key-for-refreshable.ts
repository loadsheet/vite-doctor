import { relative } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { parseSfcFile, parseVueScripts } from "../../../../core/internal/sfc.js";
import { AnyNode, createRule, report, walkScriptLocal } from "./shared.js";
import {
  fileMayCallAsyncData,
  getAsyncDataCall,
  getObjectPropertyValue,
  isFunctionNode,
  propertyKeyName,
  unwrapExpression,
} from "./async-data.js";

const RULE_ID = "nuxt/async-data-explicit-key-for-refreshable";
const KEYED_CONSUMERS = new Set(["refreshNuxtData", "clearNuxtData", "useNuxtData"]);
const FETCH_CALLS = new Set(["useFetch", "useLazyFetch"]);
const ASYNC_DATA_CALLS = new Set(["useAsyncData", "useLazyAsyncData"]);
const FACTORY_CALLS = new Set(["createUseFetch", "createUseAsyncData"]);
// Options that feed useFetch's generated key; a shared explicit key would merge their requests.
const KEY_SEGMENT_OPTIONS = ["query", "params", "body", "baseURL", "method"];
const DATA_KEY_TEXT_RE =
  /\b(?:refreshNuxtData|clearNuxtData|useNuxtData|use(?:Lazy)?(?:Fetch|AsyncData)|createUse(?:Fetch|AsyncData))\b|\bkey\s*:/;
const SCRIPT_RE = /\.(?:vue|[cm]?[jt]sx?)$/;

interface KeyedConsumer {
  callee: string;
  file: string;
  line: number;
}

interface DataKeyIndex {
  consumers: Map<string, KeyedConsumer>;
  declared: Set<string>;
  patterns: RegExp[];
  /** Some call sets a key Doctor cannot read, so it may claim any consumer's key. */
  opaque: boolean;
}

export const asyncDataExplicitKeyForRefreshable = createRule({
  meta: {
    id: RULE_ID,
    title: "Key async data that a keyed refresh addresses",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/composables/use-fetch#params",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    if (!fileMayCallAsyncData(ctx)) return;
    const index = await dataKeyIndex(ctx);
    if (!index.consumers.size || index.opaque) return;
    return {
      CallExpression(node: AnyNode) {
        const call = getAsyncDataCall(ctx, node);
        if (!call || call.hasExplicitKey || !FETCH_CALLS.has(call.name)) return;
        const url = literalString(node.arguments?.[0]);
        if (url === null || !hasPlainOptions(node.arguments?.[1])) return;
        const consumer = index.consumers.get(url);
        if (!consumer || index.declared.has(url) || index.patterns.some((re) => re.test(url)))
          return;
        const where = `${relative(ctx.project.root, consumer.file)}:${consumer.line}`;
        const keyed = `${consumer.callee}('${url}')`;
        report(
          ctx,
          node,
          RULE_ID,
          "warn",
          "fetching",
          `${keyed} in ${where} never reaches this ${call.name}(). Without a key option, Nuxt keys the call by a hash of its call site and request, not by its URL, and no other call declares the key '${url}'.`,
          `Set key: '${url}' on this call so ${keyed} reaches it.`,
        );
      },
    };
  },
});

function hasPlainOptions(node: AnyNode): boolean {
  if (!node) return true;
  const options = unwrapExpression(node);
  if (options?.type !== "ObjectExpression") return false;
  if (options.properties?.some((property: AnyNode) => property.type !== "Property")) return false;
  return KEY_SEGMENT_OPTIONS.every((key) => !getObjectPropertyValue(options, key));
}

function dataKeyIndex(ctx: RuleContext): Promise<DataKeyIndex> {
  const cacheKey = "nuxt:async-data-key-index";
  const cached = ctx.cache.get<Promise<DataKeyIndex>>(cacheKey);
  if (cached) return cached;
  const index = buildDataKeyIndex(ctx);
  ctx.cache.set(cacheKey, index);
  return index;
}

async function buildDataKeyIndex(ctx: RuleContext): Promise<DataKeyIndex> {
  const index: DataKeyIndex = {
    consumers: new Map(),
    declared: new Set(),
    patterns: [],
    opaque: false,
  };
  for (const file of (await ctx.inventory.importGraph()).files) {
    if (!SCRIPT_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
    const text = ctx.fs.readText(file);
    if (text === undefined || !DATA_KEY_TEXT_RE.test(text)) continue;
    const program = await parseProgram(file, text);
    if (!program) continue;
    walkScriptLocal(program, (node: AnyNode) => {
      if (node.type === "Property" && propertyKeyName(node) === "key") {
        const key = literalString(node.value);
        if (key !== null) index.declared.add(key);
        return;
      }
      if (node.type !== "CallExpression" || node.callee?.type !== "Identifier") return;
      const name: string = node.callee.name;
      if (KEYED_CONSUMERS.has(name)) collectConsumers(ctx, index, file, text, name, node);
      else if (FETCH_CALLS.has(name)) collectKey(index, node.arguments?.[1], true);
      else if (FACTORY_CALLS.has(name)) collectKey(index, node.arguments?.[0], true);
      else if (ASYNC_DATA_CALLS.has(name)) collectAsyncDataKey(index, node);
    });
  }
  return index;
}

async function parseProgram(file: string, text: string): Promise<AnyNode> {
  try {
    if (!file.endsWith(".vue")) return parseScript(file, text);
    const sfc = await parseSfcFile(file, text);
    return parseVueScripts(file, sfc.descriptor, text);
  } catch {
    return null;
  }
}

function collectConsumers(
  ctx: RuleContext,
  index: DataKeyIndex,
  file: string,
  text: string,
  callee: string,
  node: AnyNode,
) {
  const first = unwrapExpression(node.arguments?.[0]);
  const keys = first?.type === "ArrayExpression" ? first.elements : [first];
  for (const element of keys ?? []) {
    const key = literalString(element);
    if (key === null || index.consumers.has(key)) continue;
    const { line } = ctx.helpers.rangeFromOffsets(file, text, element.start, element.end);
    index.consumers.set(key, { callee, file, line });
  }
}

function collectKey(index: DataKeyIndex, options: AnyNode, inOptions: boolean) {
  if (!options) return;
  const object = unwrapExpression(options);
  if (object?.type !== "ObjectExpression") {
    if (inOptions) index.opaque = true;
    return;
  }
  if (object.properties?.some((property: AnyNode) => property.type !== "Property")) {
    index.opaque = true;
    return;
  }
  const key = getObjectPropertyValue(object, "key");
  if (key) collectKeyValue(index, key);
}

function collectAsyncDataKey(index: DataKeyIndex, node: AnyNode) {
  const first = unwrapExpression(node.arguments?.[0]);
  if (!first) return;
  if (isFunctionNode(first)) collectKey(index, node.arguments?.[1], true);
  else collectKeyValue(index, first);
}

function collectKeyValue(index: DataKeyIndex, value: AnyNode) {
  const key = literalString(value);
  if (key !== null) index.declared.add(key);
  else {
    const pattern = templatePattern(value);
    if (pattern) index.patterns.push(pattern);
    else index.opaque = true;
  }
}

function literalString(node: AnyNode): string | null {
  const value = unwrapExpression(node);
  if (
    (value?.type === "Literal" || value?.type === "StringLiteral") &&
    typeof value.value === "string"
  )
    return value.value;
  if (value?.type === "TemplateLiteral" && !value.expressions?.length)
    return value.quasis?.[0]?.value?.cooked ?? null;
  return null;
}

function templatePattern(node: AnyNode): RegExp | null {
  const value = unwrapExpression(node);
  if (value?.type !== "TemplateLiteral") return null;
  const parts = (value.quasis ?? []).map((quasi: AnyNode) =>
    String(quasi.value?.cooked ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^${parts.join(".*")}$`);
}
