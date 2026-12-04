// Whether code runs only on the client because a guard, such as `import.meta.client`, wraps it.
import type { NuxtProjectInfo } from "../../primitives.js";
import { loadVueCompilerSfc } from "../lazy-parsers.js";
import {
  isFunctionNode,
  isNode,
  type Node,
  parentOf,
  TYPE_AND_PARENS,
  unwrapExpression,
} from "../../ast.js";
import {
  getCalleeName,
  getNodeName,
  hasLocalBinding,
  type Identifier,
  isDescendantOf,
  type MaybeNode,
  bodyStatements,
} from "./scope.js";
import {
  CLIENT_EVENT_CALLEES,
  CLIENT_LIFECYCLE_CALLEES,
  FETCH_INTERCEPTORS,
} from "./framework-calls.js";
import {
  computedSetterInvocations,
  guardAvailabilityCheck,
  isEmptyOnServer,
  isProvenClientWrite,
} from "./server-values.js";
import { isClientOnlyCallback, isClientOnlyNuxtHookCallback } from "./nuxt-hooks.js";
import {
  getFunctionLikeName,
  isClientOnlyComponentOption,
  isOnlyCalledFromClientOnlyContext,
  isTemplateEventHandlerReference,
  propertyKeyName,
} from "./client-context.js";
import { isDeferredCallback, isReturnedComposableFunction } from "./watchers.js";

export type GuardContext = {
  source: string;
  nuxt?: NuxtProjectInfo;
  vueSfc?: boolean;
  initialRender?: boolean;
  availabilityGlobal?: string;
  provenClientFlag?: (test: Node) => boolean;
  /** Project evidence that a `.value` read is falsy during SSR, such as an unset `useState()`. */
  emptyOnServer?: (node: unknown, initialRender?: boolean) => boolean;
};

const sfcGuardFacts = new WeakMap<
  object,
  ReturnType<ReturnType<typeof loadVueCompilerSfc>["parse"]>
>();

export function guardSfc(program: Node | undefined, context: GuardContext) {
  if (!program || !context.vueSfc) return;
  let facts = sfcGuardFacts.get(program);
  if (!facts) {
    facts = loadVueCompilerSfc().parse(context.source, { sourceMap: false });
    sfcGuardFacts.set(program, facts);
  }
  return facts;
}

export function isClientOnlyExecutionContext(
  node: Node,
  context: GuardContext,
  seenCallChain = new Set<string>(),
): boolean {
  const { source } = context;
  const parents = getDoctorParents(node);
  if (hasClientGuard(node, context)) return true;
  if (
    parents.some((parent) => {
      const callee = getCalleeName(parent);
      return (
        !!callee &&
        (CLIENT_LIFECYCLE_CALLEES.has(callee) ||
          CLIENT_EVENT_CALLEES.has(callee) ||
          callee.endsWith(".addEventListener"))
      );
    })
  )
    return true;

  const functionAncestors = parents.filter(isFunctionNode);
  if (!functionAncestors.length) return false;

  return functionAncestors.some((functionAncestor) => {
    if (isClientOnlyNuxtHookCallback(functionAncestor, context.nuxt)) return true;
    if (isClientOnlyCallback(functionAncestor, source)) return true;
    if (isClientOnlyComponentOption(functionAncestor, source, context.nuxt)) return true;
    if (isDeferredCallback(functionAncestor, context)) return true;
    const setter = computedSetterInvocations(functionAncestor, context);
    if (setter)
      return (
        !setter.mayEscape && setter.writes.every((write) => isProvenClientWrite(write, context))
      );
    const propertyName = propertyKeyName(parentOf(functionAncestor));
    if (propertyName && /^on[A-Z]/.test(propertyName) && !FETCH_INTERCEPTORS.has(propertyName))
      return true;
    const name = getFunctionLikeName(functionAncestor);
    return (
      !!name &&
      (isTemplateEventHandlerReference(source, name) ||
        isReturnedComposableFunction(functionAncestor) ||
        isOnlyCalledFromClientOnlyContext(
          name,
          functionAncestor,
          parents.at(-1),
          context,
          seenCallChain,
        ))
    );
  });
}

export function isClientGuardedExecution(
  node: Node,
  context: Pick<GuardContext, "source" | "nuxt" | "vueSfc" | "emptyOnServer">,
  provenClientFlag: NonNullable<GuardContext["provenClientFlag"]>,
): boolean {
  return hasClientGuard(node, { ...context, provenClientFlag });
}

function hasClientGuard(node: Node, context: GuardContext): boolean {
  return (
    getDoctorParents(node).some(
      (parent) =>
        isClientGuardAncestor(parent, node, context) ||
        isShortCircuitedByClientGuard(parent, node, context),
    ) || isAfterServerExit(node, context)
  );
}

export function getDoctorParents(node: unknown): Node[] {
  if (!isNode(node)) return [];
  const parent = parentOf(node);
  const cached = doctorParentChains.get(node);
  if (cached && cached.parent === parent) return cached.parents;

  const parents: Node[] = [];
  const seen = new Set<Node>();
  for (let current = parent; current && !seen.has(current); current = parentOf(current)) {
    seen.add(current);
    parents.push(current);
  }
  doctorParentChains.set(node, { parent, parents });
  return parents;
}

const doctorParentChains = new WeakMap<Node, { parent: Node | undefined; parents: Node[] }>();

export function isClientGuardAncestor(parent: Node, node: Node, context: GuardContext): boolean {
  if (parent.type !== "IfStatement" && parent.type !== "ConditionalExpression") return false;
  if (isDescendantOf(node, parent.consequent)) return isClientGuardTest(parent.test, context);
  return (
    !!parent.alternate &&
    isDescendantOf(node, parent.alternate) &&
    isTruthyOnServer(parent.test, context)
  );
}

export function isShortCircuitedByClientGuard(
  parent: Node,
  node: Node,
  context: GuardContext,
): boolean {
  if (parent.type !== "LogicalExpression") return false;
  if (node !== parent.right && !isDescendantOf(parentOf(node), parent.right)) return false;
  // `import.meta.client && x` and `import.meta.server || x` both evaluate x only on the client.
  if (parent.operator === "||") return isTruthyOnServer(parent.left, context);
  return parent.operator === "&&" && isClientGuardTest(parent.left, context);
}

export function isTruthyOnServer(node: MaybeNode, context: GuardContext): boolean {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (
    !context.initialRender &&
    value?.type === "BinaryExpression" &&
    guardAvailabilityCheck(value, context) === "undefined"
  )
    return true;
  if (value?.type === "UnaryExpression" && value.operator === "!")
    return isEmptyOnServer(value.argument, context);
  if (value?.type === "LogicalExpression" && value.operator === "||")
    return isTruthyOnServer(value.left, context) || isTruthyOnServer(value.right, context);
  const name = getRuntimeFlagName(value);
  return name === "import.meta.server" || name === "process.server";
}

export function getRuntimeFlagName(node: MaybeNode): string | null {
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const object = node.object;
  if (object.type === "MetaProperty")
    return `${object.meta.name}.${object.property.name}.${node.property.name}`;
  if (object.type === "Identifier" && object.name === "process" && hasLocalBinding(object))
    return null;
  return getNodeName(node);
}

export function isBrowserGlobalAvailabilityGuarded(node: Identifier, source: string): boolean {
  const context = { source, availabilityGlobal: node.name };
  return (
    getDoctorParents(node).some(
      (parent) =>
        isClientGuardAncestor(parent, node, context) ||
        isShortCircuitedByClientGuard(parent, node, context),
    ) || isAfterServerExit(node, context)
  );
}

export function isAfterServerExit(node: Node, context: GuardContext): boolean {
  let child = node;
  for (const parent of getDoctorParents(node)) {
    if (isFunctionNode(parent)) return false;
    const body = bodyStatements(parent);
    if (body) {
      const index = body.indexOf(child);
      for (const statement of body.slice(0, Math.max(0, index))) {
        if (
          statement.type === "IfStatement" &&
          alwaysExits(statement.consequent) &&
          isTruthyOnServer(statement.test, context)
        )
          return true;
      }
    }
    child = parent;
  }
  return false;
}

function alwaysExits(statement: Node): boolean {
  if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement") return true;
  return statement.type === "BlockStatement" && statement.body.some(alwaysExits);
}

function isClientGuardTest(node: MaybeNode, context: GuardContext): boolean {
  const test = unwrapExpression(node, TYPE_AND_PARENS);
  if (isEmptyOnServer(test, context)) return true;
  if (context.provenClientFlag) return false;
  if (test?.type === "LogicalExpression") {
    const left = isClientGuardTest(test.left, context);
    const right = isClientGuardTest(test.right, context);
    return test.operator === "&&" ? left || right : test.operator === "||" && left && right;
  }
  const text = context.source.slice(test?.start ?? 0, test?.end ?? 0);
  return /^(?:isBrowser|isClient)(?:\(\))?$/.test(text);
}
