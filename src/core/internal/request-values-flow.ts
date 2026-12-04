import {
  isFunctionNode,
  isNode,
  parentOf,
  patternNames,
  propertyIdentifier,
  propertyKey,
  TYPE_AND_PARENS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../ast.js";
import {
  constIdentifierBinding,
  enclosingExpression,
  memoEntry,
  isConstVariableDeclarator,
  nearerBinding,
  PROMISE_METHODS,
  UNKNOWN_VALUE,
  writeScope,
  type FlowSources,
} from "./request-values-bindings.js";
import { setupMemberWrites, memberWriteValue } from "./request-values-setup.js";
import { logicalRightIsSkipped, staticMemberName } from "./request-values.js";
import { scriptNodesOfType } from "./script-index.js";

// The flow itself: walks an expression and asks, for each node, whether it is request data. A local
// variable continues the walk into its initializer; a call continues into the function it names.

const PROJECTION_LIMIT = Symbol("projection work limit");
const PROJECTION_WORK_BUDGET = 50_000;
const DEFAULT_MAX_DEPTH = 2;
/** The keys of a node the flow does not read: the parent link and type annotations. */
const SKIPPED_KEYS: ReadonlySet<string> = new Set(["__doctorParent", "parent", "typeAnnotation"]);

/** Counts one unit of projection work and throws once the budget is spent. */
export function projectionWorkSpender(): () => void {
  let remaining = PROJECTION_WORK_BUDGET;
  return () => {
    if (remaining <= 0) throw PROJECTION_LIMIT;
    remaining--;
  };
}

/** Whether evaluating `value` reads a request source, directly or through local bindings. */
export function flows(
  value: Node | null | undefined,
  sources: FlowSources,
  depth: number,
): boolean {
  const maxDepth = sources.maxDepth ?? DEFAULT_MAX_DEPTH;
  let found = false;
  const visit = (node: Node) => {
    if (!found) step(node);
  };
  const step = (node: Node) => {
    if (sources.tracingProjection) sources.spendProjectionWork?.();
    if (sources.isSkippedOperation?.(node)) return;
    if (node.type === "ImportExpression") return;
    if (!sources.asyncCallBinding && node.type === "CallExpression" && isModuleImport(node)) {
      for (const argument of node.arguments) visit(argument);
      return;
    }
    if (sources.isSource(node)) {
      found = true;
      return;
    }
    if (
      node.type === "Identifier" &&
      depth < maxDepth &&
      localHoldsRequestValue(node, sources, depth) &&
      !isPropertyKey(node)
    ) {
      found = true;
      return;
    }
    if (sources.asyncCallBinding) {
      if (node.type === "NewExpression" && isGlobalPromise(node.callee, sources)) {
        const argument = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
        const executor = asyncFunction(argument, sources);
        const executorDepth = depth + Number(argument !== executor);
        found =
          executor !== null &&
          executorDepth <= maxDepth &&
          executorHoldsRequestValue(executor, sources, executorDepth);
        return;
      }
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
        if (callee.type === "MemberExpression") {
          const method = staticMemberName(callee);
          if (method && PROMISE_METHODS.has(method)) {
            visit(callee.object);
            if (!found && callee.computed) visit(callee.property);
            if (!found) found = promiseCallbackHoldsRequestValue(node, method, sources, depth);
            return;
          }
        }
        const fn = asyncFunction(callee, sources);
        if (fn?.async || isFunctionNode(callee)) {
          if (fn && (callee === fn || depth < maxDepth))
            found = functionResultHoldsRequestValue(fn, sources, depth + Number(callee !== fn));
          for (const argument of node.arguments) visit(argument);
          return;
        }
      }
    }
    if (isFunctionNode(node) && !isInvoked(node) && !isImportContinuation(node)) return;
    if (sources.projectObjectMembers && node.type === "MemberExpression") {
      const projected = projectedRequestValue(node, sources, depth);
      if (projected !== undefined) {
        found = projected;
        return;
      }
    }
    if (node.type === "LogicalExpression") {
      visit(node.left);
      if (!found && !logicalRightIsSkipped(node, sources.programBinding)) visit(node.right);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (SKIPPED_KEYS.has(key)) continue;
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) visit(item);
      } else if (isNode(child)) visit(child);
    }
  };
  if (value) visit(value);
  return found;
}

/** Whether a callback of `.then`, `.catch` or `.finally` returns or throws request data. */
function promiseCallbackHoldsRequestValue(
  call: NodeOf<"CallExpression">,
  method: string,
  sources: FlowSources,
  depth: number,
): boolean {
  const maxDepth = sources.maxDepth ?? DEFAULT_MAX_DEPTH;
  return call.arguments.slice(0, method === "then" ? 2 : 1).some((argument) => {
    const callback = asyncFunction(argument, sources);
    const callbackDepth = depth + Number(unwrapExpression(argument, TYPE_AND_PARENS) !== callback);
    return (
      callback !== null &&
      callbackDepth <= maxDepth &&
      functionResultHoldsRequestValue(callback, sources, callbackDepth, method !== "finally")
    );
  });
}

/** The function `expression` is or names, when the flow follows a call into it. */
function asyncFunction(
  expression: Node | null | undefined,
  sources: FlowSources,
): FunctionNode | null {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  const binding = node?.type === "Identifier" ? sources.asyncCallBinding?.(node) : node;
  const fn = isConstVariableDeclarator(binding)
    ? unwrapExpression(binding.init, TYPE_AND_PARENS)
    : binding;
  return isFunctionNode(fn) ? fn : null;
}

function isGlobalPromise(expression: Node | null | undefined, sources: FlowSources): boolean {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  return (
    node?.type === "Identifier" && node.name === "Promise" && !sources.asyncCallBinding?.(node)
  );
}

/** Whether what `fn` returns or throws, or a request effect it runs, holds request data. */
function functionResultHoldsRequestValue(
  fn: FunctionNode,
  sources: FlowSources,
  depth: number,
  usesReturnValue = true,
): boolean {
  const resultHoldsRequestValue = (value: Node | null | undefined) => {
    if (usesReturnValue) return flows(value, sources, depth);
    const node = unwrapExpression(value, TYPE_AND_PARENS);
    if (node?.type !== "CallExpression") return false;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    return (
      callee.type === "MemberExpression" &&
      staticMemberName(callee) === "reject" &&
      isGlobalPromise(callee.object, sources) &&
      flows(node.arguments.at(0), sources, depth)
    );
  };
  if (
    sources.isRequestEffect &&
    scriptNodesOfType(fn.body, "AssignmentExpression", "UpdateExpression").some(
      (node) =>
        writeScope(node) === fn &&
        !sources.isSkippedOperation?.(node) &&
        sources.isRequestEffect?.(node),
    )
  )
    return true;
  if (fn.body?.type !== "BlockStatement") return resultHoldsRequestValue(fn.body);
  return scriptNodesOfType(fn.body, "ReturnStatement", "ThrowStatement").some(
    (node) =>
      writeScope(node) === fn &&
      !sources.isSkippedOperation?.(node) &&
      (node.type === "ReturnStatement"
        ? resultHoldsRequestValue(node.argument)
        : flows(node.argument, sources, depth)),
  );
}

/** Whether a promise executor throws request data or settles with it through `resolve`/`reject`. */
function executorHoldsRequestValue(fn: FunctionNode, sources: FlowSources, depth: number): boolean {
  return scriptNodesOfType(fn.body, "CallExpression", "ThrowStatement").some((node) => {
    if (sources.isSkippedOperation?.(node)) return false;
    if (node.type === "ThrowStatement")
      return writeScope(node) === fn && flows(node.argument, sources, depth);
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee.type !== "Identifier") return false;
    const binding = sources.asyncCallBinding?.(callee);
    return (
      binding?.type === "Identifier" &&
      fn.params.slice(0, 2).some((parameter) => parameter === binding) &&
      flows(node.arguments.at(0), sources, depth)
    );
  });
}

/** Whether the local `node` refers to, through its declaration, holds request data. */
function localHoldsRequestValue(
  node: NodeOf<"Identifier">,
  sources: FlowSources,
  depth: number,
): boolean {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  let child: Node = node;
  for (let current = parent; current; current = parentOf(current)) {
    if (sources.parameter && isFunctionNode(current)) {
      const index = current.params.findIndex((param) => patternNames(param).includes(node.name));
      if (index >= 0) return sources.parameter(current, index, node);
    }
    const declarator =
      current.type === "Program"
        ? (sources.programBinding?.(current, node.name, node) ?? null)
        : nearerBinding(current, child, node.name);
    if (declarator?.type === "VariableDeclarator")
      return declarator.init ? traceInitializer(declarator.init, sources, depth + 1) : false;
    if (declarator) return false;
    child = current;
  }
  return false;
}

function traceInitializer(init: Node, sources: FlowSources, depth: number): boolean {
  const memo = sources.tracingProjection ? undefined : sources.initializerResults;
  if (!memo) return flows(init, sources, depth);
  const results = memoEntry(memo, init, () => new Map<number, boolean>());
  const previous = results.get(depth);
  if (previous !== undefined) return previous;
  const result = flows(init, sources, depth);
  results.set(depth, result);
  return result;
}

/** Whether `callee` is `then`, `catch` or `finally` called on a dynamic `import()`. */
function isImportPromiseMethod(callee: Node): boolean {
  if (callee.type !== "MemberExpression") return false;
  const method = propertyIdentifier(callee);
  return method !== undefined && PROMISE_METHODS.has(method) && isModuleImport(callee.object);
}

// `import()` resolves to the same module instance for every request.
function isModuleImport(input: Node): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (node.type === "ImportExpression") return true;
  if (node.type !== "CallExpression") return false;
  return isImportPromiseMethod(unwrapExpression(node.callee, TYPE_AND_PARENS));
}

/** Whether `node` is a callback of `import().then(...)`: it runs in the module's own continuation. */
function isImportContinuation(node: Node): boolean {
  const parent = parentOf(enclosingExpression(node));
  if (parent?.type !== "CallExpression") return false;
  if (!parent.arguments.some((argument) => unwrapExpression(argument, TYPE_AND_PARENS) === node))
    return false;
  return isImportPromiseMethod(unwrapExpression(parent.callee, TYPE_AND_PARENS));
}

function isInvoked(node: Node): boolean {
  const parent = parentOf(enclosingExpression(node));
  return (
    parent?.type === "CallExpression" && unwrapExpression(parent.callee, TYPE_AND_PARENS) === node
  );
}

function isPropertyKey(node: NodeOf<"Identifier">): boolean {
  const parent = parentOf(node);
  return parent?.type === "Property" && parent.key === node && !parent.computed;
}

/**
 * The flow of one member read, `object.name`, when `object` is a local object literal: only the
 * value stored under `name`, the writes that may replace it, and what decides those writes. Gives
 * undefined when the object is not one the flow can read.
 */
function projectedRequestValue(
  node: NodeOf<"MemberExpression">,
  sources: FlowSources,
  depth: number,
): boolean | undefined {
  try {
    const selected = projectMember(node, sources, (sources.maxDepth ?? DEFAULT_MAX_DEPTH) - depth);
    if (!selected) return undefined;
    const candidateSources = sources.tracingProjection
      ? sources
      : { ...sources, tracingProjection: true };
    const dependsOnSource = (candidates: Map<Node, number>) => {
      for (const [candidate, steps] of candidates)
        if (flows(candidate, candidateSources, depth + steps)) return true;
      return false;
    };
    if (!selected.uncertain) return dependsOnSource(selected.values);
    if (dependsOnSource(selected.controls) || dependsOnSource(selected.values))
      sources.onUncertainProjection?.();
    return false;
  } catch (error) {
    if (error !== PROJECTION_LIMIT || sources.tracingProjection) throw error;
    sources.onUncertainProjection?.();
    return false;
  }
}

interface MemberProjection {
  /** The expressions the member may hold, with how many local steps away each is. */
  values: Map<Node, number>;
  /** The expressions that decide which of `values` the member holds. */
  controls: Map<Node, number>;
  uncertain: boolean;
}

function projectMember(
  node: NodeOf<"MemberExpression">,
  sources: FlowSources,
  remaining: number,
): MemberProjection | undefined {
  const name = staticMemberName(node);
  if (name === undefined || name === "__proto__" || remaining <= 0) return undefined;
  const select = (
    expression: Node | null | undefined,
    steps: number,
  ): MemberProjection | undefined => {
    const object = unwrapExpression(expression, TYPE_AND_PARENS);
    if (object?.type === "ObjectExpression") {
      sources.spendProjectionWork?.();
      const { value, possibleWrites, controls } = setupMemberWrites(node, object, name, sources);
      const initial = objectMemberInitializer(object, name);
      if (initial === UNKNOWN_VALUE && !possibleWrites.size) return undefined;
      const values = new Map<Node, number>();
      const previous = value ?? (initial === UNKNOWN_VALUE ? object : initial);
      if (previous) values.set(previous, steps);
      for (const write of possibleWrites) {
        const candidate = memberWriteValue(write);
        if (candidate) values.set(candidate, steps);
      }
      return {
        values,
        controls: new Map([...controls].map((control) => [control, steps])),
        uncertain: possibleWrites.size > 0,
      };
    }
    if (steps >= remaining) return undefined;
    if (object?.type === "Identifier") {
      const binding = constIdentifierBinding(object, sources.programBinding);
      if (binding && binding.end <= object.start) return select(binding.init, steps + 1);
    } else if (object?.type === "MemberExpression") {
      const inner = projectMember(object, sources, remaining - steps);
      if (!inner) return undefined;
      const values = new Map<Node, number>();
      const controls = new Map<Node, number>();
      for (const [control, innerSteps] of inner.controls) controls.set(control, steps + innerSteps);
      let uncertain = inner.uncertain;
      for (const [value, innerSteps] of inner.values) {
        const totalSteps = steps + innerSteps;
        const projected = select(value, totalSteps);
        uncertain ||= projected?.uncertain ?? false;
        const candidates = projected?.values ?? new Map([[value, totalSteps]]);
        for (const [candidate, candidateSteps] of candidates)
          values.set(candidate, Math.min(values.get(candidate) ?? Infinity, candidateSteps));
        for (const [control, controlSteps] of projected?.controls ?? [])
          controls.set(control, Math.min(controls.get(control) ?? Infinity, controlSteps));
      }
      return { values, controls, uncertain };
    }
    return undefined;
  };
  return select(node.object, 1);
}

/** What the object literal gives `name`: its value, null when absent, or UNKNOWN_VALUE. */
function objectMemberInitializer(
  object: NodeOf<"ObjectExpression">,
  name: string,
): Node | null | typeof UNKNOWN_VALUE {
  for (const property of object.properties.toReversed()) {
    if (property.type !== "Property") return UNKNOWN_VALUE;
    const key = propertyKey(property.key, property.computed, TYPE_AND_PARENS);
    if (key === undefined || key === "__proto__") return UNKNOWN_VALUE;
    if (key === name) return property.kind === "init" ? property.value : UNKNOWN_VALUE;
  }
  return null;
}
