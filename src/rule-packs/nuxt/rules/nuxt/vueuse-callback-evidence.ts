import type { RuleContext } from "../../../../core/index.js";
import { nearestFunctionOrProgram, type AnyNode } from "../../../../core/rule-authoring.js";
import { createLocalEvidence, expression } from "../../../typescript/rules/local-evidence.js";
import { parentOf } from "../../../../core/ast.js";

const CALLBACKS = new Map([
  ["useRafFn", 0],
  ["useMutationObserver", 1],
  ["useTimeoutFn", 0],
  ["useIntervalFn", 0],
]);
const TIMEOUT_SAFE_CONTROLS = new Set(["stop", "isPending"]);
const INTERVAL_SAFE_CONTROLS = new Set(["pause", "isActive"]);

export function isVueUseClientCallbackExecution(
  ctx: RuleContext,
  node: AnyNode,
  template: () => string,
): boolean {
  const owner = nearestFunctionOrProgram(node);
  const program = ctx.file.scriptAst;
  if (!owner || owner.type === "Program" || !program) return false;
  if (
    !ctx.file.text.includes("@vueuse/") &&
    !ctx.project.nuxt?.autoImportEnabled &&
    !ctx.file.text.includes("#imports")
  )
    return false;
  return getCallbackEvidence(ctx, program, ctx.file.text, template)?.execution(owner) ?? false;
}

export function isVueUseClientCallbackRegistration(
  ctx: RuleContext,
  source: { program: AnyNode; text: string; template: { source: string } | null },
  node: AnyNode,
): boolean {
  return (
    getCallbackEvidence(
      ctx,
      source.program,
      source.text,
      () => source.template?.source ?? "",
    )?.registration(node) ?? false
  );
}

function getCallbackEvidence(
  ctx: RuleContext,
  program: AnyNode,
  text: string,
  template: () => string,
) {
  if (!text.includes("@vueuse/") && !ctx.project.nuxt?.autoImportsAuthoritative) return;
  const key = "nuxt:vueuse-callbacks";
  let cache = ctx.cache.get<WeakMap<AnyNode, ReturnType<typeof callbackEvidence>>>(key);
  if (!cache) {
    cache = new WeakMap();
    ctx.cache.set(key, cache);
  }
  let analyze = cache.get(program);
  if (!analyze) {
    analyze = callbackEvidence(ctx, program, text, template);
    cache.set(program, analyze);
  }
  return analyze;
}

function callbackEvidence(
  ctx: RuleContext,
  program: AnyNode,
  text: string,
  template: () => string,
): { execution: (owner: AnyNode) => boolean; registration: (callback: AnyNode) => boolean } {
  const state: CallbackScan = {
    ctx,
    text,
    template,
    local: createLocalEvidence(program),
    callCache: new WeakMap(),
    results: new WeakMap(),
  };
  return {
    execution: (owner) => execution(state, owner),
    registration: (callback) => registration(state, callback),
  };
}

// What one script's VueUse callback analysis knows and caches.
type CallbackScan = {
  ctx: RuleContext;
  text: string;
  template: () => string;
  local: ReturnType<typeof createLocalEvidence>;
  callCache: WeakMap<object, number>;
  results: WeakMap<object, boolean>;
};

function parent(node: AnyNode): AnyNode {
  return parentOf(node);
}

function isDirectCall(node: AnyNode) {
  const call = parent(node);
  return call?.type === "CallExpression" && call.callee === node;
}

function guardedCall(state: CallbackScan, node: AnyNode) {
  const { ctx, text } = state;
  return (
    isDirectCall(node) && ctx.helpers.isClientOnlyExecutionContext(node, text, ctx.project.nuxt)
  );
}

function autoImport(state: CallbackScan, name: string) {
  const { ctx } = state;
  const nuxt = ctx.project.nuxt;
  if (!nuxt?.autoImportsAuthoritative) return;
  const entry = nuxt.autoImports.get(name);
  if (entry && !entry.type && vueUseSource(entry.from)) return entry.name;
}

function calleeName(state: CallbackScan, callee: AnyNode) {
  const { ctx, local } = state;
  if (callee?.type !== "Identifier") return;
  const binding = local.binding(callee);
  if (!binding)
    return ctx.project.nuxt?.autoImportEnabled ? autoImport(state, callee.name) : undefined;
  if (binding.written) return;
  const specifier = parent(binding.node);
  const declaration = parent(specifier);
  if (
    specifier?.type !== "ImportSpecifier" ||
    specifier.importKind === "type" ||
    declaration?.importKind === "type"
  )
    return;
  const name = specifier.imported.name ?? specifier.imported.value;
  const source = declaration?.source?.value;
  return source === "#imports" ? autoImport(state, name) : vueUseSource(source) ? name : undefined;
}

function references(state: CallbackScan, declaration: AnyNode, allowed: (ref: AnyNode) => boolean) {
  const { local, template } = state;
  return !template().includes(declaration.name) && local.references(declaration).every(allowed);
}

function timerStaysClient(state: CallbackScan, call: AnyNode, start: string, safe: Set<string>) {
  const use = parent(call);
  if (use?.type === "ExpressionStatement") return true;
  if (use?.type === "MemberExpression" && use.object === call) {
    return safe.has(propertyKey(use)) || (propertyKey(use) === start && guardedCall(state, use));
  }
  if (
    use?.type !== "VariableDeclarator" ||
    use.init !== call ||
    parent(use)?.kind !== "const" ||
    parent(parent(use))?.type === "ExportNamedDeclaration"
  )
    return false;
  if (use.id.type === "Identifier") {
    return references(state, use.id, (ref) => {
      const member = parent(ref);
      return (
        member?.type === "MemberExpression" &&
        member.object === ref &&
        (safe.has(propertyKey(member)) ||
          (propertyKey(member) === start && guardedCall(state, member)))
      );
    });
  }
  return (
    use.id.type === "ObjectPattern" &&
    use.id.properties.every((property: AnyNode) => {
      if (property.type !== "Property" || property.value.type !== "Identifier") return false;
      const key = propertyKey(property);
      return (
        safe.has(key) ||
        (key === start && references(state, property.value, (ref) => guardedCall(state, ref)))
      );
    })
  );
}

function clientCallbackIndex(state: CallbackScan, call: AnyNode): number {
  const { callCache } = state;
  const cached = callCache.get(call);
  if (cached !== undefined) return cached;
  const name = calleeName(state, call.callee);
  let index = CALLBACKS.get(name) ?? -1;
  if (name === "useTimeoutFn" && !timerStaysClient(state, call, "start", TIMEOUT_SAFE_CONTROLS))
    index = -1;
  if (name === "useIntervalFn" && !timerStaysClient(state, call, "resume", INTERVAL_SAFE_CONTROLS))
    index = -1;
  if (name === "useRafFn" || name === "useMutationObserver") {
    const options = expression(call.arguments[index + 1], true);
    if (
      options &&
      (options.type !== "ObjectExpression" ||
        options.properties.some(
          (property: AnyNode) =>
            property.type !== "Property" ||
            (property.computed && property.key?.type !== "Literal") ||
            propertyKey(property) === "window",
        ))
    )
      index = -1;
  }
  if (
    index >= 0 &&
    call.arguments.slice(0, index).some((arg: AnyNode) => arg.type === "SpreadElement")
  )
    index = -1;
  callCache.set(call, index);
  return index;
}

function registration(state: CallbackScan, callback: AnyNode) {
  let argument = callback;
  let use = parent(argument);
  while (use && expression(use, true) === callback) {
    argument = use;
    use = parent(use);
  }
  return (
    use?.type === "CallExpression" && use.arguments[clientCallbackIndex(state, use)] === argument
  );
}

function prove(state: CallbackScan, owner: AnyNode, seen: Set<AnyNode>): boolean {
  const { local, template } = state;
  if (!owner || owner.type === "Program" || seen.has(owner) || seen.size >= 12) return false;
  if (registration(state, owner)) return true;
  const container = parent(owner);
  const declaration =
    owner.type === "FunctionDeclaration"
      ? owner.id
      : container?.type === "VariableDeclarator" && parent(container)?.kind === "const"
        ? container.id
        : null;
  if (declaration?.type !== "Identifier" || template().includes(declaration.name)) return false;
  const statement = owner.type === "FunctionDeclaration" ? owner : parent(container);
  if (
    parent(statement)?.type === "ExportNamedDeclaration" ||
    parent(statement)?.type === "ExportDefaultDeclaration"
  )
    return false;

  const refs = local.references(declaration);
  return (
    refs.length > 0 &&
    refs.every((ref) => {
      if (registration(state, ref) || guardedCall(state, ref)) return true;
      return (
        isDirectCall(ref) &&
        prove(state, nearestFunctionOrProgram(parent(ref)), new Set([...seen, owner]))
      );
    })
  );
}

function execution(state: CallbackScan, owner: AnyNode) {
  const { results } = state;
  const cached = results.get(owner);
  if (cached !== undefined) return cached;
  const result = prove(state, owner, new Set());
  results.set(owner, result);
  return result;
}

function vueUseSource(source: unknown): boolean {
  return (
    typeof source === "string" &&
    /^(?:@vueuse\/(?:core|shared)(?:\/|$))|(?:^|\/)node_modules\/@vueuse\/(?:core|shared)\//.test(
      source.replace(/\\/g, "/"),
    )
  );
}

function propertyKey(node: AnyNode): string {
  return node.computed
    ? (node.property?.value ?? node.key?.value)
    : (node.property?.name ?? node.key?.name ?? node.key?.value);
}
