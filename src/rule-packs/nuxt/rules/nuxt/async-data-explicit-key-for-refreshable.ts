import { isAbsolute, join, relative, resolve } from "pathe";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../core/index.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import {
  analyzeScript,
  analyzeVueScriptBlocks,
  fileScriptScope,
  scopeDialect,
  type ScriptScope,
  type ScopeReference,
} from "../../../../core/internal/script-scope.js";
import { parseSfcFile } from "../../../../core/internal/sfc.js";
import { scopeNode, type Node, type NodeOf } from "../../../../core/ast.js";
import { createRule, report } from "./shared.js";
import { getObjectPropertyValue, isFunctionNode, unwrapExpression } from "./async-data.js";
import { isNuxtAppExport, isNuxtAppSource } from "./nuxt-app-binding.js";

const RULE_ID = "nuxt/async-data-explicit-key-for-refreshable";
const REFRESH = "refreshNuxtData";
const FETCH_CALLS = new Set(["useFetch", "useLazyFetch"]);
const ASYNC_DATA_CALLS = new Set(["useAsyncData", "useLazyAsyncData"]);
const FACTORY_CALLS = new Set(["createUseFetch", "createUseAsyncData"]);
const PRODUCERS = new Set([...FETCH_CALLS, ...ASYNC_DATA_CALLS, ...FACTORY_CALLS]);
const PRODUCER_MODULES = ["composables/fetch", "composables/asyncData"];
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
const CONSUMER_TEXT_RE = /\brefreshNuxtData\b/;
const DATA_KEY_TEXT_RE =
  /(?:#app\b|#imports\b|["']nuxt(?:["'/])|\/nuxt\/dist\/app\/|\b(?:use(?:Lazy)?(?:Fetch|AsyncData)|createUse(?:Fetch|AsyncData))\b)/;
const SCRIPT_RE = /\.(?:vue|[cm]?[jt]sx?)$/;
const NUXT_CONFIG_RE = /(?:^|\/)nuxt\.config\.(?:[cm]?[jt]s|json)$/;
const NUXT_CONFIG_FILES = [
  "nuxt.config.ts",
  "nuxt.config.mts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.json",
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
        // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
        const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
        const scope =
          descriptor?.script && descriptor.scriptSetup
            ? analyzeVueScriptBlocks(descriptor, ctx.file.text)
            : fileScriptScope(ctx);
        if (!scope) return;
        for (const call of scriptNodesOfType(scope.ast, "CallExpression")) {
          const callee = call.callee;
          if (callee.type !== "Identifier" || callee.name !== REFRESH) continue;
          if (
            !isNuxtAppExport(scope.references.get(callee), nuxt, REFRESH, "composables/asyncData")
          )
            continue;
          reportUnreachedKeys(ctx, index, call);
        }
      },
    };
  },
});

type CallNode = NodeOf<"CallExpression">;

function reportUnreachedKeys(ctx: RuleContext, index: DataKeyIndex, node: CallNode) {
  const unreached = consumerKeys(node).filter(
    (key) => !mayHaveKey(index, key) && index.candidates.has(key),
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
    `${REFRESH}() names ${keys}, but no useFetch() or useAsyncData() call declares ${multiple ? "these keys" : "that key"}. ${multiple ? "These keys reach" : "This key reaches"} no data. Without a key option, Nuxt keys useFetch() by a hash of its call site and request, not by its URL. Unkeyed useFetch() calls for the same URL, any of which this call may have meant: ${candidates.join(", ")}.`,
    multiple
      ? `For each unreached key, find the intended fetch and set its key option to that key.`
      : `Find the intended fetch and set key: ${keys} on that call, or call the refresh() it returns instead.`,
  );
}

function consumerKeys(node: CallNode): string[] {
  const first = unwrapExpression(node.arguments.at(0));
  const elements = first?.type === "ArrayExpression" ? first.elements : [first];
  const keys = new Set<string>();
  for (const element of elements) {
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
  const incomplete = hasExternalLayers(ctx);
  const index: DataKeyIndex = {
    declared: new Set(),
    patterns: [],
    candidates: new Map(),
    incomplete,
  };
  if (incomplete) return index;
  for (const file of (await ctx.inventory.importGraph()).files) {
    const config = NUXT_CONFIG_RE.test(file);
    if (!config && (!SCRIPT_RE.test(file) || /\.d\.[cm]?ts$/.test(file))) continue;
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    if (config) {
      if (/\bextends\b/.test(text)) {
        index.incomplete = true;
        return index;
      }
      continue;
    }
    if (!mayNameDataCall(text)) continue;
    const scope = await parseProducerScope(file, text);
    if (!scope) {
      index.incomplete = true;
      return index;
    }
    collectProducers(ctx, index, scope, file, text);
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

function collectProducers(
  ctx: RuleContext,
  index: DataKeyIndex,
  scope: ScriptScope,
  file: string,
  text: string,
) {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return;
  const calls = new Map<Node, CallNode>();
  for (const call of scriptNodesOfType(scope.ast, "CallExpression")) {
    const callee = unwrapExpression(call.callee);
    if (callee?.type === "Identifier") calls.set(callee, call);
    if (callee?.type === "MemberExpression" && PRODUCERS.has(memberName(callee) ?? "")) {
      index.incomplete = true;
      return;
    }
  }
  const members = new Map<Node | null, NodeOf<"MemberExpression">>();
  for (const member of scriptNodesOfType(scope.ast, "MemberExpression")) {
    members.set(unwrapExpression(member.object), member);
  }
  for (const reference of scope.references.values()) {
    if (!reference.isValueReference || !reference.isRead()) continue;
    const local = reference.identifier;
    if (isNuxtProducerNamespace(reference)) {
      const member = members.get(scopeNode(local));
      const name = member && memberName(member);
      if (!name || PRODUCERS.has(name)) {
        index.incomplete = true;
        return;
      }
      continue;
    }
    const definition = reference.resolved?.defs[0];
    let producer = nuxt.autoImports.get(local.name)?.name ?? local.name;
    if (reference.resolved) {
      if (
        definition?.type !== "ImportBinding" ||
        definition.node.type !== "ImportSpecifier" ||
        definition.parent.type !== "ImportDeclaration"
      )
        continue;
      const { imported } = definition.node;
      producer = "name" in imported ? imported.name : imported.value;
      if (definition.parent.source.value === "#imports")
        producer = nuxt.autoImports.get(producer)?.name ?? producer;
    }
    if (
      !PRODUCERS.has(producer) ||
      !isNuxtAppExport(reference, nuxt, producer, producerModule(producer))
    )
      continue;
    const call = calls.get(scopeNode(local));
    if (!call || local.name !== producer) {
      index.incomplete = true;
      return;
    }
    collectProducerCall(ctx, index, scope, file, text, call, producer);
    if (index.incomplete) return;
  }
}

function producerModule(name: string): string {
  return name.endsWith("Fetch") ? "composables/fetch" : "composables/asyncData";
}

function isNuxtProducerNamespace(reference: ScopeReference): boolean {
  return (
    reference.resolved?.defs.some((definition) => {
      if (
        definition.type !== "ImportBinding" ||
        definition.node.type !== "ImportNamespaceSpecifier" ||
        definition.parent.type !== "ImportDeclaration"
      )
        return false;
      const { source, importKind } = definition.parent;
      return (
        importKind !== "type" &&
        (source.value === "#imports" ||
          PRODUCER_MODULES.some((module) => isNuxtAppSource(source.value, module)))
      );
    }) ?? false
  );
}

function collectProducerCall(
  ctx: RuleContext,
  index: DataKeyIndex,
  scope: ScriptScope,
  file: string,
  text: string,
  node: CallNode,
  name: string,
) {
  if (FACTORY_CALLS.has(name) || node.arguments.some(({ type }) => type === "SpreadElement")) {
    index.incomplete = true;
    return;
  }
  if (ASYNC_DATA_CALLS.has(name)) {
    const first = unwrapExpression(node.arguments.at(0));
    const second = unwrapExpression(node.arguments.at(1));
    const handlerOnly =
      node.arguments.length <= 2 &&
      isFunctionNode(localArgumentValue(scope, first)) &&
      (!second || localArgumentValue(scope, second)?.type === "ObjectExpression");
    if (first && !handlerOnly) collectKey(index, first);
    return;
  }
  const options = unwrapExpression(node.arguments.at(1));
  if (
    (options && options.type !== "ObjectExpression") ||
    options?.properties.some((property) => property.type !== "Property" || property.computed)
  ) {
    index.incomplete = true;
    return;
  }
  const key = getObjectPropertyValue(options, "key");
  if (key) {
    collectKey(index, key);
    return;
  }
  const url = literalString(node.arguments.at(0));
  if (url === null || NOT_CANDIDATE_OPTIONS.some((name) => getObjectPropertyValue(options, name)))
    return;
  const { line } = ctx.helpers.rangeFromOffsets(file, text, node.start, node.end);
  const list = index.candidates.get(url) ?? [];
  list.push({ file, line });
  index.candidates.set(url, list);
}

function memberName(node: NodeOf<"MemberExpression">): string | null {
  const property = node.property;
  if (property.type === "Identifier" && !node.computed) return property.name;
  return literalString(property);
}

function localArgumentValue(scope: ScriptScope, node: Node | null): Node | null {
  if (node?.type !== "Identifier") return node;
  const binding = scope.references.get(node)?.resolved;
  if (binding?.defs.length !== 1 || binding.references.some((ref) => ref.isWrite() && !ref.init))
    return node;
  const definition = binding.defs[0];
  if (definition.type === "FunctionName") return scopeNode(definition.node);
  if (definition.type === "Variable" && definition.node.id.type === "Identifier")
    return unwrapExpression(definition.node.init);
  return node;
}

function mayHaveKey(evidence: KeyEvidence, key: string): boolean {
  return (
    evidence.incomplete ||
    evidence.declared.has(key) ||
    evidence.patterns.some((re) => re.test(key))
  );
}

function collectKey(index: KeyEvidence, value: Node) {
  const key = literalString(value);
  if (key !== null) {
    index.declared.add(key);
    return;
  }
  const pattern = templatePattern(value);
  if (pattern) index.patterns.push(pattern);
  else index.incomplete = true;
}

async function parseProducerScope(file: string, text: string): Promise<ScriptScope | null> {
  try {
    if (!file.endsWith(".vue")) return analyzeScript(text, scopeDialect(file));
    const sfc = await parseSfcFile(file, text);
    if (sfc.errors.length || sfc.descriptor.script?.src) return null;
    return analyzeVueScriptBlocks(sfc.descriptor, text);
  } catch {
    // An unparsable producer file makes the index incomplete, which the caller reports as unknown.
    return null;
  }
}

function literalString(node: Node | null | undefined): string | null {
  const value = unwrapExpression(node);
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
  if (value?.type === "TemplateLiteral" && !value.expressions.length)
    return value.quasis.at(0)?.value.cooked ?? null;
  return null;
}

/** A template key can produce any value its fixed parts allow, so it covers consumers that fit. */
function templatePattern(node: Node): RegExp | null {
  const value = unwrapExpression(node);
  if (value?.type !== "TemplateLiteral") return null;
  const parts = value.quasis.map((quasi) =>
    (quasi.value.cooked ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(`^${parts.join(".*")}$`);
}
