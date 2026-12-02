import type { SFCDescriptor } from "@vue/compiler-sfc";
import {
  createRule,
  defineRulePack,
  type DoctorHelpers,
  type DoctorRule,
  type RuleContext,
} from "../../../core/index.js";
import { subset, validRange } from "semver";
import { projectWorkspacePackages } from "../../../core/internal/applicability.js";
import { unwrapExpression } from "../../../core/internal/request-values.js";
import { fileScriptScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { owningWorkspacePackage } from "../../../core/internal/workspace-packages.js";
import { diagnostics } from "../diagnostics.js";
import { requireInitOnMountedStorage } from "./vueuse-storage.js";
import { nearestFunctionOrProgram } from "../../../core/rule-authoring.js";
import { templateBindingUseEvents } from "../../vue/rules/vue/template-reads.js";
import {
  constBinding,
  indexedScript,
  unwrapTs,
  valueParent,
  vueApiCall,
  type IndexedScript,
} from "../../vue/rules/vue/vue-api.js";
import { isNonReference } from "./nuxt/nuxt-config-ast.js";
import { isVueUseRuntimeFile } from "./vueuse-runtime.js";

export { requireInitOnMountedStorage };

type AnyNode = any;

const VUEUSE_BROWSER_COMPOSABLES = new Set([
  "useEventListener",
  "useIntersectionObserver",
  "useResizeObserver",
  "useMutationObserver",
  "useTimeoutFn",
  "useIntervalFn",
  "useRafFn",
  "useStorage",
  "useSessionStorage",
  "useScroll",
  "useElementBounding",
  "useWindowSize",
]);

const VUEUSE_TIMER_REPLACEMENTS = {
  setTimeout: "useTimeoutFn",
  "window.setTimeout": "useTimeoutFn",
  setInterval: "useIntervalFn",
  "window.setInterval": "useIntervalFn",
  requestAnimationFrame: "useRafFn",
  "window.requestAnimationFrame": "useRafFn",
} satisfies Record<string, string>;

const VUEUSE_OBSERVER_REPLACEMENTS: Record<string, string> = {
  IntersectionObserver: "useIntersectionObserver",
  ResizeObserver: "useResizeObserver",
  MutationObserver: "useMutationObserver",
};

export const preferUseWindowSize = createRule({
  meta: {
    id: "vueuse/prefer-usewindow-size",
    title: "Use useWindowSize for reactive viewport size",
    category: "hydration",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useWindowSize/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    const visit = (node: AnyNode) => {
      const name = ctx.helpers.getNodeName(node);
      if (name !== "window.innerWidth" && name !== "window.innerHeight") return;
      if (ctx.helpers.isTypeOnlyContext(node)) return;
      if (ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, ctx.project.nuxt)) return;
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0072({
          why: "Raw window size reads are not reactive and are browser-only.",
          fix: "Use VueUse useWindowSize() when @vueuse/core is installed.",
        }),
        {
          ruleId: "vueuse/prefer-usewindow-size",
          severity: "info",
          category: "hydration",
        },
      );
    };
    return { MemberExpression: visit, Literal: memberKey(visit) };
  },
});

export const preferUseBreakpoints = createRule({
  meta: {
    id: "vueuse/prefer-usebreakpoints",
    title: "Use useBreakpoints for responsive state",
    category: "hydration",
    severity: "info",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useBreakpoints/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    const visit = (call: AnyNode) => {
      const node = unwrapExpression(call.callee);
      if (node?.type !== "Identifier" && node?.type !== "MemberExpression") return;
      const name = ctx.helpers.getNodeName(node);
      if (name !== "window.matchMedia" && name !== "matchMedia") return;
      if (
        ctx.helpers.hasLocalBinding(node.type === "MemberExpression" ? node.object : node) ||
        (node.type === "MemberExpression" && node.computed && node.property.type !== "Literal")
      )
        return;
      const query = call.arguments[0];
      const width =
        query?.type === "Literal" &&
        typeof query.value === "string" &&
        /^\(\s*(?:min|max)-width\s*:\s*\d+(?:\.\d+)?(?:px|em|rem)\s*\)$/i.test(query.value.trim());
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0069({
          why: "VueUse composables expose reactive media query state and manage change listeners for you.",
          fix: width
            ? "Use VueUse useBreakpoints() for reactive viewport width."
            : "Pass the same media query to VueUse useMediaQuery() for a reactive match.",
        }),
        {
          ruleId: "vueuse/prefer-usebreakpoints",
          severity: "info",
          category: "hydration",
        },
      );
    };
    return { CallExpression: visit };
  },
});

const CLIPBOARD_WRITES: Record<string, { composable: string; fix: string }> = {
  writeText: {
    composable: "useClipboard",
    fix: "Use `const { copy, copied, isSupported } = useClipboard()` and call `copy(text)`. Pass `{ copiedDuring }` instead of a timer, and `{ legacy: true }` to fall back to execCommand where the Clipboard API is missing.",
  },
  write: {
    composable: "useClipboardItems",
    fix: "Use `const { copy, copied, isSupported } = useClipboardItems()` and call `copy(items)`.",
  },
};

export const preferUseClipboard = createRule({
  meta: {
    id: "vueuse/prefer-useclipboard",
    title: "Use useClipboard for clipboard writes",
    category: "browser-api",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useClipboard/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (isSkippedNuxtVueUsePath(ctx, ctx.file.relativePath.replace(".client.", "."))) return {};
    // A file that already calls useClipboard keeps a direct write on purpose, usually as a fallback.
    if (/\buseClipboard(?:Items)?\s*\(/.test(ctx.file.text)) return {};
    if (!isVueUseRuntimeFile(ctx)) return {};
    const packages = projectWorkspacePackages(ctx.project);
    const owner = owningWorkspacePackage(packages, ctx.file.relativePath);
    const deps = packages.find((item) => item.root === owner)?.packages;
    const range = deps?.["@vueuse/core"] ?? deps?.["@vueuse/nuxt"];
    const hasItems = range && validRange(range) && subset(range, ">=10.6.0");
    return {
      CallExpression(node: AnyNode) {
        const method = /^(?:window\.)?navigator\.clipboard\.(\w+)$/.exec(
          ctx.helpers.getCalleeName(node) ?? "",
        )?.[1];
        const write = method ? CLIPBOARD_WRITES[method] : undefined;
        if (!write || (method === "write" && !hasItems) || ctx.helpers.isTypeOnlyContext(node))
          return;
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0070({
            why: `This project depends on VueUse, whose ${write.composable}() wraps navigator.clipboard.${method}() with an isSupported check for insecure contexts and older browsers, and a copied ref that resets after copiedDuring.`,
            fix: write.fix,
          }),
          {
            ruleId: "vueuse/prefer-useclipboard",
            severity: "info",
            category: "browser-api",
          },
        );
      },
    };
  },
});

export const preferUseEventListener = createRule({
  meta: {
    id: "vueuse/prefer-useevent-listener",
    title: "Use useEventListener for DOM events",
    category: "browser-api",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useEventListener/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    const visit = (node: AnyNode) => {
      if (!shouldCheckVueUsePreference(ctx, node)) return;
      const callee = getCalleeName(node);
      const name = getNodeName(node);
      if (
        callee !== "addEventListener" &&
        callee !== "window.addEventListener" &&
        callee !== "document.addEventListener" &&
        !isEventListenerCalleeNode(name, node)
      )
        return;
      if (isWithinVueUseComposable(node)) return;
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0071({
          why: `${callee || name} requires manual lifecycle cleanup.`,
          fix: "Use VueUse useEventListener() to bind and clean up DOM events.",
        }),
        {
          ruleId: "vueuse/prefer-useevent-listener",
          severity: "info",
          category: "browser-api",
        },
      );
    };
    return {
      Identifier: visit,
      Literal: memberKey(visit),
      MemberExpression: visit,
      CallExpression: visit,
      NewExpression: visit,
    };
  },
});

export const preferUseObservers = createRule({
  meta: {
    id: "vueuse/prefer-use-observers",
    title: "Use VueUse observer composables",
    category: "browser-api",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useIntersectionObserver/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    return {
      NewExpression(node: AnyNode) {
        if (!shouldCheckVueUsePreference(ctx, node)) return;
        const observer = ctx.helpers.getNodeName(node.callee);
        const replacement = observer ? VUEUSE_OBSERVER_REPLACEMENTS[observer] : null;
        if (!replacement || isWithinVueUseComposable(node)) return;
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0065({
            why: `${observer} requires manual lifecycle cleanup.`,
            fix: `Use VueUse ${replacement}() for reactive observer cleanup.`,
          }),
          {
            ruleId: "vueuse/prefer-use-observers",
            severity: "info",
            category: "browser-api",
          },
        );
      },
    };
  },
});

export const preferUseTimers = createRule({
  meta: {
    id: "vueuse/prefer-use-timers",
    title: "Use VueUse timer composables",
    category: "lifecycle",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/shared/usetimeoutfn/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    let references: Map<number, ScopeReference> | undefined;
    const referencesToParameter = (identifier: AnyNode, parameter: AnyNode): boolean => {
      if (identifier?.type !== "Identifier" || identifier.name !== parameter.name) return false;
      references ??= new Map(
        [...(fileScriptScope(ctx)?.references.values() ?? [])].map((reference) => [
          reference.identifier.range[0],
          reference,
        ]),
      );
      const binding = references.get(identifier.start)?.resolved;
      return (
        binding?.defs.length === 1 &&
        binding.defs[0].type === "Parameter" &&
        binding.defs[0].name.range[0] === parameter.start &&
        !binding.references.some((reference) => reference.isWrite())
      );
    };
    const visit = (node: AnyNode) => {
      if (!shouldCheckVueUsePreference(ctx, node)) return;
      const callee = ctx.helpers.getCalleeName(node);
      const replacement =
        callee && Object.hasOwn(VUEUSE_TIMER_REPLACEMENTS, callee)
          ? VUEUSE_TIMER_REPLACEMENTS[callee as keyof typeof VUEUSE_TIMER_REPLACEMENTS]
          : null;
      if (!replacement || isWithinVueUseComposable(node)) return;
      if (
        replacement !== "useIntervalFn" &&
        isPromiseWait(node, ctx.helpers, referencesToParameter, replacement === "useRafFn")
      )
        return;
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0068({
          why: `${callee} is easier to clean up through a composable.`,
          fix: `Use VueUse ${replacement}() for lifecycle-aware timing.`,
        }),
        {
          ruleId: "vueuse/prefer-use-timers",
          severity: "info",
          category: "lifecycle",
        },
      );
    };
    return { CallExpression: visit, NewExpression: visit };
  },
});

function isPromiseWait(
  node: AnyNode,
  helpers: DoctorHelpers,
  referencesToParameter: (identifier: AnyNode, parameter: AnyNode) => boolean,
  isFrame: boolean,
): boolean {
  const executor = nearestFunctionOrProgram(node);
  const promise = executor?.__doctorParent;
  const resolver = executor?.params?.[0];
  if (
    resolver?.type !== "Identifier" ||
    promise?.type !== "NewExpression" ||
    promise.arguments[0] !== executor ||
    promise.callee.type !== "Identifier" ||
    promise.callee.name !== "Promise" ||
    helpers.hasLocalBinding(promise.callee)
  )
    return false;
  const callback = node.arguments[0];
  if (callback?.type === "Identifier") return referencesToParameter(callback, resolver);
  if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression")
    return false;
  if (callback.generator) return false;
  const [timestamp] = callback.params;
  if (
    callback.params.length > 0 &&
    (!isFrame || callback.params.length !== 1 || timestamp.type !== "Identifier")
  )
    return false;
  let action = callback.body;
  if (action.type === "BlockStatement") {
    if (action.body.length !== 1) return false;
    const [statement] = action.body;
    action =
      statement.type === "ReturnStatement"
        ? statement.argument
        : statement.type === "ExpressionStatement"
          ? statement.expression
          : null;
  }
  if (action?.type !== "CallExpression" || !referencesToParameter(action.callee, resolver))
    return false;
  if (action.arguments.length === 0) return true;
  if (action.arguments.length !== 1) return false;
  const [value] = action.arguments;
  return (
    (value.type === "Literal" && !value.regex) ||
    (timestamp !== undefined && referencesToParameter(value, timestamp))
  );
}

export const preferUseStorage = createRule({
  meta: {
    id: "vueuse/prefer-use-storage",
    title: "Use VueUse storage composables",
    category: "browser-api",
    severity: "info",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useStorage/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    const visit = (reference: AnyNode) => {
      const node = reference.type === "Literal" ? reference.__doctorParent : reference;
      if (reference.type === "Literal") {
        if (node?.type !== "MemberExpression" || !node.computed || node.property !== reference)
          return;
      } else if (node.type === "MemberExpression" && node.computed) {
        return;
      }
      if (!shouldCheckVueUsePreference(ctx, node)) return;
      const name = node.type === "Identifier" ? node.name : ctx.helpers.getNodeName(node.property);
      if (name !== "localStorage" && name !== "sessionStorage") return;
      const parent = node.__doctorParent;
      if (node.type === "Identifier") {
        if (
          isNonReference(node) ||
          ((parent?.type === "MethodDefinition" || parent?.type === "PropertyDefinition") &&
            parent.key === node &&
            !parent.computed) ||
          parent?.type === "ImportSpecifier" ||
          parent?.type === "ExportSpecifier" ||
          ctx.helpers.hasLocalBinding(node)
        )
          return;
      } else if (!isUnshadowedBrowserRoot(ctx, node.object)) {
        return;
      }
      if (ctx.helpers.isTypeofOperand?.(node) || isWithinVueUseComposable(node)) return;
      if (parent?.type === "MemberExpression" && parent.object === node) {
        const key = ctx.helpers.getNodeName(parent.property);
        if (
          (!parent.computed || parent.property.type === "Literal") &&
          (key === "length" || key === "key")
        )
          return;
      }
      if (isStorageEnumeration(ctx, node)) return;
      const replacement = name === "sessionStorage" ? "useSessionStorage" : "useLocalStorage";
      const ssr = ctx.project.ssr
        ? ` In SSR apps, pass { initOnMounted: true } so the first client render matches the server, or use useCookie() for state the server must render.`
        : "";
      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0067({
          why: `${name} is browser-only and imperative.`,
          fix: `Use VueUse ${replacement}() for reactive client storage state.${ssr}`,
        }),
        {
          ruleId: "vueuse/prefer-use-storage",
          severity: "info",
          category: "browser-api",
        },
      );
    };
    return { Identifier: visit, Literal: memberKey(visit), MemberExpression: visit };
  },
});

function isUnshadowedBrowserRoot(ctx: RuleContext, node: AnyNode): boolean {
  return (
    node.type === "Identifier" &&
    ["window", "globalThis", "self"].includes(node.name) &&
    !ctx.helpers.hasLocalBinding(node)
  );
}

function isStorageEnumeration(ctx: RuleContext, node: AnyNode): boolean {
  const argument = node.__doctorParent?.type === "ChainExpression" ? node.__doctorParent : node;
  const call = argument.__doctorParent;
  if (call?.type !== "CallExpression" || call.arguments[0] !== argument) return false;
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || (callee.computed && callee.property.type !== "Literal"))
    return false;
  const receiver = callee.object;
  let builtin: string | null;
  if (receiver.type === "Identifier" && !ctx.helpers.hasLocalBinding(receiver)) {
    builtin = receiver.name;
  } else if (
    receiver.type === "MemberExpression" &&
    (!receiver.computed || receiver.property.type === "Literal") &&
    isUnshadowedBrowserRoot(ctx, receiver.object)
  ) {
    builtin = ctx.helpers.getNodeName(receiver.property);
  } else {
    return false;
  }
  const method = ctx.helpers.getNodeName(callee.property);
  return (
    (builtin === "Object" && (method === "keys" || method === "values" || method === "entries")) ||
    (builtin === "Reflect" && method === "ownKeys")
  );
}

export const preferUseScrollAndElement = createRule({
  meta: {
    id: "vueuse/prefer-use-scroll-and-element",
    title: "Use VueUse scroll and element composables",
    category: "browser-api",
    severity: "info",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vueuse.org/core/useScroll/#usage",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!isVueUseRuntimeFile(ctx)) return {};
    const visit = (node: AnyNode) => {
      if (!shouldCheckVueUsePreference(ctx, node)) return;
      if (isWithinVueUseComposable(node)) return;

      const name = ctx.helpers.getNodeName(node);
      const callee = ctx.helpers.getCalleeName(node);
      let replacement: string | null = null;

      if (name === "window.scrollX" || name === "window.scrollY") replacement = "useWindowScroll";
      if (
        callee === "getBoundingClientRect" ||
        callee === "Element.getBoundingClientRect" ||
        callee?.endsWith(".getBoundingClientRect")
      )
        replacement = "useElementBounding";
      if (!replacement) return;
      if (isLayoutSnapshot(ctx, node)) return;

      ctx.helpers.report(
        ctx,
        node,
        diagnostics.NUXT0066({
          why: `${callee || name} is browser-only and imperative.`,
          fix: `Use VueUse ${replacement}() if the value needs to stay reactive. Keep native reads for one-time measurements.`,
        }),
        {
          ruleId: "vueuse/prefer-use-scroll-and-element",
          severity: "info",
          category: "browser-api",
        },
      );
    };
    return {
      MemberExpression: visit,
      Literal: memberKey(visit),
      CallExpression: visit,
      NewExpression: visit,
    };
  },
});

const SCHEDULERS = new Set(["watch", "nextTick"]);
const GESTURE_EVENTS = new Set([
  "click",
  "dblclick",
  "contextmenu",
  "submit",
  "focus",
  "blur",
  "change",
  "pointerup",
  "pointerdown",
]);

function isLayoutSnapshot(ctx: RuleContext, node: AnyNode): boolean {
  const owner = nearestFunctionOrProgram(node);
  if (!owner || owner.type === "Program") return false;
  const script = indexedScript(ctx);
  const callback = script?.nodeAt(owner.type, owner.start);
  if (!script || !callback) return false;
  const [parent, value] = valueParent(script, callback);
  if (isScheduledSnapshot(script, parent, value)) return true;

  const declaration = callback.type === "FunctionDeclaration" ? callback : parent;
  const binding =
    callback.type === "FunctionDeclaration"
      ? script.scopeManager
          .getDeclaredVariables(callback)
          .find((variable) => variable.identifiers.includes(callback.id))
      : parent?.type === "VariableDeclarator" && parent.init === value
        ? constBinding(script, parent)
        : undefined;
  if (binding) {
    const setup = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
    const outer = script.parent(declaration);
    const statement = declaration.type === "VariableDeclarator" ? outer : declaration;
    const container = script.parent(statement)?.type;
    const templateEvents =
      setup &&
      container === "Program" &&
      statement.range[0] >= setup.loc.start.offset &&
      statement.range[1] <= setup.loc.end.offset
        ? templateBindingUseEvents(ctx, binding.name)
        : undefined;
    const reads = binding.references.filter((reference) => reference.isRead());
    if (
      container !== "ExportNamedDeclaration" &&
      container !== "ExportDefaultDeclaration" &&
      (!templateEvents ||
        [...templateEvents].every((event) => event !== undefined && GESTURE_EVENTS.has(event))) &&
      !binding.references.some((reference) => reference.isWrite() && !reference.init) &&
      (reads.length > 0 || templateEvents?.size) &&
      reads.every(({ identifier }) =>
        isScheduledSnapshot(script, ...valueParent(script, identifier)),
      )
    )
      return true;
  }

  if (!callback.async) return false;
  let read = script.nodeAt(node.type, node.start);
  if (read && read.range[1] !== node.end) {
    read = script
      .nodes(node.type)
      .find((candidate) => candidate.range[0] === node.start && candidate.range[1] === node.end);
  }
  for (let child = read; child && child !== callback;) {
    const ancestor = script.parent(child);
    if (ancestor?.type === "BlockStatement") {
      const index = ancestor.body.indexOf(child);
      if (
        index > 0 &&
        ancestor.body
          .slice(0, index)
          .some((statement: AnyNode) => waitsForRender(script, statement))
      )
        return true;
    }
    child = ancestor;
  }
  return false;
}

function waitsForRender(script: IndexedScript, node: AnyNode): boolean {
  node = unwrapTs(node);
  switch (node?.type) {
    case "AwaitExpression": {
      const call = unwrapTs(node.argument);
      return (
        call?.type === "CallExpression" &&
        !call.optional &&
        vueApiCall(script, call.callee, SCHEDULERS) === "nextTick"
      );
    }
    case "ExpressionStatement":
      return waitsForRender(script, node.expression);
    case "VariableDeclaration":
      return node.declarations.some((declaration: AnyNode) =>
        waitsForRender(script, declaration.init),
      );
    case "BlockStatement":
      return node.body.some((statement: AnyNode) => waitsForRender(script, statement));
    case "IfStatement":
      return (
        waitsForRender(script, node.test) ||
        (waitsForRender(script, node.consequent) && waitsForRender(script, node.alternate))
      );
    default:
      return false;
  }
}

function isScheduledSnapshot(script: IndexedScript, call: AnyNode, callback: AnyNode): boolean {
  if (call?.type !== "CallExpression") return false;
  const api = vueApiCall(script, call.callee, SCHEDULERS);
  if (api === "nextTick") return call.arguments[0] === callback;
  if (api !== "watch" || call.arguments[1] !== callback) return false;
  const options = unwrapTs(call.arguments[2]);
  if (options?.type !== "ObjectExpression") return false;
  for (let index = options.properties.length - 1; index >= 0; index--) {
    const property = options.properties[index];
    if (property.type === "SpreadElement") return false;
    const key = property.key;
    if (property.computed && key.type !== "Literal") return false;
    if ((property.computed ? key.value : (key.name ?? key.value)) !== "flush") continue;
    const flush = unwrapTs(property.value);
    return flush?.type === "Literal" && (flush.value === "pre" || flush.value === "post");
  }
  return false;
}

export const noVueUseNuxtAutoImportCollision = createRule({
  meta: {
    id: "vueuse/no-nuxt-auto-import-collision",
    title: "Avoid VueUse names that collide with Nuxt auto-imports",
    category: "imports",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/concepts/auto-imports#auto-import-from-third-party-packages",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    const colliding = new Set(["useFetch", "useCookie", "useHead", "useStorage", "useImage"]);
    return {
      ImportDeclaration(node: AnyNode) {
        if (node.source?.value !== "@vueuse/core" && node.source?.value !== "@vueuse/nuxt") return;
        for (const specifier of node.specifiers ?? []) {
          const name = specifier.imported?.name;
          if (!colliding.has(name)) continue;
          ctx.helpers.report(
            ctx,
            specifier,
            diagnostics.NUXT0064({
              why: `${name} collides with a Nuxt built-in name.`,
              fix: `Alias the VueUse import, or prefer Nuxt's ${name} when you need Nuxt runtime semantics.`,
            }),
            {
              ruleId: "vueuse/no-nuxt-auto-import-collision",
              severity: "warn",
              category: "imports",
            },
          );
        }
      },
    };
  },
});

export const rules: DoctorRule[] = [
  preferUseWindowSize,
  preferUseBreakpoints,
  preferUseClipboard,
  preferUseEventListener,
  preferUseObservers,
  preferUseTimers,
  preferUseStorage,
  preferUseScrollAndElement,
  noVueUseNuxtAutoImportCollision,
  requireInitOnMountedStorage,
];

export const vueUseRulePack = defineRulePack({
  name: "vite-doctor/vueuse",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["@vueuse/core", "@vueuse/nuxt"] },
  rules,
  presets: {
    recommended: [
      noVueUseNuxtAutoImportCollision.meta.id,
      requireInitOnMountedStorage.meta.id,
      preferUseClipboard.meta.id,
    ],
    strict: rules.map((rule) => rule.meta.id),
  },
});

export default vueUseRulePack;

function shouldCheckVueUsePreference(ctx: any, node: AnyNode) {
  if (ctx.helpers.isTypeOnlyContext(node)) return false;
  if (isSkippedNuxtVueUsePath(ctx, ctx.file.relativePath)) return false;
  return true;
}

function isSkippedNuxtVueUsePath(ctx: any, path: string) {
  // The folder skips below describe a Nuxt app's own layout, so match them against the path inside
  // the workspace package that owns the file: a monorepo's docs/ or packages/ app is still checked.
  const owner = owningWorkspacePackage(projectWorkspacePackages(ctx.project), path);
  const relativePath = owner === "." ? path : path.slice(owner.length + 1);
  if (
    relativePath.includes(".client.") ||
    /\.(md|mdc|markdown)$/.test(relativePath) ||
    /^(content|server|app\/server|shared\/types|generated|app\/generated|cli|packages|connector|docs)\//.test(
      relativePath,
    )
  )
    return true;
  if (/^\s*\/\/\s*@generated/m.test(ctx.file.text)) return true;
  return false;
}

function isWithinVueUseComposable(node: AnyNode) {
  let current = node;
  while (current) {
    if (current.type === "CallExpression" && VUEUSE_BROWSER_COMPOSABLES.has(getCalleeName(current)))
      return true;
    current = current.__doctorParent ?? current.parent;
  }
  return false;
}

// A string only names a browser API as a computed key, as in window['localStorage']. Elsewhere it
// is data, such as a list of global names.
function memberKey(visit: (node: AnyNode) => void) {
  return (node: AnyNode) => {
    const parent = node.__doctorParent ?? node.parent;
    if (parent?.computed && parent.property === node) visit(node);
  };
}

function getCalleeName(node: AnyNode) {
  return getNodeName(node?.callee);
}

function getNodeName(node: AnyNode): string {
  if (!node) return "";
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  if (node.type === "StaticMemberExpression" || node.type === "MemberExpression") {
    const object = getNodeName(node.object);
    const property = getNodeName(node.property);
    return object && property ? `${object}.${property}` : object || property;
  }
  return "";
}

function isEventListenerCalleeNode(name: string | null, node: AnyNode) {
  if (
    name !== "addEventListener" &&
    name !== "window.addEventListener" &&
    name !== "document.addEventListener"
  )
    return false;
  const parent = node.__doctorParent ?? node.parent;
  return parent?.type === "CallExpression" && parent.callee === node;
}
