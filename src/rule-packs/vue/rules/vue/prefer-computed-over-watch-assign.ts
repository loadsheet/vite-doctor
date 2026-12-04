import {
  acquireScope,
  isNode,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../core/index.js";
import { scriptMayName, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import { createRule, namePattern, report } from "./shared.js";
import {
  constBinding,
  indexedScript,
  memberName,
  propertyName,
  unwrapTs,
  valueParent,
  vueApiCall,
  type IndexedScript,
} from "./vue-api.js";

type Callback = NodeOf<"ArrowFunctionExpression" | "FunctionExpression">;

const RULE_ID = "vue/reactivity/prefer-computed-over-watch-assign";
const WATCHERS = new Set(["watch", "watchEffect"]);
const REFS = new Set(["ref", "shallowRef"]);
const REF_SOURCES = new Set([...REFS, "computed", "customRef", "toRef"]);
const SIDE_EFFECT_TYPES = new Set([
  "AssignmentExpression",
  "UpdateExpression",
  "AwaitExpression",
  "YieldExpression",
  "CallExpression",
  "NewExpression",
  "TaggedTemplateExpression",
]);

interface DerivedWatch {
  target: string;
  expression: string;
  /** A watch() without `immediate`, which Vue never runs before a source changes or during SSR. */
  lazy: boolean;
  fromCallbackValue: boolean;
}

export const preferComputedOverWatchAssign = createRule({
  meta: {
    id: RULE_ID,
    title: "Derive state with computed() instead of a watcher",
    category: "reactivity",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/computed.html",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, namePattern([...WATCHERS]))) return;
    let watches: Map<number, DerivedWatch> | undefined;
    return {
      CallExpression(node) {
        const watch = (watches ??= derivedWatches(ctx)).get(node.start);
        if (!watch) return;
        const { target, expression } = watch;
        const timing = watch.lazy
          ? `Without immediate, Vue does not run the callback until a source changes, and never during SSR, so ${target} keeps its initial value until then.`
          : `After the first run, the watcher writes ${target} in a later flush, so code that reads ${target}.value right after changing a source still sees the old value.`;
        const replacement = watch.fromCallbackValue
          ? `const ${target} = computed(() => ...), computing ${expression} from the watched source instead of the callback argument.`
          : `const ${target} = computed(() => ${expression}).`;
        const fix = watch.lazy
          ? `Keep the watcher if the ref should keep its initial value until the source changes. If the value should be derived on the first read, replace the ref and the watcher with ${replacement}`
          : `Replace the ref and the watcher with ${replacement}`;
        report(
          ctx,
          node,
          RULE_ID,
          "warn",
          "reactivity",
          `This watcher only assigns ${target}.value = ${expression}, a value derived from reactive sources. ${timing} computed() derives the value on read.`,
          fix,
        );
      },
    };
  },
});

function derivedWatches(ctx: RuleContext): Map<number, DerivedWatch> {
  const result = new Map<number, DerivedWatch>();
  const script = indexedScript(ctx);
  if (!script) return result;
  // Boundary: SfcHandle types the compiler-sfc descriptor as unknown.
  const template = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.template?.content ?? "";
  try {
    for (const call of script.nodes("CallExpression")) {
      const kind = vueApiCall(script, call.callee, WATCHERS);
      if (!kind) continue;
      const effect = kind !== "watch";
      const callback = plainFunction(call.arguments.at(effect ? 0 : 1));
      if (!callback) continue;
      if (!plainOptions(call.arguments.at(effect ? 1 : 2), effect)) continue;
      const assignment = onlyAssignment(callback);
      if (!assignment) continue;
      const target = derivedRef(script, assignment.left, call);
      if (!target || writtenByTemplate(template, target.name)) continue;
      const reads = readReferences(script, assignment.right);
      if (!reads) continue;
      const variables = new Set(reads.values());
      if (variables.has(target)) continue;
      const first = callback.params.at(0);
      const currentValue =
        !effect && first?.type === "Identifier"
          ? acquireScope(script, callback, true)?.set.get(first.name)
          : undefined;
      if (
        effect
          ? ![...variables].some(Boolean)
          : !derivesFromSources(script, call, currentValue, reads)
      )
        continue;
      const isImmediate = effect ? false : immediate(call.arguments.at(2));
      if (isImmediate === undefined) continue;
      result.set(call.range[0], {
        target: target.name,
        expression: ctx.file.text.slice(assignment.right.start, assignment.right.end),
        lazy: !effect && !isImmediate,
        fromCallbackValue: currentValue !== undefined && variables.has(currentValue),
      });
    }
  } catch {
    return new Map();
  }
  return result;
}

/** A sync, non-generator function expression or arrow, or `undefined` for anything else. */
function plainFunction(node: Node | undefined): Callback | undefined {
  const value = unwrapTs(node);
  if (value?.type !== "ArrowFunctionExpression" && value?.type !== "FunctionExpression") return;
  return value.async || value.generator ? undefined : value;
}

/** The only expression a function returns or, for an arrow body, is. */
function onlyExpression(fn: FunctionNode, statement: "ExpressionStatement" | "ReturnStatement") {
  const { body } = fn;
  if (body?.type !== "BlockStatement") return body ?? undefined;
  const only = body.body.length === 1 ? body.body.at(0) : undefined;
  if (only?.type !== statement) return undefined;
  return only.type === "ExpressionStatement" ? only.expression : (only.argument ?? undefined);
}

/**
 * Options a computed() reproduces. `once`, post-flush DOM effects, and sync watchers have timing
 * a computed() does not, so those stay silent.
 */
function plainOptions(argument: Node | undefined, effect: boolean): boolean {
  const options = unwrapTs(argument);
  if (!options) return true;
  if (options.type !== "ObjectExpression") return false;
  return options.properties.every((property) => {
    if (property.type !== "Property" || property.computed) return false;
    const key = propertyName(property.key);
    if (key === "flush") return property.value.type === "Literal" && property.value.value === "pre";
    if (key === "onTrack" || key === "onTrigger") return true;
    return !effect && (key === "immediate" || key === "deep");
  });
}

function immediate(argument: Node | undefined): boolean | undefined {
  const options = unwrapTs(argument);
  if (!options) return false;
  if (options.type !== "ObjectExpression") return undefined;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed) return undefined;
    if (propertyName(property.key) !== "immediate") continue;
    const value = unwrapTs(property.value);
    if (value.type === "Literal") return Boolean(value.value);
    if (value.type === "Identifier" && value.name === "undefined") return false;
    if (value.type === "UnaryExpression" && value.operator === "void") return false;
    return undefined;
  }
  return false;
}

function onlyAssignment(callback: Callback): NodeOf<"AssignmentExpression"> | undefined {
  const expression = onlyExpression(callback, "ExpressionStatement");
  return expression?.type === "AssignmentExpression" && expression.operator === "="
    ? expression
    : undefined;
}

/**
 * The local ref the watcher assigns, when that assignment is its only writer: other writes,
 * template writes, or handing the ref itself to other code mean it is not purely derived.
 */
function derivedRef(script: IndexedScript, left: Node, call: Node): ScopeVariable | undefined {
  if (left.type !== "MemberExpression" || memberName(left) !== "value" || left.computed) return;
  const object = left.object;
  if (object.type !== "Identifier") return;
  const variable = script.references.get(object)?.resolved;
  if (variable?.defs.length !== 1) return;
  const declarator = variableDeclarator(variable);
  const init = unwrapTs(declarator?.init);
  if (
    !declarator ||
    constBinding(script, declarator) !== variable ||
    init?.type !== "CallExpression" ||
    !vueApiCall(script, init.callee, REFS) ||
    script.owner(declarator) !== script.owner(call)
  )
    return;
  for (const reference of variable.references) {
    if (reference.init) continue;
    const identifier = reference.identifier;
    if (scopeNode(identifier) === object) continue;
    const [member, child] = valueParent(script, identifier);
    if (
      member?.type !== "MemberExpression" ||
      member.object !== child ||
      memberName(member) !== "value"
    )
      return;
    const [parent] = valueParent(script, member);
    if (
      (parent?.type === "AssignmentExpression" && parent.left === member) ||
      parent?.type === "UpdateExpression" ||
      (parent?.type === "UnaryExpression" && parent.operator === "delete")
    )
      return;
  }
  return variable;
}

/** Template writes: v-model, a template ref, or an assignment inside an attribute value. */
function writtenByTemplate(template: string, name: string): boolean {
  if (!template.includes(name)) return false;
  const id = name.replace(/\$/g, "\\$");
  const binding = new RegExp(`(?:v-model(?:[:.][\\w.:-]*)?|\\bref)\\s*=\\s*(["'])\\s*${id}\\s*\\1`);
  if (binding.test(template)) return true;
  const write = new RegExp(
    `(?<![\\w$.])${id}\\s*(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)?=(?![=>])|(?<![\\w$.])${id}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${id}(?![\\w$])`,
  );
  for (const [, , value] of template.matchAll(/=\s*(["'])([\s\S]*?)\1/g))
    if (value.includes(name) && write.test(value)) return true;
  return false;
}

/** References the expression reads, or `undefined` when evaluating it has side effects. */
function readReferences(script: IndexedScript, expression: Node) {
  const reads = new Map<Node, ScopeVariable | null>();
  const visit = (value: unknown): boolean => {
    if (!isNode(value)) return true;
    const node = unwrapTs(value);
    if (SIDE_EFFECT_TYPES.has(node.type)) return false;
    if (node.type === "Identifier") {
      const reference = script.references.get(node);
      if (reference) reads.set(node, reference.resolved);
    }
    for (const key of script.visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child) ? !child.every(visit) : !visit(child)) return false;
    }
    return true;
  };
  return visit(expression) ? reads : undefined;
}

/**
 * The assignment can read the watched value and constants. Reading other state takes a snapshot
 * that a computed() would track independently.
 */
function derivesFromSources(
  script: IndexedScript,
  call: NodeOf<"CallExpression">,
  currentValue: ScopeVariable | undefined,
  reads: Map<Node, ScopeVariable | null>,
): boolean {
  const source = unwrapTs(call.arguments.at(0));
  const sources = source?.type === "ArrayExpression" ? source.elements : [source];
  const watched = sources.flatMap((source) => watchedAccess(script, source) ?? []);
  if (currentValue) watched.push({ variable: currentValue, path: [] });
  let usesWatchedValue = false;
  for (const [identifier, variable] of reads) {
    if (!variable) return false;
    const path = readPath(script, identifier);
    if (!path) return false;
    if (
      watched.some(
        (access) =>
          access.variable === variable &&
          access.path.length === path.length &&
          access.path.every((key, index) => key === path[index]),
      )
    ) {
      usesWatchedValue = true;
      continue;
    }
    if (path.length) return false;
    const declarator = variableDeclarator(variable);
    const init = unwrapTs(declarator?.init);
    if (
      !declarator ||
      constBinding(script, declarator) !== variable ||
      init?.type !== "Literal" ||
      "regex" in init
    )
      return false;
  }
  return usesWatchedValue;
}

interface WatchedAccess {
  variable: ScopeVariable;
  path: string[];
}

function watchedAccess(
  script: IndexedScript,
  input: Node | null | undefined,
): WatchedAccess | undefined {
  const source = unwrapTs(input);
  if (source?.type === "Identifier") {
    const variable = script.references.get(source)?.resolved;
    const declarator = variable && variableDeclarator(variable);
    if (!variable || !declarator) return;
    const init = unwrapTs(declarator.init);
    return constBinding(script, declarator) === variable &&
      init?.type === "CallExpression" &&
      vueApiCall(script, init.callee, REF_SOURCES)
      ? { variable, path: ["value"] }
      : undefined;
  }
  const getter = plainFunction(source ?? undefined);
  if (!getter) return;
  const path: string[] = [];
  let value = unwrapTs(onlyExpression(getter, "ReturnStatement"));
  while (value?.type === "MemberExpression") {
    const key = memberName(value);
    if (value.optional || key === undefined) return;
    path.unshift(key);
    value = unwrapTs(value.object);
  }
  const variable = value?.type === "Identifier" && script.references.get(value)?.resolved;
  return variable ? { variable, path } : undefined;
}

/** The declarator of the variable's first definition, when that is a `Variable` definition. */
function variableDeclarator(variable: ScopeVariable): NodeOf<"VariableDeclarator"> | undefined {
  const definition = variable.defs.at(0);
  if (definition?.type !== "Variable") return undefined;
  const declarator = scopeNode(definition.node);
  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

function readPath(script: IndexedScript, identifier: Node): string[] | undefined {
  const path: string[] = [];
  let [parent, child] = valueParent(script, identifier);
  while (parent?.type === "MemberExpression" && parent.object === child) {
    const key = memberName(parent);
    if (parent.optional || key === undefined) return;
    path.push(key);
    [parent, child] = valueParent(script, parent);
  }
  return path;
}
