import { isAbsolute, join, relative, resolve } from "pathe";
import type { RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import { fileScriptScope } from "../../../../core/internal/script-scope.js";
import { parseSfcFile, parseVueScripts } from "../../../../core/internal/sfc.js";
import { AnyNode, createRule, report, walkScriptLocal } from "./shared.js";
import { getObjectPropertyValue, isFunctionNode, unwrapExpression } from "./async-data.js";
import { isNuxtAppExport } from "./nuxt-app-binding.js";

const RULE_ID = "nuxt/async-data-explicit-key-for-refreshable";
const KEYED_CONSUMERS = new Set(["refreshNuxtData", "clearNuxtData"]);
const FETCH_CALLS = new Set(["useFetch", "useLazyFetch"]);
const ASYNC_DATA_CALLS = new Set(["useAsyncData", "useLazyAsyncData"]);
const FACTORY_CALLS = new Set(["createUseFetch", "createUseAsyncData"]);
const PRODUCERS = new Set([...FETCH_CALLS, ...ASYNC_DATA_CALLS, ...FACTORY_CALLS]);
const CACHE_ACCESSOR = "useNuxtData";
// Options that feed useFetch's generated key or change what it fetches or caches. A candidate with
// one of these is not the same request as the consumer's URL key.
const NOT_CANDIDATE_OPTIONS = [
  "query",
  "params",
  "body",
  "baseURL",
  "method",
  "$fetch",
  "getCachedData",
];
const CONSUMER_TEXT_RE = /\b(?:refreshNuxtData|clearNuxtData)\b/;
const DATA_KEY_TEXT_RE =
  /\b(?:refreshNuxtData|clearNuxtData|useNuxtData|use(?:Lazy)?(?:Fetch|AsyncData)|createUse(?:Fetch|AsyncData))\b/;
const SCRIPT_RE = /\.(?:vue|[cm]?[jt]sx?)$/;
const NUXT_CONFIG_RE = /(?:^|\/)nuxt\.config\.[cm]?[jt]s$/;
const NUXT_CONFIG_FILES = [
  "nuxt.config.ts",
  "nuxt.config.mts",
  "nuxt.config.js",
  "nuxt.config.mjs",
];

interface Candidate {
  file: string;
  line: number;
}

interface KeyEvidence {
  declared: Set<string>;
  patterns: RegExp[];
  incomplete: boolean;
}

interface DataKeyIndex extends KeyEvidence {
  cache: KeyEvidence;
  /** Unkeyed useFetch calls by their static URL. */
  candidates: Map<string, Candidate[]>;
}

export const asyncDataExplicitKeyForRefreshable = createRule({
  meta: {
    id: RULE_ID,
    title: "Keyed refresh that reaches no async data",
    category: "fetching",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/api/utils/refresh-nuxt-data",
    cacheScope: "none",
    requires: { script: true, nuxt: true, crossFile: true },
  },
  async create(ctx) {
    const nuxt = ctx.project.nuxt;
    if (!nuxt || !CONSUMER_TEXT_RE.test(ctx.file.text)) return;
    const index = await dataKeyIndex(ctx);
    if (index.incomplete) return;
    return {
      Program() {
        const scope = fileScriptScope(ctx);
        if (!scope) return;
        for (const call of scriptNodesOfType(scope.ast, "CallExpression")) {
          const callee = call.callee;
          if (callee?.type !== "Identifier" || !KEYED_CONSUMERS.has(callee.name)) continue;
          if (
            !isNuxtAppExport(
              scope.references.get(callee),
              nuxt,
              callee.name,
              "composables/asyncData",
            )
          )
            continue;
          reportUnreachedKeys(ctx, index, call, callee.name);
        }
      },
    };
  },
});

function reportUnreachedKeys(ctx: RuleContext, index: DataKeyIndex, node: AnyNode, callee: string) {
  const clearing = callee === "clearNuxtData";
  const unreached = consumerKeys(node).filter(
    (key) =>
      !mayHaveKey(index, key) &&
      !(clearing && mayHaveKey(index.cache, key)) &&
      index.candidates.has(key),
  );
  if (!unreached.length) return;
  const keys = unreached.map((key) => JSON.stringify(key)).join(", ");
  const multiple = unreached.length > 1;
  const candidates = unreached
    .flatMap((key) => index.candidates.get(key) ?? [])
    .map((candidate) => `${relative(ctx.project.root, candidate.file)}:${candidate.line}`);
  report(
    ctx,
    node,
    RULE_ID,
    "warn",
    "fetching",
    `${callee}() names ${keys}, but no useFetch() or useAsyncData() call declares ${multiple ? "these keys" : "that key"}${clearing ? ", and no useNuxtData() call can account for them" : ""}. ${multiple ? "These keys reach" : "This key reaches"} no data. Without a key option, Nuxt keys useFetch() by a hash of its call site and request, not by its URL. Unkeyed useFetch() calls for the same URL, any of which this call may have meant: ${candidates.join(", ")}.`,
    multiple
      ? `For each unreached key, find the intended fetch and set its key option to that key.`
      : `Find the intended fetch and set key: ${keys} on that call, or call the ${clearing ? "clear" : "refresh"}() it returns instead.`,
  );
}

function consumerKeys(node: AnyNode): string[] {
  const first = unwrapExpression(node.arguments?.[0]);
  const elements: AnyNode[] = first?.type === "ArrayExpression" ? first.elements : [first];
  const keys = new Set<string>();
  for (const element of elements ?? []) {
    const key = literalString(element);
    if (key !== null) keys.add(key);
  }
  return [...keys];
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
    declared: new Set(),
    patterns: [],
    cache: { declared: new Set(), patterns: [], incomplete: false },
    candidates: new Map(),
    incomplete: hasExternalLayers(ctx),
  };
  if (index.incomplete) return index;
  for (const file of (await ctx.inventory.importGraph()).files) {
    if (!SCRIPT_RE.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    if (NUXT_CONFIG_RE.test(file)) {
      if (/\bextends\b/.test(text)) index.incomplete = true;
      continue;
    }
    if (!mayNameDataCall(text)) continue;
    const program = await parseProgram(file, text);
    if (!program) continue;
    walkScriptLocal(program, (node: AnyNode) => visitProducer(ctx, index, file, text, node));
    if (index.incomplete) return index;
  }
  return index;
}

/** Escapes and line continuations can spell a producer name without its literal text. */
function mayNameDataCall(text: string): boolean {
  if (DATA_KEY_TEXT_RE.test(text)) return true;
  if (!text.includes("\\")) return false;
  const unescaped = text
    .replace(/\\u\{([\da-f]{1,6})\}|\\u([\da-f]{4})/gi, (_, braced, hex) => {
      const code = Number.parseInt(braced ?? hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\\(?:\r\n|[\n\r\u2028\u2029])?/g, "");
  return DATA_KEY_TEXT_RE.test(unescaped);
}

/** Nuxt also loads plugins and composables from layers, which Doctor's source walk misses. */
function hasExternalLayers(ctx: RuleContext): boolean {
  const root = ctx.project.root;
  const layers = ctx.project.nuxt?.layers ?? [];
  if (layers.some((layer) => isOutside(root, resolve(root, layer.root)))) return true;
  return NUXT_CONFIG_FILES.some((name) =>
    /\bextends\b/.test(ctx.fs.readText(join(root, name)) ?? ""),
  );
}

function isOutside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.startsWith("..") || isAbsolute(rel) || rel.split("/").includes("node_modules");
}

function visitProducer(
  ctx: RuleContext,
  index: DataKeyIndex,
  file: string,
  text: string,
  node: AnyNode,
) {
  if (node.type === "ImportSpecifier") {
    const imported = node.imported?.name ?? node.imported?.value;
    if (node.local?.name !== imported) markOpaqueKeySource(index, imported);
    return;
  }
  if (
    node.type === "VariableDeclarator" ||
    node.type === "AssignmentExpression" ||
    node.type === "Property"
  ) {
    const value = unwrapExpression(node.init ?? node.right ?? node.value);
    if (value?.type === "Identifier") markOpaqueKeySource(index, value.name);
    return;
  }
  if (node.type !== "CallExpression") return;
  const callee = unwrapExpression(node.callee);
  if (callee?.type === "MemberExpression" || callee?.type === "StaticMemberExpression") {
    markOpaqueKeySource(index, memberName(callee));
    return;
  }
  if (callee?.type !== "Identifier") return;
  if (callee.name === CACHE_ACCESSOR) {
    collectKey(index.cache, node.arguments?.[0]);
    return;
  }
  if (!PRODUCERS.has(callee.name)) return;
  if (
    FACTORY_CALLS.has(callee.name) ||
    node.arguments?.some((argument: AnyNode) => argument.type === "SpreadElement")
  ) {
    index.incomplete = true;
    return;
  }
  if (ASYNC_DATA_CALLS.has(callee.name)) {
    const first = unwrapExpression(node.arguments?.[0]);
    const second = unwrapExpression(node.arguments?.[1]);
    const hasPossibleHandler = second && second.type !== "ObjectExpression";
    if (first && (!isFunctionNode(first) || hasPossibleHandler)) collectKey(index, first);
    return;
  }
  const options = unwrapExpression(node.arguments?.[1]);
  if (options && options.type !== "ObjectExpression") {
    index.incomplete = true;
    return;
  }
  if (options?.properties?.some((property: AnyNode) => property.type !== "Property")) {
    index.incomplete = true;
    return;
  }
  if (options?.properties?.some((property: AnyNode) => property.computed)) {
    index.incomplete = true;
    return;
  }
  const key = getObjectPropertyValue(options, "key");
  if (key) {
    collectKey(index, key);
    return;
  }
  const url = literalString(node.arguments?.[0]);
  if (url === null || NOT_CANDIDATE_OPTIONS.some((name) => getObjectPropertyValue(options, name)))
    return;
  const { line } = ctx.helpers.rangeFromOffsets(file, text, node.start, node.end);
  const list = index.candidates.get(url) ?? [];
  list.push({ file, line });
  index.candidates.set(url, list);
}

function memberName(node: AnyNode): string | null {
  const property = node.property;
  if (!property) return null;
  if (property.type === "Identifier" && !node.computed) return property.name;
  return literalString(property);
}

function markOpaqueKeySource(index: DataKeyIndex, name: string | null) {
  if (name === CACHE_ACCESSOR) index.cache.incomplete = true;
  else if (name && PRODUCERS.has(name)) index.incomplete = true;
}

function mayHaveKey(evidence: KeyEvidence, key: string): boolean {
  return (
    evidence.incomplete ||
    evidence.declared.has(key) ||
    evidence.patterns.some((re) => re.test(key))
  );
}

function collectKey(index: KeyEvidence, value: AnyNode) {
  const key = literalString(value);
  if (key !== null) {
    index.declared.add(key);
    return;
  }
  const pattern = templatePattern(value);
  if (pattern) index.patterns.push(pattern);
  else index.incomplete = true;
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

/** A template key can produce any value its fixed parts allow, so it covers consumers that fit. */
function templatePattern(node: AnyNode): RegExp | null {
  const value = unwrapExpression(node);
  if (value?.type !== "TemplateLiteral") return null;
  const parts = (value.quasis ?? []).map((quasi: AnyNode) =>
    String(quasi.value?.cooked ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^${parts.join(".*")}$`);
}
