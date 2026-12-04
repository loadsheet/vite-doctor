import { createRule, type RuleContext } from "../../../core/index.js";
import { fileTextScope, perFile, type ScriptScope } from "../../../core/internal/script-scope.js";
import { diagnostics } from "../../../diagnostics.js";
import { isViteConfigFile } from "./shared.js";
import {
  clientDefineObjects,
  importBinding,
  objectProperties,
  resolveConst,
  staticConfig,
  VITE_MODULES,
} from "./static-config.js";
import {
  isNullish,
  memberName,
  propertyKeyOrIndex,
  staticString,
  unwrapExpression,
  TYPE_AND_PARENS,
  TYPE_PARENS_CHAIN,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const PROCESS_MODULES = new Set(["process", "node:process"]);

export const noLoadEnvAllInDefine = createRule({
  meta: {
    id: "vite/define/no-loadenv-all-in-define",
    title: "Do not pass every loaded env variable to define",
    description:
      "Reports Vite define entries that receive the whole result of loadEnv with an empty prefix, or the whole process.env.",
    category: "security",
    severity: "error",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/config/#using-environment-variables-in-config",
    requires: { script: true },
    prefilter: { names: ["define"] },
  },
  create(ctx) {
    if (!isViteConfigFile(ctx.file.relativePath)) return;
    return {
      Program() {
        for (const leak of wholeEnvDefineLeaks(ctx)) report(ctx, leak);
      },
    };
  },
});

/** Define entries in the current Vite config that receive every loaded env variable. */
export function wholeEnvDefineLeaks(ctx: RuleContext): Leak[] {
  return perFile(ctx, "vite:whole-env-define-leaks", () => {
    const scope = fileTextScope(ctx);
    if (!scope) return [];
    const config = staticConfig(scope);
    const defines = config && clientDefineObjects(scope, config);
    if (!defines) return [];
    const leaks = new Map<string | symbol, Leak & { kind: "object" | "string" }>();
    for (const [index, define] of defines.entries()) {
      if (index > 0 && isResolvedNullish(scope, define)) continue;
      if (wholeEnv(scope, define)) {
        leaks.set(Symbol(), { node: define, entry: "The Vite define object", kind: "object" });
      } else {
        const entries = readDefine(scope, define);
        if (!entries) {
          leaks.clear();
          continue;
        }
        for (const [key, value] of entries) {
          if (key === unknownKeys) {
            leaks.clear();
          } else if (typeof key === "symbol") {
            leaks.set(key, { node: value, entry: "A spread in Vite define", kind: "object" });
          } else {
            const kind = leakingValueKind(scope, value);
            const previous = leaks.get(key);
            if (kind) leaks.set(key, { node: value, entry: `Vite define "${key}"`, kind });
            else if (previous && !retainsDefineValue(scope, value, previous.kind))
              leaks.delete(key);
          }
        }
      }
    }
    return [...leaks.values()];
  });
}

export interface Leak {
  node: Node;
  entry: string;
}

function report(ctx: RuleContext, leak: Leak) {
  ctx.report(
    diagnostics.VITE0031({
      why: `${leak.entry} receives every variable loadEnv read with an empty prefix, or all of process.env, secrets included. Vite inlines define values into client code and, in dev, injects global define entries into the browser.`,
      fix: "Define only the public values the client needs, such as __API_URL__: JSON.stringify(env.API_URL), or load env with the default VITE_ prefix and read it through import.meta.env.",
    }),
    {
      ruleId: "vite/define/no-loadenv-all-in-define",
      severity: ctx.severity,
      category: "security",
      file: ctx.file.path,
      range: ctx.range(leak.node),
    },
  );
}

const unknownKeys = Symbol("unknown keys");

function readDefine(scope: ScriptScope, input: Node): Map<string | symbol, Node> | null {
  const define = resolveConst(scope, input);
  if (define?.type !== "ObjectExpression") return null;
  const entries = new Map<string | symbol, Node>();
  // Callers only test for the `unknownKeys` key; its value is never read.
  const addUnknown = () => {
    entries.clear();
    entries.set(unknownKeys, define);
  };
  for (const entry of define.properties) {
    if (entry.type === "SpreadElement") {
      if (wholeEnv(scope, entry.argument)) {
        addUnknown();
        entries.set(Symbol(), entry);
      } else {
        const spread = readDefine(scope, entry.argument);
        if (!spread) addUnknown();
        else
          for (const [key, value] of spread) {
            if (key === unknownKeys) addUnknown();
            else entries.set(key, value);
          }
      }
      continue;
    }
    const key = propertyKeyOrIndex(entry.key, entry.computed, TYPE_AND_PARENS);
    if (key === undefined) addUnknown();
    else entries.set(key, entry.kind === "init" ? entry.value : entry);
  }
  return entries;
}

function retainsDefineValue(scope: ScriptScope, override: Node, previous: "object" | "string") {
  const node = resolveConst(scope, override);
  if (isResolvedNullish(scope, node) || node?.type === "ArrayExpression") return true;
  if (previous !== "object" || node?.type !== "ObjectExpression") return false;
  const properties = objectProperties(scope, node);
  return properties !== null && !properties.has("toJSON");
}

function leakingValueKind(scope: ScriptScope, input: Node): "object" | "string" | undefined {
  const node = resolveConst(scope, input);
  if (wholeEnv(scope, node)) return "object";
  const callee =
    node?.type === "CallExpression" ? unwrapExpression(node.callee, TYPE_PARENS_CHAIN) : undefined;
  if (
    node?.type === "CallExpression" &&
    callee?.type === "MemberExpression" &&
    isMember(callee, "JSON", "stringify") &&
    isGlobal(scope, callee.object) &&
    !node.arguments.some((argument) => argument.type === "SpreadElement") &&
    nonFilteringReplacer(scope, node.arguments.at(1)) &&
    wholeEnv(scope, node.arguments.at(0))
  )
    return "string";
  if (
    node?.type === "ObjectExpression" &&
    node === unwrapExpression(input, TYPE_PARENS_CHAIN) &&
    node.properties.some(
      (entry) => entry.type === "SpreadElement" && wholeEnv(scope, entry.argument),
    )
  )
    return "object";
}

function nonFilteringReplacer(scope: ScriptScope, input: Node | undefined): boolean {
  if (!input) return true;
  const node = resolveConst(scope, input);
  return (
    (node?.type === "Literal" && (node.value === null || typeof node.value !== "object")) ||
    isResolvedNullish(scope, node)
  );
}

function isResolvedNullish(scope: ScriptScope, input: Node | null | undefined): boolean {
  return isNullish(resolveConst(scope, input), (identifier) => isGlobal(scope, identifier));
}

/** Whether the value is every variable loadEnv read with an empty prefix, or process.env. */
function wholeEnv(scope: ScriptScope, input: Node | null | undefined): boolean {
  const node = resolveConst(scope, input, true);
  if (!node) return false;
  if (node.type === "CallExpression") return isLoadEnv(scope, node.callee) && loadsAll(node);
  if (node.type === "MemberExpression" && isMember(node, undefined, "env"))
    return isProcess(scope, unwrapExpression(node.object, TYPE_PARENS_CHAIN));
  return false;
}

function loadsAll(call: NodeOf<"CallExpression">): boolean {
  const prefixes = unwrapExpression(call.arguments.at(2), TYPE_PARENS_CHAIN);
  if (!prefixes) return false;
  if (staticString(prefixes, TYPE_AND_PARENS) === "") return true;
  return (
    prefixes.type === "ArrayExpression" &&
    prefixes.elements.some((element) => staticString(element, TYPE_AND_PARENS) === "")
  );
}

function isLoadEnv(scope: ScriptScope, input: Node): boolean {
  const callee = unwrapExpression(input, TYPE_PARENS_CHAIN);
  if (callee.type === "Identifier") {
    const binding = importBinding(scope, callee);
    return (
      binding?.type === "ImportSpecifier" &&
      !binding.typeOnly &&
      VITE_MODULES.has(binding.source) &&
      binding.imported === "loadEnv"
    );
  }
  if (callee.type !== "MemberExpression" || !isMember(callee, undefined, "loadEnv")) return false;
  const object = unwrapExpression(callee.object, TYPE_PARENS_CHAIN);
  const binding = object.type === "Identifier" ? importBinding(scope, object) : undefined;
  return (
    binding?.type === "ImportNamespaceSpecifier" &&
    !binding.typeOnly &&
    VITE_MODULES.has(binding.source)
  );
}

function isProcess(scope: ScriptScope, node: Node): boolean {
  if (node.type !== "Identifier") return false;
  if (node.name === "process" && isGlobal(scope, node)) return true;
  const binding = importBinding(scope, node);
  return (
    binding !== undefined &&
    PROCESS_MODULES.has(binding.source) &&
    !binding.typeOnly &&
    (binding.type === "ImportDefaultSpecifier" ||
      binding.type === "ImportNamespaceSpecifier" ||
      binding.imported === "default")
  );
}

function isGlobal(scope: ScriptScope, node: Node): boolean {
  const reference = scope.references.get(node);
  return !!reference && !reference.resolved;
}

/** Whether `node` is `object.property`, or `<anything>.property` when `object` is undefined. */
function isMember(
  node: NodeOf<"MemberExpression">,
  object: string | undefined,
  property: string,
): boolean {
  if (memberName(node, TYPE_AND_PARENS) !== property) return false;
  if (object === undefined) return true;
  const owner = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
  return owner.type === "Identifier" && owner.name === object;
}
