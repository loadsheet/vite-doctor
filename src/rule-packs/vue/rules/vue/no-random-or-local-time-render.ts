import { isPostMountBranch } from "./first-render.js";
import { createRule, report } from "./shared.js";
import { vueSsrEvidence } from "./ssr-evidence.js";
import { createSsrValueTracer, type SsrValue } from "./ssr-values/index.js";
import { unwrap } from "./ssr-values/syntax.js";
import { propertyName } from "./vue-api.js";
import {
  isFunctionNode,
  parentOf,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

const RULE_ID = "vue/ssr/no-random-or-local-time-render";
type Call = NodeOf<"CallExpression">;

/**
 * Render output that depends on the process that renders it: randomness, the current time, or the
 * default locale and time zone. In an SFC every script value is checked; in a `.ts` or `.tsx`
 * file only values inside render functions, `h()` arguments, and JSX.
 */
export const noRandomOrLocalTimeRender = createRule({
  meta: {
    id: RULE_ID,
    title: "Avoid random, current-time, or locale-dependent SSR render values",
    category: "ssr",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/scaling-up/ssr.html#hydration-mismatch",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (ctx.helpers.isNuxtServerFile(ctx.file.relativePath)) return;
    if (/\.client\.[cm]?[jt]sx?$|\.client\.vue$/.test(ctx.file.relativePath)) return;
    if (!ctx.file.isVueSfc && !/\.[cm]?[jt]sx?$/.test(ctx.file.relativePath)) return;
    if (!vueSsrEvidence(ctx)) return;
    const tracer = createSsrValueTracer(ctx, "render");
    const visit = (node: NodeOf<"CallExpression" | "NewExpression">) => {
      if (isPostMountBranch(ctx, node)) return;
      const rendered = isRenderContext(node);
      if (!ctx.file.isVueSfc && !rendered) return;
      const label = tracer.direct(node);
      // Helpers count where their result reaches the template: render code, or SFC setup state.
      const value: SsrValue | undefined = label
        ? { label, node, via: [] }
        : node.type === "CallExpression" && (rendered || isSfcSetupValue(node))
          ? tracer.call(node)[0]
          : undefined;
      if (!value) return;
      if (ctx.helpers.isTypeOnlyContext(node)) return;
      if (ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text)) return;
      const read = value.via.length
        ? `${value.via.join(" → ")} reads ${value.label}`
        : `${value.label} runs`;
      report(
        ctx,
        node,
        RULE_ID,
        "warn",
        "ssr",
        `${read} during render. The server and the browser produce different output, from a different clock, random number, locale or time zone, so the first client render does not match the server HTML and Vue logs a hydration mismatch.`,
        "Render a value the server and client agree on, such as an ISO or UTC date with an explicit locale and timeZone, and switch to the local or relative value in onMounted(). Use useId() for ids, or isolate the node with data-allow-mismatch.",
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});

/** A value `<script setup>` computes at its top level or in a computed() getter. */
function isSfcSetupValue(node: Call): boolean {
  const fn = enclosingFunction(node);
  if (!fn) return true;
  const call = parentOf(fn);
  return (
    call?.type === "CallExpression" &&
    call.arguments[0] === fn &&
    calleeIdentifier(call) === "computed" &&
    !enclosingFunction(call)
  );
}

/** Whether `node` is evaluated while a render function builds vnodes. */
function isRenderContext(node: Node): boolean {
  let child = node;
  for (let parent = parentOf(node); parent; child = parent, parent = parentOf(parent)) {
    if (parent.type === "JSXElement" || parent.type === "JSXFragment") return true;
    if (parent.type === "CallExpression" && parent.callee !== child && isH(parent)) return true;
    if (isFunctionNode(parent) && isRenderFunction(parent)) return true;
  }
  return false;
}

/** The name of a call's callee when it is a plain identifier, through TypeScript wrappers. */
function calleeIdentifier(call: Call): string | undefined {
  const callee = unwrap(call.callee);
  return callee.type === "Identifier" ? callee.name : undefined;
}

function isH(call: Call): boolean {
  const name = calleeIdentifier(call);
  return name === "h" || name === "createVNode";
}

/** A `render` option, or the function a component's `setup` returns. */
function isRenderFunction(fn: FunctionNode): boolean {
  const parent = parentOf(fn);
  if (parent?.type === "Property" && parent.value === fn && propertyName(parent.key) === "render")
    return true;
  const returned =
    parent?.type === "ReturnStatement"
      ? enclosingFunction(parent)
      : isFunctionNode(parent) && parent.body === fn
        ? parent
        : undefined;
  return Boolean(returned && isSetupFunction(returned));
}

// Same walk as shared.ts's `nearestFunctionAncestor`, which that frozen file does not export.
function enclosingFunction(node: Node): FunctionNode | undefined {
  let current = parentOf(node);
  while (current && !isFunctionNode(current)) current = parentOf(current);
  return current;
}

function isSetupFunction(fn: FunctionNode): boolean {
  const property = parentOf(fn);
  if (property?.type === "Property" && property.value === fn)
    return propertyName(property.key) === "setup";
  // defineComponent((props) => () => h(...))
  return (
    property?.type === "CallExpression" &&
    property.arguments[0] === fn &&
    calleeIdentifier(property) === "defineComponent"
  );
}
