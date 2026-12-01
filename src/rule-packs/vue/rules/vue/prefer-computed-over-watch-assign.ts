import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../core/index.js";
import { scriptMayName, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import { AnyNode, bindingNames, createRule, namePattern, report } from "./shared.js";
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

const RULE_ID = "vue/reactivity/prefer-computed-over-watch-assign";
const WATCHERS = new Set(["watch", "watchEffect"]);
const REFS = new Set(["ref", "shallowRef"]);
const FUNCTION_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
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
      CallExpression(node: AnyNode) {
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
  const template = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.template?.content ?? "";
  try {
    for (const call of script.nodes("CallExpression")) {
      const kind = vueApiCall(script, call.callee, WATCHERS);
      if (!kind) continue;
      const effect = kind !== "watch";
      const callback = unwrapTs(call.arguments[effect ? 0 : 1]);
      if (!FUNCTION_TYPES.has(callback?.type) || callback.async || callback.generator) continue;
      if (!plainOptions(call.arguments[effect ? 1 : 2], effect)) continue;
      const assignment = onlyAssignment(callback);
      if (!assignment) continue;
      const target = derivedRef(script, assignment.left, call);
      if (!target || writtenByTemplate(template, target.name)) continue;
      const read = readVariables(script, assignment.right);
      if (!read || read.has(target)) continue;
      if (effect ? !read.size : !derivesFromSources(script, call, callback, read)) continue;
      const isImmediate = effect ? false : immediate(call.arguments[2]);
      if (isImmediate === undefined) continue;
      result.set(call.range[0], {
        target: target.name,
        expression: ctx.file.text.slice(assignment.right.range[0], assignment.right.range[1]),
        lazy: !effect && !isImmediate,
        fromCallbackValue:
          !effect && parameterBindings(script, callback, 0).some((variable) => read.has(variable)),
      });
    }
  } catch {
    return new Map();
  }
  return result;
}

/**
 * Options a computed() reproduces. `once`, post-flush DOM effects, and sync watchers have timing
 * a computed() does not, so those stay silent.
 */
function plainOptions(options: AnyNode, effect: boolean): boolean {
  options = unwrapTs(options);
  if (!options) return true;
  if (options.type !== "ObjectExpression") return false;
  return options.properties.every((property: AnyNode) => {
    if (property.type !== "Property" || property.computed) return false;
    const key = propertyName(property.key);
    if (key === "flush") return property.value.type === "Literal" && property.value.value === "pre";
    if (key === "onTrack" || key === "onTrigger") return true;
    return !effect && (key === "immediate" || key === "deep");
  });
}

function immediate(options: AnyNode): boolean | undefined {
  options = unwrapTs(options);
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

function onlyAssignment(callback: AnyNode): AnyNode {
  let expression = callback.body;
  if (expression.type === "BlockStatement") {
    if (expression.body.length !== 1 || expression.body[0].type !== "ExpressionStatement")
      return undefined;
    expression = expression.body[0].expression;
  }
  return expression.type === "AssignmentExpression" && expression.operator === "="
    ? expression
    : undefined;
}

/**
 * The local ref the watcher assigns, when that assignment is its only writer: other writes,
 * template writes, or handing the ref itself to other code mean it is not purely derived.
 */
function derivedRef(
  script: IndexedScript,
  left: AnyNode,
  call: AnyNode,
): ScopeVariable | undefined {
  if (left.type !== "MemberExpression" || memberName(left) !== "value" || left.computed) return;
  const object = left.object;
  if (object.type !== "Identifier") return;
  const variable = script.references.get(object)?.resolved;
  const definition = variable?.defs[0];
  if (variable?.defs.length !== 1 || definition?.type !== "Variable") return;
  const declarator = definition.node as AnyNode;
  const init = unwrapTs(declarator.init);
  if (
    constBinding(script, declarator) !== variable ||
    init?.type !== "CallExpression" ||
    !vueApiCall(script, init.callee, REFS) ||
    script.owner(declarator) !== script.owner(call)
  )
    return;
  for (const reference of variable.references) {
    if (reference.init) continue;
    const identifier = reference.identifier;
    if (identifier === object) continue;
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
    if (value?.includes(name) && write.test(value)) return true;
  return false;
}

/** Variables the expression reads, or `undefined` when evaluating it has side effects. */
function readVariables(script: IndexedScript, expression: AnyNode): Set<ScopeVariable> | undefined {
  const read = new Set<ScopeVariable>();
  let pure = true;
  const visit = (node: AnyNode) => {
    if (!pure || !node?.type) return;
    if (SIDE_EFFECT_TYPES.has(node.type)) {
      pure = false;
      return;
    }
    if (node.type === "Identifier") {
      const variable = script.references.get(node)?.resolved;
      if (variable) read.add(variable);
    }
    for (const key of script.visitorKeys[node.type] ?? []) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  };
  visit(expression);
  return pure ? read : undefined;
}

/**
 * The assignment can read the watched value and constants. Reading other state takes a snapshot
 * that a computed() would track independently.
 */
function derivesFromSources(
  script: IndexedScript,
  call: AnyNode,
  callback: AnyNode,
  read: Set<ScopeVariable>,
): boolean {
  const otherParams = [
    ...parameterBindings(script, callback, 1),
    ...parameterBindings(script, callback, 2),
  ];
  if (otherParams.some((variable) => read.has(variable))) return false;
  const sources = readVariables(script, call.arguments[0]);
  const watched = new Set([...(sources ?? []), ...parameterBindings(script, callback, 0)]);
  if (![...read].some((variable) => watched.has(variable))) return false;
  return [...read].every((variable) => {
    if (watched.has(variable)) return true;
    const definition = variable.defs[0];
    if (definition?.type !== "Variable") return false;
    const node: AnyNode = definition.node;
    const init = unwrapTs(node.init);
    return constBinding(script, node) === variable && init?.type === "Literal" && !init.regex;
  });
}

function parameterBindings(
  script: IndexedScript,
  callback: AnyNode,
  index: number,
): ScopeVariable[] {
  const names = new Set(bindingNames(callback.params[index]));
  if (!names.size) return [];
  return (script.scopeManager.acquire(callback)?.variables ?? []).filter((variable) =>
    names.has(variable.name),
  );
}
