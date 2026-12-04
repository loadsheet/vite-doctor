import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../core/index.js";
import { createRule, report } from "./shared.js";
import { renderTemplateReads } from "./template-reads.js";
import { indexedScript, valueParent, vueApiCall } from "./vue-api.js";
import { vueSsrEvidence } from "./ssr-evidence.js";
import { createSsrValueTracer, type SsrValue } from "./ssr-values/index.js";
import { SSR_WRAPPERS } from "./ssr-values/syntax.js";
import {
  declaredVariables,
  isFunctionNode,
  isNode,
  parentOf,
  propertyName,
  scopeNode,
  unwrapExpression,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";

const RULE_ID = "vue/ssr/no-setup-state-from-browser-read";
const STATE_APIS = new Set(["ref", "shallowRef", "reactive", "shallowReactive", "computed"]);

/**
 * Reactive state whose initial value comes from a browser read during setup. The server renders
 * the fallback and the first client render the browser value, so hydration mismatches. A
 * `typeof window` or `import.meta.client` guard does not help: it is what makes the two differ.
 */
export const noSetupStateFromBrowserRead = createRule({
  meta: {
    id: RULE_ID,
    title: "Do not initialize SSR-rendered state from a browser read in setup",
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
    const evidence = vueSsrEvidence(ctx);
    if (!evidence) return;
    const script = indexedScript(ctx);
    if (!script) return;
    const tracer = createSsrValueTracer(ctx, "browser");
    let templateReads: Set<string> | undefined;
    return {
      CallExpression(node) {
        const indexed = script.nodeAt("CallExpression", node.start);
        const api = indexed && vueApiCall(script, indexed.callee, STATE_APIS);
        if (!api) return;
        if (ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text)) return;
        if (!isSetupScope(ctx, node)) return;
        const initial = unwrapExpression(node.arguments.at(0), SSR_WRAPPERS);
        if (!initial) return;
        const getter = api === "computed" && isFunctionNode(initial) ? initial : undefined;
        if (api === "computed" && !getter) return;
        if (getter) {
          const [parent] = valueParent(script, indexed);
          if (parent?.type === "ExpressionStatement") return;
          if (parent?.type === "VariableDeclarator") {
            const variable = declaredVariables(script, parent).find((item) =>
              item.identifiers.some((identifier) => scopeNode(identifier) === parent.id),
            );
            const readInScript = variable?.references.some(
              (ref) =>
                ref.isRead() &&
                !ctx.helpers.isClientOnlyExecutionContext(
                  originalNode(node, ref.identifier.range[0]),
                  ctx.file.text,
                ),
            );
            if (!readInScript) {
              templateReads ??= renderTemplateReads(ctx);
              if (
                !isInScriptSetup(ctx, node) ||
                parent.id.type !== "Identifier" ||
                !templateReads.has(parent.id.name)
              )
                return;
            }
          }
        }
        // An unguarded read throws during the server render instead of rendering differently.
        const value = (getter ? tracer.returned(getter) : tracer.expression(initial)).find(
          (item) => item.guarded,
        );
        if (!value) return;
        report(
          ctx,
          node,
          RULE_ID,
          "warn",
          "ssr",
          `${describe(value)} while setup creates this ${api}() state. The server cannot read it, so it renders the fallback while the first client render uses the browser value, and Vue logs a hydration mismatch. Doctor treats this code as server-rendered because ${evidence}.`,
          "Initialize the state to a value the server can compute too, such as the prop default, and apply the browser value in onMounted(). In a Nuxt app, keep state the server must render in useState() or useCookie(), or render the subtree in <ClientOnly>.",
        );
      },
    };
  },
});

function describe(value: SsrValue): string {
  return value.via.length
    ? `${value.via.join(" → ")} reads ${value.label}`
    : `${value.label} is read`;
}

/**
 * Whether a call runs once per component instance while it sets up: in `<script setup>`, in the
 * `setup` of component options, or in a composable that setup calls.
 */
function isSetupScope(ctx: RuleContext, node: Node): boolean {
  let fn = parentOf(node);
  while (fn && !isFunctionNode(fn) && fn.type !== "Program") fn = parentOf(fn);
  if (!fn) return false;
  if (!isFunctionNode(fn)) return isInScriptSetup(ctx, node);
  if (isComposable(fn)) return true;
  return isSetupOption(fn);
}

function isInScriptSetup(ctx: RuleContext, node: Node): boolean {
  // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
  const block = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
  if (!ctx.file.isVueSfc || !block) return false;
  return node.start >= block.loc.start.offset && node.end <= block.loc.end.offset;
}

function isComposable(fn: FunctionNode): boolean {
  const parent = parentOf(fn);
  const name =
    fn.id?.name ??
    (parent?.type === "VariableDeclarator" && parent.init === fn && parent.id.type === "Identifier"
      ? parent.id.name
      : undefined);
  return name !== undefined && /^use[A-Z0-9]/.test(name);
}

function isSetupOption(fn: FunctionNode): boolean {
  const property = parentOf(fn);
  if (property?.type !== "Property" || property.value !== fn) return false;
  if (propertyName(property) !== "setup") return false;
  const options = parentOf(property);
  if (options?.type !== "ObjectExpression") return false;
  const owner = parentOf(options);
  if (owner?.type === "ExportDefaultDeclaration") return true;
  const callee =
    owner?.type === "CallExpression" ? unwrapExpression(owner.callee, SSR_WRAPPERS) : undefined;
  return callee?.type === "Identifier" && /^define(Component|NuxtComponent)$/.test(callee.name);
}

/** The identifier starting at `start` in the visitor AST that holds `node`. */
function originalNode(node: Node, start: number): Node | undefined {
  let root = node;
  for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
  function visit(current: unknown): Node | undefined {
    if (!isNode(current)) return undefined;
    if (current.type === "Identifier" && current.start === start) return current;
    for (const [key, value] of Object.entries(current)) {
      if (key === "parent") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        const found = visit(child);
        if (found) return found;
      }
    }
    return undefined;
  }
  return visit(root);
}
