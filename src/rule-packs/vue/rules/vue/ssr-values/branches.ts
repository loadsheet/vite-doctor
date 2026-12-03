import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { objectProperty } from "./bindings.js";
import { BROWSER_READS, type SsrValue } from "./index.js";
import { FUNCTION_TYPES, isMethodCallback, parentOrImported, unwrap, walk } from "./syntax.js";
import { type PropertyPath } from "./trace.js";

type Primitive = string | number | bigint | boolean | null;

type BranchResult = { values: SsrValue[]; constants?: Primitive[] };

const TRUTHY = 1;

const FALSY = 2;

const NULLISH = 4;

const ANY_TRUTH = TRUTHY | FALSY | NULLISH;

export function projectedBranches(
  node: AnyNode,
  path: PropertyPath,
  trace: (node: AnyNode, path?: PropertyPath) => SsrValue[],
  guardBinding: (node: AnyNode) => AnyNode,
): SsrValue[] {
  type Facts = ReadonlyMap<AnyNode, number>;
  type Select = (value: AnyNode, truth: number, facts: Facts) => BranchResult;
  let budget = 64;

  function branch(value: AnyNode, select: Select): (facts: Facts) => BranchResult {
    const results = new Map<Facts, BranchResult>();
    return (facts) => {
      const cached = results.get(facts);
      if (cached) return cached;
      for (const [previous, result] of results) {
        if (
          previous.size === facts.size &&
          [...facts].every(([binding, truth]) => previous.get(binding) === truth)
        )
          return result;
      }
      const result = evaluate(value, facts, select);
      if (budget >= 0) results.set(facts, result);
      return result;
    };
  }

  function choose(
    test: AnyNode,
    truth: number,
    mask: number,
    facts: Facts,
    yes: (facts: Facts) => BranchResult,
    no: (facts: Facts) => BranchResult,
  ): BranchResult {
    if (!(truth & mask)) return no(facts);
    if (!(truth & ~mask)) return yes(facts);
    const binding = guardBinding(test);
    const { values: yesValues, constants: yesConstants } = yes(
      binding ? new Map(facts).set(binding, truth & mask) : facts,
    );
    const { values: noValues, constants: noConstants } = no(
      binding ? new Map(facts).set(binding, truth & ~mask) : facts,
    );
    const values = [...new Set([...yesValues, ...noValues])];
    if (!yesConstants || !noConstants) return { values };
    const added = noConstants.filter(
      (item) => !yesConstants.some((other) => Object.is(other, item)),
    );
    if (added.length === noConstants.length) values.push(...trace(test));
    return { values, constants: [...yesConstants, ...added] };
  }

  function evaluate(value: AnyNode, facts: Facts, select: Select): BranchResult {
    if (--budget < 0) return { values: [] };
    value = unwrap(value);
    if (value.type === "ConditionalExpression") {
      const yes = branch(value.consequent, select);
      const no = branch(value.alternate, select);
      return evaluate(value.test, facts, (test, truth, branchFacts) =>
        choose(test, truth, TRUTHY, branchFacts, yes, no),
      );
    }
    if (value.type === "LogicalExpression") {
      const takeRight =
        value.operator === "&&" ? TRUTHY : value.operator === "??" ? NULLISH : FALSY | NULLISH;
      const right = branch(value.right, select);
      return evaluate(value.left, facts, (left, truth, branchFacts) =>
        choose(left, truth, takeRight, branchFacts, right, (whenSkipped) =>
          select(left, truth & ~takeRight, whenSkipped),
        ),
      );
    }
    const truth =
      value.type === "ObjectExpression" || value.type === "ArrayExpression"
        ? TRUTHY
        : isPrimitiveLiteral(value)
          ? value.value === null
            ? NULLISH
            : value.value
              ? TRUTHY
              : FALSY
          : (facts.get(guardBinding(value)) ?? ANY_TRUTH);
    return select(value, truth, facts);
  }

  return evaluate(node, new Map(), (value) => {
    let selected = value;
    for (const key of path) {
      selected =
        selected?.type === "ObjectExpression" ? unwrap(objectProperty(selected, key)) : undefined;
    }
    const values = trace(value, path);
    return isPrimitiveLiteral(selected) ? { values, constants: [selected.value] } : { values };
  }).values;
}

function isPrimitiveLiteral(node: AnyNode): boolean {
  return node?.type === "Literal" && !node.regex && node.value !== undefined;
}

/** Whether a browser read cannot throw on the server, because a guard or `try` keeps it there. */
export function survivesServer(node: AnyNode): boolean {
  if (node.type === "MemberExpression") return true;
  let child = node;
  for (
    let parent = parentOrImported(node);
    parent;
    child = parent, parent = parentOrImported(parent)
  ) {
    if (
      (parent.type === "ConditionalExpression" || parent.type === "IfStatement") &&
      parent.test !== child &&
      hasEnvironmentGuard(parent.test)
    )
      return true;
    if (
      parent.type === "LogicalExpression" &&
      parent.right === child &&
      hasEnvironmentGuard(parent.left)
    )
      return true;
    if (parent.type === "TryStatement" && parent.block === child) return true;
    const body =
      parent.type === "BlockStatement" || parent.type === "Program" ? parent.body : undefined;
    if (body) {
      for (const statement of body) {
        if (statement === child) break;
        if (
          statement.type === "IfStatement" &&
          hasEnvironmentGuard(statement.test) &&
          exits(statement.consequent)
        )
          return true;
      }
    }
    if (FUNCTION_TYPES.has(parent.type) && !isMethodCallback(parent)) return false;
  }
  return false;
}

/** Whether an expression tests the runtime: `typeof window`, `import.meta.client`, `isClient`. */
function hasEnvironmentGuard(test: AnyNode): boolean {
  let found = false;
  walk(test, (node) => {
    if (found || FUNCTION_TYPES.has(node.type)) return false;
    if (node.type === "UnaryExpression" && node.operator === "typeof") {
      const argument = unwrap(node.argument);
      const name =
        argument?.type === "Identifier"
          ? argument.name
          : argument?.type === "MemberExpression" && unwrap(argument.object)?.name === "globalThis"
            ? argument.property?.name
            : undefined;
      if (BROWSER_READS.has(name)) found = true;
    }
    if (node.type === "MemberExpression" && !node.computed) {
      const object = unwrap(node.object);
      const property = node.property?.name;
      if (
        (property === "client" || property === "server" || property === "browser") &&
        (object?.type === "MetaProperty" ||
          (object?.type === "Identifier" && object.name === "process"))
      )
        found = true;
    }
    if (node.type === "Identifier" && /^(isClient|isBrowser|isServer|inBrowser)$/.test(node.name))
      found = true;
    return true;
  });
  return found;
}

/** Whether a statement always leaves the block, such as `return` or `throw`. */
function exits(statement: AnyNode): boolean {
  if (statement?.type === "ReturnStatement" || statement?.type === "ThrowStatement") return true;
  if (statement?.type === "BlockStatement") return statement.body.some(exits);
  return false;
}
