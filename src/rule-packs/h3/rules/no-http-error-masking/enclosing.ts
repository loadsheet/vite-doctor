import type { Statement } from "oxc-parser";
import {
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { isFunctionNode } from "../shared.js";
import {
  conditionPaths,
  literalNode,
  loopStateKey,
  patternOutcomes,
  switchEntries,
} from "./control-flow.js";
import { outcomes } from "./evaluate.js";
import { synthetic, type Path, type Subject, type Unknown } from "./paths.js";
import { bindingNames, lexicalTDZ } from "./scope.js";

/** What runs before a node: a statement to evaluate, or a step that maps the paths so far. */
type Prefix = Subject | ((path: Path) => Path[]);

function switchCasePrefix(
  switchNode: NodeOf<"SwitchStatement">,
  parent: NodeOf<"SwitchCase">,
  child: Node,
  conditions: Set<string>,
): Prefix {
  const target = switchNode.cases.indexOf(parent);
  const consequent: readonly Node[] = parent.consequent;
  const preceding = consequent.slice(0, consequent.indexOf(child));
  return (path) =>
    switchEntries(switchNode, path, new Map(), conditions).flatMap(({ path: entryPath, entry }) => {
      if (entry < 0 || entry > target || entryPath.outcome !== "normal") return [];
      let paths = [entryPath];
      for (const statement of [
        ...switchNode.cases.slice(entry, target).flatMap((item) => item.consequent),
        ...preceding,
      ]) {
        paths = paths.flatMap((current) =>
          current.outcome === "normal" ? outcomes(statement, current, new Map(), conditions) : [],
        );
      }
      return paths.filter((current) => current.outcome === "normal");
    });
}

function finalizerPrefix(parent: NodeOf<"TryStatement">, conditions: Set<string>): Prefix {
  const protectedTry = { ...parent, finalizer: null };
  return (path) =>
    outcomes(protectedTry, path, new Map(), conditions).map((current) => ({
      ...current,
      outcome: "normal",
      label: undefined,
      value: undefined,
    }));
}

function catchPrefix(
  handler: NodeOf<"CatchClause">,
  protectedBlock: NodeOf<"BlockStatement">,
  conditions: Set<string>,
): Prefix {
  return (path) =>
    outcomes(protectedBlock, path, new Map(), conditions)
      .filter(
        (current) =>
          typeof current.outcome === "number" ||
          current.outcome === "throw" ||
          current.outcome === "server-error",
      )
      .map((current) => {
        const bindings = new Map(current.bindings);
        if (handler.param?.type === "Identifier")
          bindings.set(
            current.resolveBinding(handler.param),
            current.value && "error" in current.value
              ? current.value.error
              : { id: --current.budget.remaining, status: current.outcome },
          );
        return { ...current, outcome: "normal", value: undefined, bindings };
      });
}

/** The `if` with the branch `child` sits in left out, so only the paths that reach that branch stay. */
function ifPrefix(parent: NodeOf<"IfStatement">, child: Node): Prefix {
  const exit = () =>
    synthetic<NodeOf<"ReturnStatement">>({ type: "ReturnStatement", argument: null });
  return synthetic<NodeOf<"IfStatement">>({
    type: "IfStatement",
    test: parent.test,
    // Boundary: a `null` consequent evaluates to an unchanged path, but oxc never gives an `if` one.
    consequent: (child === parent.consequent ? null : exit()) as Statement,
    alternate: child === parent.alternate ? null : exit(),
  });
}

function forEachPrefix(
  parent: NodeOf<"ForInStatement" | "ForOfStatement">,
  conditions: Set<string>,
): Prefix {
  return (path) =>
    outcomes(parent.right, path, new Map(), conditions).flatMap((current) => {
      if (current.outcome !== "normal") return [];
      const right = unwrapExpression(parent.right, TYPE_AND_PARENS);
      const elements =
        parent.type === "ForOfStatement" && current.arrayIteratorElements !== null
          ? (current.arrayIteratorElements ??
            (right.type === "ArrayExpression" ? right.elements : undefined))
          : undefined;
      const target =
        parent.left.type === "VariableDeclaration" ? parent.left.declarations[0].id : parent.left;
      if (
        parent.left.type !== "VariableDeclaration" &&
        bindingNames(target).some((name) => {
          const binding = current.resolveBinding({ name }, target);
          const declaration = parentOf(parentOf(binding));
          return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
        })
      )
        return [];
      const unknown: Unknown = { type: "UnknownExpression" };
      const values: readonly (Subject | null | undefined)[] = elements ?? [unknown];
      return values.flatMap((value) =>
        patternOutcomes(target, value ?? literalNode(undefined), current, conditions, current),
      );
    });
}

function loopPrefix(
  parent: NodeOf<"WhileStatement" | "ForStatement" | "DoWhileStatement">,
  conditions: Set<string>,
): Prefix {
  return (path) => {
    const entry =
      parent.type === "ForStatement" && parent.init
        ? outcomes(parent.init, path, new Map(), conditions)
        : [path];
    const pending = [...entry];
    const entries: Path[] = [];
    const seen = new Set<string>();
    const labels = new Set<string>();
    for (
      let ancestor = parentOf(parent);
      ancestor?.type === "LabeledStatement";
      ancestor = parentOf(ancestor)
    )
      if (ancestor.body === parent || ancestor.body.type === "LabeledStatement")
        labels.add(ancestor.label.name);
    for (let current = pending.pop(); current; current = pending.pop()) {
      if (current.outcome !== "normal") continue;
      const key = loopStateKey(current);
      if (seen.has(key)) continue;
      seen.add(key);
      const test =
        parent.type === "DoWhileStatement" && entries.length === 0
          ? literalNode(true)
          : parent.type === "ForStatement"
            ? (parent.test ?? literalNode(true))
            : parent.test;
      for (const { path: tested, value } of conditionPaths(test, current, new Map(), conditions)) {
        if (tested.outcome !== "normal" || !value) continue;
        entries.push(tested);
        for (const body of outcomes(parent.body, tested, new Map(), conditions)) {
          if (
            body.outcome !== "normal" &&
            !(body.outcome === "continue" && (!body.label || labels.has(body.label)))
          )
            continue;
          pending.push(
            ...outcomes(
              parent.type === "ForStatement" ? parent.update : null,
              { ...body, outcome: "normal", label: undefined },
              new Map(),
              conditions,
            ),
          );
        }
      }
    }
    return entries;
  };
}

/** What `parent` runs before `child`, in the order it runs it. */
function prefixesOf(parent: Node, child: Node, conditions: Set<string>): Prefix[] {
  if (parent.type === "BlockStatement" || parent.type === "Program") {
    const body: readonly Node[] = parent.body;
    const index = body.indexOf(child);
    return index >= 0
      ? [(path) => [{ ...path, uninitialized: lexicalTDZ(parent, path) }], ...body.slice(0, index)]
      : [];
  }
  if (parent.type === "SwitchCase") {
    const switchNode = parentOf(parent);
    return switchNode?.type === "SwitchStatement"
      ? [switchCasePrefix(switchNode, parent, child, conditions)]
      : [];
  }
  if (parent.type === "TryStatement" && child === parent.finalizer)
    return [finalizerPrefix(parent, conditions)];
  if (parent.type === "CatchClause") {
    const protectedTry = parentOf(parent);
    return protectedTry?.type === "TryStatement"
      ? [catchPrefix(parent, protectedTry.block, conditions)]
      : [];
  }
  if (parent.type === "IfStatement") return [ifPrefix(parent, child)];
  if (
    (parent.type === "ForInStatement" || parent.type === "ForOfStatement") &&
    child === parent.body
  )
    return [forEachPrefix(parent, conditions)];
  if (
    (parent.type === "WhileStatement" ||
      parent.type === "ForStatement" ||
      parent.type === "DoWhileStatement") &&
    child === parent.body
  )
    return [loopPrefix(parent, conditions)];
  return [];
}

export function enclosingPaths(
  node: NodeOf<"TryStatement">,
  initial: Path,
  conditions: Set<string>,
): Path[] {
  const prefixes: Prefix[] = [];
  for (
    let child: Node = node, parent = parentOf(child);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    if (isFunctionNode(parent)) break;
    prefixes.unshift(...prefixesOf(parent, child, conditions));
  }
  let paths = [initial];
  for (const statement of prefixes) {
    paths = paths.flatMap((path) =>
      path.outcome !== "normal"
        ? [path]
        : typeof statement === "function"
          ? statement(path)
          : outcomes(statement, path, new Map(), conditions),
    );
  }
  return paths.filter((path) => path.outcome === "normal");
}
