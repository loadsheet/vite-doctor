import type { Program } from "oxc-parser";
import {
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import type { RuleContext } from "../../../../../core/index.js";
import { resolveName } from "./bindings.js";
import {
  isReference,
  isTypeofOperand,
  missingLocale,
  missingTimeZone,
  parentOrImported,
  SSR_WRAPPERS,
} from "./syntax.js";
import { callValues, expression, type PropertyPath, returnedValues } from "./trace.js";

/**
 * A value that differs between the server render and the first client render: a browser global
 * the server cannot read, or the clock, randomness, locale or time zone of the process that
 * renders. `via` names the helper calls that lead to it.
 */
export interface SsrValue {
  label: string;
  node: Node;
  via: string[];
  /** A consumed parameter not yet bound to its call-site value. */
  param?: { fn: FunctionNode; index: number; path: PropertyPath };
  /**
   * The browser read cannot throw on the server: it is guarded by `typeof window`, an
   * `import.meta.client` check or a `try` block, or reads through `globalThis`. Only such reads
   * render differently instead of failing the server render.
   */
  guarded?: boolean;
}

export type SsrValueKind = "browser" | "render";

// Globals whose value exists only in a browser, or differs per browser, such as its viewport.
export const BROWSER_READS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "location",
  "matchMedia",
  "innerWidth",
  "innerHeight",
  "screen",
  "devicePixelRatio",
]);

const LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);

const DATE_LOCALE_METHODS = new Set(["toLocaleDateString", "toLocaleTimeString"]);

const LOCALE_FORMATS = new Set(["NumberFormat", "RelativeTimeFormat", "PluralRules", "ListFormat"]);

export interface ScriptModule {
  file: string;
  program: Program;
}

/** What an SSR value tracer caches across the expressions it traces. */
export interface TracerState {
  ctx: RuleContext;
  kind: SsrValueKind;
  summaries: Map<FunctionNode, Map<string, SsrValue[]>>;
  modules: Map<string, ScriptModule | null>;
  /** The file the Rule analyzes, set once the first traced node shows its program. */
  current?: ScriptModule;
}

/**
 * Finds SSR-varying values that an expression evaluates synchronously: directly, through local
 * variables, and through functions declared in the same file or imported from a relative path.
 * Function bodies count only for the calls that run them, and default parameters only when the
 * call leaves that argument out.
 */
export function createSsrValueTracer(ctx: RuleContext, kind: SsrValueKind) {
  const state: TracerState = {
    ctx,
    kind,
    summaries: new Map(),
    modules: new Map(),
  };

  return {
    /** SSR-varying values an expression in the current file reads when it is evaluated. */
    expression(node: Node): SsrValue[] {
      return expression(state, node, moduleOf(state, node));
    },
    /** SSR-varying values a function in the current file returns, such as a computed() getter. */
    returned(fn: FunctionNode): SsrValue[] {
      return returnedValues(state, fn, moduleOf(state, fn), new Set(), 0);
    },
    /** The label of `node` itself when it is an SSR-varying value of this tracer's kind. */
    direct(node: Node): string | undefined {
      return direct(state, node, moduleOf(state, node));
    },
    /** Values a call reaches through the function it calls. */
    call(node: NodeOf<"CallExpression" | "NewExpression">): SsrValue[] {
      return callValues(state, node, moduleOf(state, node), new Set(), 0)
        .filter((value) => !value.param)
        .map((value) => ({ ...value, node }));
    },
  };
}

export function direct(state: TracerState, node: Node, module: ScriptModule): string | undefined {
  if (state.kind === "browser") return browserRead(node, module);
  return renderVariance(node, module);
}

export function browserRead(node: Node, module: ScriptModule): string | undefined {
  if (node.type === "Identifier") {
    if (!BROWSER_READS.has(node.name) || !isReference(node)) return undefined;
    if (isTypeofOperand(node) || resolveName(node, node.name, module)) return undefined;
    return node.name;
  }
  if (node.type === "MemberExpression" && !node.computed) {
    const object = unwrapExpression(node.object, SSR_WRAPPERS);
    if (
      object.type === "Identifier" &&
      object.name === "globalThis" &&
      BROWSER_READS.has(node.property.name) &&
      !isTypeofOperand(node)
    )
      return `globalThis.${node.property.name}`;
  }
  return undefined;
}

function renderVariance(node: Node, module: ScriptModule): string | undefined {
  if (node.type === "NewExpression") {
    const callee = unwrapExpression(node.callee, SSR_WRAPPERS);
    if (isGlobal(callee, "Date", module) && !node.arguments.length) return "new Date()";
  }
  if (node.type !== "CallExpression" && node.type !== "NewExpression") return undefined;
  const callee = unwrapExpression(node.callee, SSR_WRAPPERS);
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  const object = unwrapExpression(callee.object, SSR_WRAPPERS);
  const method = callee.property.name;
  if (node.type === "CallExpression" && method === "now" && isGlobal(object, "Date", module))
    return "Date.now()";
  if (node.type === "CallExpression" && method === "random" && isGlobal(object, "Math", module))
    return "Math.random()";
  if (node.type === "CallExpression" && method === "now" && isGlobal(object, "performance", module))
    return "performance.now()";
  if (isGlobal(object, "Intl", module)) {
    const locale = node.arguments.at(0);
    const options = node.arguments.at(1);
    if (method === "DateTimeFormat") {
      if (missingLocale(locale)) return "Intl.DateTimeFormat without a locale";
      if (missingTimeZone(options)) return "Intl.DateTimeFormat without a timeZone";
    }
    if (LOCALE_FORMATS.has(method) && missingLocale(locale))
      return `Intl.${method} without a locale`;
    return undefined;
  }
  if (node.type !== "CallExpression" || !LOCALE_METHODS.has(method)) return undefined;
  if (
    method === "toLocaleString" &&
    (object.type === "ObjectExpression" ||
      (object.type === "Literal" && ["string", "boolean"].includes(typeof object.value)))
  )
    return undefined;
  const locale = node.arguments.at(0);
  const options = node.arguments.at(1);
  if (missingLocale(locale)) return `${method}() without a locale`;
  const isDate =
    DATE_LOCALE_METHODS.has(method) ||
    (object.type === "NewExpression" &&
      isGlobal(unwrapExpression(object.callee, SSR_WRAPPERS), "Date", module));
  if (isDate && missingTimeZone(options)) return `${method}() without a timeZone`;
  return undefined;
}

export function isGlobal(node: Node, name: string, module: ScriptModule): boolean {
  return node.type === "Identifier" && node.name === name && !resolveName(node, name, module);
}

function moduleOf(state: TracerState, node: Node): ScriptModule {
  state.current ??= { file: state.ctx.file.path, program: rootProgram(node) };
  return state.current;
}

/** The program a node of the analyzed file belongs to: the root of its parent links. */
function rootProgram(node: Node): Program {
  let root = node;
  for (let parent = parentOrImported(root); parent; parent = parentOrImported(parent))
    root = parent;
  // The runner links parents from the file's Program, so a node it hands out always reaches it.
  if (root.type !== "Program") throw new Error(`Expected a Program above ${node.type}`);
  return root;
}
