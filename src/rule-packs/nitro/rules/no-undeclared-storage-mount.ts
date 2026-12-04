import { relative } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { diagnostics } from "../diagnostics.js";
import { isDevRoute, isNitroRuntimeFile } from "./nitro-config.js";
import { constInitializer, isStorageCall } from "./nitro-handlers.js";
import { staticStringOrBoolean } from "./nitro-static-config.js";
import { createRule } from "./shared.js";
import {
  nitroStorageInventory,
  normalizeBase,
  storageCoverage,
  type NitroStorageInventory,
} from "./storage-mounts.js";
import {
  scopeProgram,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  type Node,
  walk,
  memberName,
} from "../../../core/ast.js";

const RULE_ID = "nitro/storage/no-undeclared-mount";
const ITEM_METHODS = new Set([
  "has",
  "hasItem",
  "get",
  "getItem",
  "getItemRaw",
  "set",
  "setItem",
  "setItemRaw",
  "del",
  "remove",
  "removeItem",
  "getMeta",
  "setMeta",
  "removeMeta",
]);
const PREFIX_METHODS = new Set(["getKeys", "keys", "clear"]);
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:spec|test)\.[cm]?[jt]sx?$/;

export const noUndeclaredStorageMount = createRule({
  meta: {
    id: RULE_ID,
    title: "Mount storage before using a base in production",
    category: "storage",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/docs/storage",
    execution: "workspace",
    cacheScope: "none",
    requires: { nitro: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "medium",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const inventory = nitroStorageInventory(ctx);
        if (!inventory.complete) return;
        for (const file of await ctx.inventory.sourcePaths()) {
          if (
            !SCRIPT.test(file) ||
            /\.d\.[cm]?ts$/.test(file) ||
            !isNitroRuntimeFile(ctx, file) ||
            isDevRoute(ctx, file)
          )
            continue;
          if (TEST_FILE.test(relative(ctx.project.root, file))) continue;
          const text = ctx.fs.readText(file);
          if (!text || !/\buse(?:Storage|KV)\b/.test(text)) continue;
          reportFile(ctx, file, text, inventory);
        }
      },
    };
  },
});

function reportFile(
  ctx: RuleContext,
  file: string,
  text: string,
  inventory: NitroStorageInventory,
) {
  const scope = analyzeScript(text, scopeDialect(file));
  if (!scope) return;
  const uncovered = new Map<Node, string>();
  walk(scopeProgram(scope), (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
    const method = memberName(callee);
    if (
      callee.type === "MemberExpression" &&
      method &&
      (ITEM_METHODS.has(method) || PREFIX_METHODS.has(method))
    ) {
      const receiver = unwrapExpression(callee.object, TYPE_PARENS_CHAIN);
      const storage =
        unwrapExpression(constInitializer(scope, receiver), TYPE_PARENS_CHAIN) ?? receiver;
      const base = storageBase(scope, storage)?.base;
      const key = staticStringOrBoolean(node.arguments[0]);
      if (base && typeof key === "string" && normalizeBase(key)) {
        const coverage = ITEM_METHODS.has(method)
          ? storageCoverage(inventory, base, key)
          : storageCoverage(inventory, `${base}:${key}`);
        if (coverage === "unmounted") uncovered.set(storage, key);
      }
    }
  });
  walk(scopeProgram(scope), (node) => {
    const call = storageBase(scope, node);
    if (!call || !normalizeBase(call.base)) return;
    const { base, callee } = call;
    const key = uncovered.get(node);
    if (key === undefined && storageCoverage(inventory, base) !== "unmounted") return;
    const range = ctx.helpers.rangeFromOffsets(file, text, node.start, node.end);
    const mount = normalizeBase(base).split(":")[0];
    const access = key === undefined ? "this base" : `the key '${key}' under this base`;
    ctx.report(
      diagnostics.NITRO0034({
        why: `${callee}('${base}') uses ${access}, which no production mount covers. In a production build unstorage sends those keys to its root mount, an in-memory driver, so the values vanish on restart and are not shared between server instances. A devStorage mount only applies to dev and prerender.`,
        fix: `Declare a production mount for '${mount}' under nitro.storage (Nitro 2 and Nuxt) or kv (Nitro 3), or use a base you already mount. If a plugin mounts it at runtime with useStorage().mount(), keep that and suppress this diagnostic.`,
      }),
      {
        ruleId: RULE_ID,
        severity: ctx.severity,
        category: "storage",
        file,
        range,
        confidence: "heuristic-medium",
        evidence: [
          {
            kind: "ast" as const,
            file,
            range,
            summary: `${callee}('${base}') with no production mount`,
          },
        ],
      },
    );
  });
}

/** The base of a `useStorage(base)` call, and the name it calls the helper by. */
function storageBase(scope: ScriptScope, node: Node) {
  if (node.type !== "CallExpression") return undefined;
  // `isStorageCall` only accepts an identifier callee, so this check narrows without changing it.
  const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
  if (callee.type !== "Identifier" || !isStorageCall(scope, node)) return undefined;
  const base = staticStringOrBoolean(node.arguments[0]);
  return typeof base === "string" ? { base, callee: callee.name } : undefined;
}
