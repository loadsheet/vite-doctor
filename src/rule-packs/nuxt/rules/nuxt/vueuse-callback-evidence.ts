import type { RuleContext } from "../../../../core/index.js";
import { nearestFunctionOrProgram } from "../../../../core/rule-authoring.js";
import { createLocalEvidence, expression } from "../../../typescript/rules/local-evidence.js";
import { isNodeOf, type Node, type NodeOf, parentOf } from "../../../../core/ast.js";
import { memberKeyValue, propertyKeyValue } from "./execution-evidence/bindings.js";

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
  node: Node,
  template: () => string,
): boolean {
  const owner = nearestFunctionOrProgram(node);
  const program = ctx.file.scriptAst;
  if (!owner || owner.type === "Program" || !isNodeOf(program, "Program")) return false;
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
  source: { program: Node; text: string; template: { source: string } | null },
  node: Node,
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
  program: Node,
  text: string,
  template: () => string,
) {
  if (!text.includes("@vueuse/") && !ctx.project.nuxt?.autoImportsAuthoritative) return;
  const key = "nuxt:vueuse-callbacks";
  let cache = ctx.cache.get<WeakMap<Node, ReturnType<typeof callbackEvidence>>>(key);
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
  program: Node,
  text: string,
  template: () => string,
): { execution: (owner: Node) => boolean; registration: (callback: Node) => boolean } {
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
  callCache: WeakMap<Node, number>;
  results: WeakMap<Node, boolean>;
};

function isDirectCall(node: Node) {
  const call = parentOf(node);
  return call?.type === "CallExpression" && call.callee === node;
}

function guardedCall(state: CallbackScan, node: Node) {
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

function calleeName(state: CallbackScan, callee: Node) {
  const { ctx, local } = state;
  if (callee.type !== "Identifier") return;
  const binding = local.binding(callee);
  if (!binding)
    return ctx.project.nuxt?.autoImportEnabled ? autoImport(state, callee.name) : undefined;
  if (binding.written) return;
  const specifier = parentOf(binding.node);
  if (specifier?.type !== "ImportSpecifier" || specifier.importKind === "type") return;
  const declaration = parentOf(specifier);
  if (declaration?.type !== "ImportDeclaration" || declaration.importKind === "type") return;
  const name =
    specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
  const source = declaration.source.value;
  return source === "#imports" ? autoImport(state, name) : vueUseSource(source) ? name : undefined;
}

function references(
  state: CallbackScan,
  declaration: NodeOf<"Identifier">,
  allowed: (ref: Node) => boolean,
) {
  const { local, template } = state;
  return !template().includes(declaration.name) && local.references(declaration).every(allowed);
}

function timerStaysClient(
  state: CallbackScan,
  call: NodeOf<"CallExpression">,
  start: string,
  safe: ReadonlySet<string>,
) {
  const isSafe = (key: string | undefined) => key !== undefined && safe.has(key);
  const use = parentOf(call);
  if (use?.type === "ExpressionStatement") return true;
  if (use?.type === "MemberExpression" && use.object === call) {
    return isSafe(propertyKey(use)) || (propertyKey(use) === start && guardedCall(state, use));
  }
  if (use?.type !== "VariableDeclarator" || use.init !== call) return false;
  const declaration = parentOf(use);
  if (
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const" ||
    parentOf(declaration)?.type === "ExportNamedDeclaration"
  )
    return false;
  if (use.id.type === "Identifier") {
    return references(state, use.id, (ref) => {
      const member = parentOf(ref);
      return (
        member?.type === "MemberExpression" &&
        member.object === ref &&
        (isSafe(propertyKey(member)) ||
          (propertyKey(member) === start && guardedCall(state, member)))
      );
    });
  }
  return (
    use.id.type === "ObjectPattern" &&
    use.id.properties.every((property) => {
      if (property.type !== "Property" || property.value.type !== "Identifier") return false;
      const key = propertyKey(property);
      return (
        isSafe(key) ||
        (key === start && references(state, property.value, (ref) => guardedCall(state, ref)))
      );
    })
  );
}

function clientCallbackIndex(state: CallbackScan, call: NodeOf<"CallExpression">): number {
  const { callCache } = state;
  const cached = callCache.get(call);
  if (cached !== undefined) return cached;
  const name = calleeName(state, call.callee);
  let index = name === undefined ? -1 : (CALLBACKS.get(name) ?? -1);
  if (name === "useTimeoutFn" && !timerStaysClient(state, call, "start", TIMEOUT_SAFE_CONTROLS))
    index = -1;
  if (name === "useIntervalFn" && !timerStaysClient(state, call, "resume", INTERVAL_SAFE_CONTROLS))
    index = -1;
  if (name === "useRafFn" || name === "useMutationObserver") {
    const options = expression(call.arguments.at(index + 1), true);
    if (
      options &&
      (options.type !== "ObjectExpression" ||
        options.properties.some(
          (property) =>
            property.type !== "Property" ||
            (property.computed && property.key.type !== "Literal") ||
            propertyKey(property) === "window",
        ))
    )
      index = -1;
  }
  if (index >= 0 && call.arguments.slice(0, index).some((arg) => arg.type === "SpreadElement"))
    index = -1;
  callCache.set(call, index);
  return index;
}

function registration(state: CallbackScan, callback: Node) {
  let argument = callback;
  let use = parentOf(argument);
  while (use && expression(use, true) === callback) {
    argument = use;
    use = parentOf(use);
  }
  if (use?.type !== "CallExpression") return false;
  const index = clientCallbackIndex(state, use);
  return index >= 0 && use.arguments.at(index) === argument;
}

// The identifier a function is declared under: `function f` or `const f = function () {}`.
function declaredFunction(owner: Node): { id: NodeOf<"Identifier">; statement: Node } | undefined {
  if (owner.type === "FunctionDeclaration")
    return owner.id ? { id: owner.id, statement: owner } : undefined;
  const container = parentOf(owner);
  if (container?.type !== "VariableDeclarator" || container.id.type !== "Identifier") return;
  const statement = parentOf(container);
  return statement?.type === "VariableDeclaration" && statement.kind === "const"
    ? { id: container.id, statement }
    : undefined;
}

function prove(state: CallbackScan, owner: Node | null, seen: Set<Node>): boolean {
  const { local, template } = state;
  if (!owner || owner.type === "Program" || seen.has(owner) || seen.size >= 12) return false;
  if (registration(state, owner)) return true;
  const declared = declaredFunction(owner);
  if (!declared || template().includes(declared.id.name)) return false;
  const exportType = parentOf(declared.statement)?.type;
  if (exportType === "ExportNamedDeclaration" || exportType === "ExportDefaultDeclaration")
    return false;

  const declaration = declared.id;
  const refs = local.references(declaration);
  return (
    refs.length > 0 &&
    refs.every((ref) => {
      if (registration(state, ref) || guardedCall(state, ref)) return true;
      return (
        isDirectCall(ref) &&
        prove(state, nearestFunctionOrProgram(parentOf(ref)), new Set([...seen, owner]))
      );
    })
  );
}

function execution(state: CallbackScan, owner: Node) {
  const { results } = state;
  const cached = results.get(owner);
  if (cached !== undefined) return cached;
  const result = prove(state, owner, new Set());
  results.set(owner, result);
  return result;
}

function vueUseSource(source: string): boolean {
  return /^(?:@vueuse\/(?:core|shared)(?:\/|$))|(?:^|\/)node_modules\/@vueuse\/(?:core|shared)\//.test(
    source.replace(/\\/g, "/"),
  );
}

function propertyKey(node: NodeOf<"MemberExpression" | "Property">): string | undefined {
  const key = node.type === "MemberExpression" ? memberKeyValue(node) : propertyKeyValue(node);
  return typeof key === "string" ? key : undefined;
}
