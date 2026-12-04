import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { DoctorHelpers, RuleContext } from "../../../../core/index.js";
import { projectWorkspacePackages } from "../../../../core/internal/applicability.js";
import { owningWorkspacePackage } from "../../../../core/internal/workspace-packages.js";
import { nearestFunctionOrProgram } from "../../../../core/rule-authoring.js";
import { templateBindingUseEvents } from "../../../vue/rules/vue/template-reads.js";
import {
  constBinding,
  indexedScript,
  unwrapTs,
  valueParent,
  vueApiCall,
  type IndexedScript,
} from "../../../vue/rules/vue/vue-api.js";
import {
  declaredVariables,
  isFunctionNode,
  parentOf,
  scopeNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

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

export function isPromiseWait(
  node: NodeOf<"CallExpression" | "NewExpression">,
  helpers: DoctorHelpers,
  referencesToParameter: (identifier: Node, parameter: NodeOf<"Identifier">) => boolean,
  isFrame: boolean,
): boolean {
  const executor = nearestFunctionOrProgram(node);
  const promise = parentOf(executor);
  const resolver = executor && executor.type !== "Program" ? executor.params.at(0) : undefined;
  if (
    resolver?.type !== "Identifier" ||
    promise?.type !== "NewExpression" ||
    promise.arguments[0] !== executor ||
    promise.callee.type !== "Identifier" ||
    promise.callee.name !== "Promise" ||
    helpers.hasLocalBinding(promise.callee)
  )
    return false;
  const callback = node.arguments.at(0);
  if (callback?.type === "Identifier") return referencesToParameter(callback, resolver);
  if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression")
    return false;
  if (callback.generator) return false;
  const timestamp = callback.params.at(0);
  if (
    callback.params.length > 0 &&
    (!isFrame || callback.params.length !== 1 || timestamp?.type !== "Identifier")
  )
    return false;
  let action: Node | null = callback.body;
  if (action?.type === "BlockStatement") {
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
    (value.type === "Literal" && !("regex" in value)) ||
    (timestamp?.type === "Identifier" && referencesToParameter(value, timestamp))
  );
}

/** The storage read `reference` visits: an identifier, `x.localStorage` or `x["localStorage"]`. */
export function storageReference(
  reference: NodeOf<"Identifier" | "Literal" | "MemberExpression">,
): NodeOf<"Identifier" | "MemberExpression"> | undefined {
  if (reference.type !== "Literal")
    return reference.type === "MemberExpression" && reference.computed ? undefined : reference;
  const node = parentOf(reference);
  return node?.type === "MemberExpression" && node.computed && node.property === reference
    ? node
    : undefined;
}

export function isUnshadowedBrowserRoot(ctx: RuleContext, node: Node): boolean {
  return (
    node.type === "Identifier" &&
    ["window", "globalThis", "self"].includes(node.name) &&
    !ctx.helpers.hasLocalBinding(node)
  );
}

export function isStorageEnumeration(ctx: RuleContext, node: Node): boolean {
  const argument = parentOf(node)?.type === "ChainExpression" ? parentOf(node) : node;
  const call = parentOf(argument);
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

export function isLayoutSnapshot(ctx: RuleContext, node: Node): boolean {
  const owner = nearestFunctionOrProgram(node);
  if (!owner || owner.type === "Program") return false;
  const script = indexedScript(ctx);
  const callback = script?.nodeAt(owner.type, owner.start);
  if (!script || !isFunctionNode(callback)) return false;
  const [parent, value] = valueParent(script, callback);
  if (isScheduledSnapshot(script, parent, value)) return true;

  const declaration = callback.type === "FunctionDeclaration" ? callback : parent;
  const binding =
    callback.type === "FunctionDeclaration"
      ? declaredVariables(script, callback).find((variable) =>
          variable.identifiers.some((identifier) => scopeNode(identifier) === callback.id),
        )
      : parent?.type === "VariableDeclarator" && parent.init === value
        ? constBinding(script, parent)
        : undefined;
  if (binding && declaration) {
    // The Rule API leaves the descriptor `unknown`; for a Vue SFC it is the parsed SFCDescriptor.
    const setup = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
    const outer = script.parent(declaration);
    const statement = declaration.type === "VariableDeclarator" ? outer : declaration;
    const container = script.parent(statement)?.type;
    const templateEvents =
      setup &&
      statement &&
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
      const index = ancestor.body.findIndex((statement) => statement === child);
      if (
        index > 0 &&
        ancestor.body.slice(0, index).some((statement) => waitsForRender(script, statement))
      )
        return true;
    }
    child = ancestor;
  }
  return false;
}

function waitsForRender(script: IndexedScript, node: Node | null | undefined): boolean {
  node = unwrapTs(node);
  switch (node?.type) {
    case "AwaitExpression": {
      const call = unwrapTs(node.argument);
      return (
        call.type === "CallExpression" &&
        !call.optional &&
        vueApiCall(script, call.callee, SCHEDULERS) === "nextTick"
      );
    }
    case "ExpressionStatement":
      return waitsForRender(script, node.expression);
    case "VariableDeclaration":
      return node.declarations.some((declaration) => waitsForRender(script, declaration.init));
    case "BlockStatement":
      return node.body.some((statement) => waitsForRender(script, statement));
    case "IfStatement":
      return (
        waitsForRender(script, node.test) ||
        (waitsForRender(script, node.consequent) && waitsForRender(script, node.alternate))
      );
    default:
      return false;
  }
}

function isScheduledSnapshot(
  script: IndexedScript,
  call: Node | undefined,
  callback: Node | undefined,
): boolean {
  if (call?.type !== "CallExpression") return false;
  const api = vueApiCall(script, call.callee, SCHEDULERS);
  if (api === "nextTick") return call.arguments[0] === callback;
  if (api !== "watch" || call.arguments[1] !== callback) return false;
  const options = unwrapTs(call.arguments.at(2));
  if (options?.type !== "ObjectExpression") return false;
  for (let index = options.properties.length - 1; index >= 0; index--) {
    const property = options.properties[index];
    if (property.type === "SpreadElement") return false;
    const key = property.key;
    if (property.computed && key.type !== "Literal") return false;
    const name =
      key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
    if (name !== "flush") continue;
    const flush = unwrapTs(property.value);
    return flush.type === "Literal" && (flush.value === "pre" || flush.value === "post");
  }
  return false;
}

export function shouldCheckVueUsePreference(ctx: RuleContext, node: Node) {
  if (ctx.helpers.isTypeOnlyContext(node)) return false;
  if (isSkippedNuxtVueUsePath(ctx, ctx.file.relativePath)) return false;
  return true;
}

export function isSkippedNuxtVueUsePath(ctx: RuleContext, path: string) {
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

export function isWithinVueUseComposable(node: Node) {
  let current: Node | null | undefined = node;
  while (current) {
    if (current.type === "CallExpression" && VUEUSE_BROWSER_COMPOSABLES.has(getCalleeName(current)))
      return true;
    current = parentOf(current) ?? current.parent;
  }
  return false;
}

// A string only names a browser API as a computed key, as in window['localStorage']. Elsewhere it
// is data, such as a list of global names.
export function memberKey(visit: (node: NodeOf<"Literal">) => void) {
  return (node: NodeOf<"Literal">) => {
    const parent = parentOf(node) ?? node.parent;
    if (parent?.type === "MemberExpression" && parent.computed && parent.property === node)
      visit(node);
  };
}

export function getCalleeName(node: Node): string {
  return node.type === "CallExpression" || node.type === "NewExpression"
    ? getNodeName(node.callee)
    : "";
}

export function getNodeName(node: Node): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  if (node.type === "MemberExpression") {
    const object = getNodeName(node.object);
    const property = getNodeName(node.property);
    return object && property ? `${object}.${property}` : object || property;
  }
  return "";
}

export function isEventListenerCalleeNode(name: string, node: Node) {
  if (
    name !== "addEventListener" &&
    name !== "window.addEventListener" &&
    name !== "document.addEventListener"
  )
    return false;
  const parent = parentOf(node) ?? node.parent;
  return parent?.type === "CallExpression" && parent.callee === node;
}
