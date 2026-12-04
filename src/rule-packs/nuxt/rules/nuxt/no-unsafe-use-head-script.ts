import type { RuleContext } from "../../../../core/index.js";
import {
  resolveLexicalBinding,
  staticMemberName,
} from "../../../../core/internal/request-values.js";
import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../core/rule-authoring.js";
import { importedName } from "./module-scope-state.js";
import { createRule, report } from "./shared.js";
import {
  parentOf,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import {
  type Value,
  type ValuePredicate,
  type ResolveValue,
  type ValueReader,
  MISSING_VALUE,
  isConstant,
} from "./no-unsafe-use-head-script/values.js";
import {
  type WriteOperation,
  arrayMembers,
  writeRelation,
} from "./no-unsafe-use-head-script/writes.js";
import {
  type HeadScriptState,
  ownProperties,
  arrayLayouts,
  collectMutations,
  resolve,
} from "./no-unsafe-use-head-script/state.js";

const SCRIPT_SOURCE_FIELDS = new Set(["src", "innerHTML", "textContent", "children"]);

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
    const writes = new WeakMap<object, WriteOperation[]>();
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "useHead")) return;
        if (!hasDynamicHeadScript(ctx, node, writes)) return;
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

function hasDynamicScript(reader: ValueReader, head: Value): boolean {
  if (head.type !== "ObjectExpression") return false;
  return reader.resolve(reader.properties(head).get("script"), (list) =>
    hasDynamicScriptValue(reader, list),
  );
}

const NUXT_READY_SOURCES = /^(?:nuxt\/app|#app(?:\/composables(?:\/ready(?:\.js)?)?)?)$/;

const PLUGIN_MODE_PATH = /(?:^|\/)plugins\/(?:[^/]+\/)*[^/]+\.(server|client)\.[cm]?[jt]sx?$/;

function hasDynamicHeadScript(
  ctx: RuleContext,
  call: NodeOf<"CallExpression">,
  cache: WeakMap<object, WriteOperation[]>,
): boolean {
  const state: HeadScriptState = {
    ctx,
    call,
    at: call,
    phase: { kind: "registration" },
    captures: new Map(),
    mutations: new Map(),
    reactiveContainers: new Map(),
    readingArrays: new Set(),
    projecting: new Set(),
    seen: new Set(),
  };
  collectMutations(state, cache);
  const reader: ValueReader = {
    resolve: (input, matches) => resolve(state, input, matches),
    properties: (node, scriptEntry) => ownProperties(state, node, state.at, true, scriptEntry),
    elements: (node) => [
      ...new Set(arrayLayouts(state, node, state.at, true).flatMap(arrayMembers)),
    ],
  };
  const inspect = () =>
    resolve(state, state.call.arguments.at(0), (head) => hasDynamicScript(reader, head));
  const plugin = state.ctx.project.nuxt?.manifest?.resolvedPlugins?.find(
    ({ file }) => file === state.ctx.file.path,
  );
  const mode = plugin?.mode ?? PLUGIN_MODE_PATH.exec(state.ctx.file.relativePath)?.[1];
  const clientOnly = isNuxtReadyCallback(state.ctx, state.call);
  if (mode === "server" && clientOnly) return false;
  if (mode !== "server") {
    if (isPluginSetup(state.ctx, state.call)) {
      for (const before of startupErrorBoundaries(state.ctx, state.call)) {
        state.reactiveContainers.clear();
        state.phase = { kind: "client-startup", before };
        if (inspect()) return true;
      }
      state.reactiveContainers.clear();
      state.phase = { kind: "client-startup" };
      if (inspect()) return true;
    } else {
      if (inspect()) return true;
      state.phase = { kind: "client-update" };
      if (inspect()) return true;
    }
  }
  if (mode === "client" || clientOnly) return false;
  state.phase = { kind: "server" };
  return inspect();
}

function startupErrorBoundaries(ctx: RuleContext, call: NodeOf<"CallExpression">): Node[] {
  const setup = nearestFunctionOrProgram(call);
  const boundaries: Node[] = [];
  if (!setup) return boundaries;
  walkScriptLocal(setup.body, (node) => {
    if (node.start < call.end || nearestFunctionOrProgram(node) !== setup) return;
    const showError = node.type === "CallExpression" && ctx.helpers.isCall(node, "showError");
    const awaited =
      node.type === "AwaitExpression" && unwrapExpression(node.argument, TYPE_AND_PARENS);
    const canReject =
      awaited && (awaited.type === "CallExpression" || awaited.type === "ImportExpression");
    if (!showError && node.type !== "ThrowStatement" && !canReject) return;
    if (!showError && caughtInside(node, setup)) return;
    if (!writeRelation(node, call, call, true)) return;
    boundaries.push(node);
  });
  return boundaries;
}

function caughtInside(node: Node, setup: Node): boolean {
  for (
    let child = node, parent = parentOf(child);
    parent && parent !== setup;
    child = parent, parent = parentOf(parent)
  ) {
    if (parent.type === "TryStatement" && parent.block === child && parent.handler) return true;
  }
  return false;
}

function isPluginSetup(ctx: RuleContext, call: NodeOf<"CallExpression">): boolean {
  const setup = nearestFunctionOrProgram(call);
  if (setup?.type !== "ArrowFunctionExpression" && setup?.type !== "FunctionExpression")
    return false;
  const parent = parentOf(setup);
  const options = parentOf(parent);
  const input =
    parent?.type === "Property" &&
    parent.value === setup &&
    !parent.computed &&
    propertyName(parent) === "setup" &&
    options?.type === "ObjectExpression"
      ? options
      : setup;
  const registration = parentOf(input);
  return (
    registration?.type === "CallExpression" &&
    registration.arguments[0] === input &&
    ctx.helpers.isCall(registration, "defineNuxtPlugin")
  );
}

function isNuxtReadyCallback(ctx: RuleContext, call: NodeOf<"CallExpression">): boolean {
  for (let node = parentOf(call); node; node = parentOf(node)) {
    const parent = parentOf(node);
    if (
      (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") &&
      parent?.type === "CallExpression" &&
      parent.arguments[0] === node &&
      importedName(ctx, unwrapExpression(parent.callee, TYPE_AND_PARENS), (source) =>
        NUXT_READY_SOURCES.test(source),
      ) === "onNuxtReady"
    )
      return true;
  }
  return false;
}

function hasDynamicScriptValue(reader: ValueReader, node: Value): boolean {
  const { resolve } = reader;
  if (node.type === "ArrayExpression")
    return reader
      .elements(node)
      .some((value) =>
        value.type === "SpreadElement"
          ? resolve(value.argument, (list) => hasDynamicScriptValue(reader, list))
          : resolve(value, (entry) => hasDynamicScriptEntry(reader, entry)),
      );
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    staticMemberName(node.callee) === "map"
  )
    return resolve(node.arguments.at(0), (entry) => hasDynamicScriptEntry(reader, entry));
  return node.type === "ObjectExpression" && hasDynamicScriptEntry(reader, node);
}

function hasDynamicScriptEntry(reader: ValueReader, node: Value): boolean {
  const { resolve } = reader;
  if (node.type !== "ObjectExpression") {
    const value = node.type === "ChainExpression" ? node.expression : node;
    return (
      (["Identifier", "MemberExpression", "TemplateLiteral"].includes(value.type) ||
        (value.type === "BinaryExpression" && value.operator === "+")) &&
      isRuntimeSource(resolve, value)
    );
  }
  const properties = new Map<string, Value[]>();
  for (const [key, value] of reader.properties(node, true)) {
    if (key === "innerHTML" || key === "textContent" || key === "children") {
      properties.set(key, [value]);
    } else {
      const name = key.toLowerCase();
      if (name === "src" || name === "type") {
        const values = properties.get(name);
        if (values) values.push(value);
        else properties.set(name, [value]);
      }
    }
  }
  const resolveAttribute = (name: string, matches: ValuePredicate): boolean => {
    for (const value of (properties.get(name) ?? []).toReversed()) {
      let missingReads = 0;
      if (
        resolve(value, (node) => {
          if (node === MISSING_VALUE) {
            missingReads++;
            return false;
          }
          return matches(node);
        })
      )
        return true;
      if (missingReads === 0) return false;
    }
    return matches(MISSING_VALUE);
  };
  if (isDataScriptType((matches) => resolveAttribute("type", matches))) return false;
  for (const name of SCRIPT_SOURCE_FIELDS) {
    if (resolveAttribute(name, (value) => isRuntimeSource(resolve, value))) return true;
  }
  return false;
}

function isDataScriptType(someType: (matches: ValuePredicate) => boolean): boolean {
  let dataTypes = 0;
  const hasOtherType = someType((node) => {
    const value =
      node.type === "Literal"
        ? node.value
        : node.type === "TemplateLiteral" && node.expressions.length === 0
          ? node.quasis[0].value.cooked
          : null;
    if (typeof value !== "string" || !NON_EXECUTABLE_SCRIPT_TYPES.has(value.toLowerCase()))
      return true;
    dataTypes++;
    return false;
  });
  return dataTypes > 0 && !hasOtherType;
}

function isRuntimeSource(resolve: ResolveValue, node: Value): boolean {
  const inspect = (value: Value) => resolve(value, (part) => isRuntimeSource(resolve, part));
  switch (node.type) {
    case "MissingValue":
    case "FalsyValue":
    case "Literal":
      return false;
    case "Identifier": {
      const binding = resolveLexicalBinding(node);
      if (!binding || parentOf(binding)?.type === "ImportDeclaration") return false;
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
