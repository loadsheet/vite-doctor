import type { AnyNode } from "../shared.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { conditionPaths, loopStateKey, patternOutcomes, switchEntries } from "./control-flow.js";
import { outcomes } from "./evaluate.js";
import type { Path } from "./paths.js";
import { bindingNames, isFunction, lexicalTDZ } from "./scope.js";

export function enclosingPaths(node: AnyNode, initial: Path, conditions: Set<string>): Path[] {
  const prefixes: (AnyNode[] | ((path: Path) => Path[]))[] = [];
  for (
    let child = node, parent = parentOf(child);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    if (isFunction(parent)) break;
    if (parent.type === "BlockStatement" || parent.type === "Program") {
      const index = parent.body.indexOf(child);
      if (index >= 0) {
        const block = parent;
        prefixes.unshift(
          (path) => [{ ...path, uninitialized: lexicalTDZ(block, path) }],
          parent.body.slice(0, index),
        );
      }
    } else if (parent.type === "SwitchCase") {
      const switchNode = parentOf(parent);
      const target = switchNode.cases.indexOf(parent);
      const preceding = parent.consequent.slice(0, parent.consequent.indexOf(child));
      prefixes.unshift((path) =>
        switchEntries(switchNode, path, new Map(), conditions).flatMap(
          ({ path: entryPath, entry }) => {
            if (entry < 0 || entry > target || entryPath.outcome !== "normal") return [];
            let paths = [entryPath];
            for (const statement of [
              ...switchNode.cases.slice(entry, target).flatMap((item: AnyNode) => item.consequent),
              ...preceding,
            ]) {
              paths = paths.flatMap((current) =>
                current.outcome === "normal"
                  ? outcomes(statement, current, new Map(), conditions)
                  : [],
              );
            }
            return paths.filter((current) => current.outcome === "normal");
          },
        ),
      );
    } else if (parent.type === "TryStatement" && child === parent.finalizer) {
      const protectedTry = { ...parent, finalizer: null };
      prefixes.unshift((path) =>
        outcomes(protectedTry, path, new Map(), conditions).map((current) => ({
          ...current,
          outcome: "normal",
          label: undefined,
          value: undefined,
        })),
      );
    } else if (parent.type === "CatchClause") {
      const handler = parent;
      const protectedBlock = parentOf(parent).block;
      prefixes.unshift((path) =>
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
          }),
      );
    } else if (parent.type === "IfStatement") {
      prefixes.unshift([
        {
          type: "IfStatement",
          test: parent.test,
          consequent: child === parent.consequent ? null : { type: "ReturnStatement" },
          alternate: child === parent.alternate ? null : { type: "ReturnStatement" },
        } as AnyNode,
      ]);
    } else if (
      (parent.type === "ForInStatement" || parent.type === "ForOfStatement") &&
      child === parent.body
    ) {
      prefixes.unshift((path) =>
        outcomes(parent.right, path, new Map(), conditions).flatMap((current) => {
          if (current.outcome !== "normal") return [];
          const right = unwrapExpression(parent.right, TYPE_AND_PARENS);
          const elements =
            parent.type === "ForOfStatement" && current.arrayIteratorElements !== null
              ? (current.arrayIteratorElements ??
                (right.type === "ArrayExpression" ? right.elements : undefined))
              : undefined;
          const target =
            parent.left.type === "VariableDeclaration"
              ? parent.left.declarations[0].id
              : parent.left;
          if (
            parent.left.type !== "VariableDeclaration" &&
            bindingNames(target).some((name) => {
              const binding = current.resolveBinding({ name } as AnyNode, target);
              const declaration = parentOf(parentOf(binding));
              return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
            })
          )
            return [];
          const values = elements ?? [{ type: "UnknownExpression" }];
          return values.flatMap((value: AnyNode) =>
            patternOutcomes(
              target,
              value ?? { type: "Literal", value: undefined },
              current,
              conditions,
              current,
            ),
          );
        }),
      );
    } else if (
      (parent.type === "WhileStatement" ||
        parent.type === "ForStatement" ||
        parent.type === "DoWhileStatement") &&
      child === parent.body
    ) {
      prefixes.unshift((path) => {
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
          if (ancestor.body === parent || ancestor.body?.type === "LabeledStatement")
            labels.add(ancestor.label.name);
        while (pending.length) {
          const current = pending.pop()!;
          if (current.outcome !== "normal") continue;
          const key = loopStateKey(current);
          if (seen.has(key)) continue;
          seen.add(key);
          const test =
            parent.type === "DoWhileStatement" && entries.length === 0
              ? { type: "Literal", value: true }
              : (parent.test ?? { type: "Literal", value: true });
          for (const { path: tested, value } of conditionPaths(
            test,
            current,
            new Map(),
            conditions,
          )) {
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
                  parent.update,
                  { ...body, outcome: "normal", label: undefined },
                  new Map(),
                  conditions,
                ),
              );
            }
          }
        }
        return entries;
      });
    }
  }
  let paths = [initial];
  for (const statement of prefixes.flat()) {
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
