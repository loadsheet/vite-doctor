import type { AnyNode } from "../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../core/index.js";
import {
  fileScriptScope,
  scriptMayName,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import { createRule, namePattern, report } from "./shared.js";

const WATCH_EFFECT_NAMES = namePattern(["watchEffect"]);

export const noAsyncWatchEffectAfterAwaitRead = createRule({
  meta: {
    id: "vue/watch/no-async-watcheffect-after-await-read",
    title: "Do not read watchEffect dependencies after await",
    category: "watchers",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/watchers.html#watcheffect",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, WATCH_EFFECT_NAMES)) return;
    let effects: Set<number> | undefined;
    return {
      CallExpression(node: AnyNode) {
        if (!(effects ??= effectsWithUntrackedReads(ctx)).has(node.start)) return;
        report(
          ctx,
          node,
          "vue/watch/no-async-watcheffect-after-await-read",
          "warn",
          "watchers",
          "watchEffect only tracks dependencies read before the first await.",
          "Read dependencies before awaiting or use watch() with an explicit source.",
        );
      },
    };
  },
});

interface ScanState {
  ctx: RuleContext;
  visitorKeys: ScriptScope["visitorKeys"];
  references: ScriptScope["references"];
  /** Member reads that only read back what the same block just wrote, so they are not untracked. */
  readbacks: WeakSet<object>;
  /** Start offsets of the watchEffect calls that read reactive state after an await. */
  result: Set<number>;
}

function effectsWithUntrackedReads(ctx: RuleContext): Set<number> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Set();
  try {
    const { ast, visitorKeys, references } = scope;
    const state: ScanState = {
      ctx,
      visitorKeys,
      references,
      readbacks: new WeakSet<object>(),
      result: new Set<number>(),
    };
    const vueFunction = (node: AnyNode, names: string[]): boolean => {
      const namespace = node?.type === "MemberExpression";
      const name = namespace
        ? node.computed
          ? node.property.value
          : node.property.name
        : node?.name;
      const target = namespace ? node.object : node;
      if (target?.type !== "Identifier") return false;
      const variable = state.references.get(target)?.resolved;
      if (!variable) return !namespace && names.includes(name);
      return variable.defs.some((definition) => {
        if (
          definition.type !== "ImportBinding" ||
          definition.parent.type !== "ImportDeclaration" ||
          definition.parent.importKind === "type" ||
          (definition.parent.source.value !== "vue" &&
            !(
              state.ctx.project.framework === "nuxt" &&
              definition.parent.source.value === "#imports"
            ))
        )
          return false;
        return namespace
          ? definition.node.type === "ImportNamespaceSpecifier" && names.includes(name)
          : definition.node.type === "ImportSpecifier" &&
              definition.node.importKind !== "type" &&
              names.includes(
                definition.node.imported.type === "Identifier"
                  ? definition.node.imported.name
                  : String(definition.node.imported.value),
              );
      });
    };
    const reactiveRead = (node: AnyNode, parent: AnyNode): boolean => {
      if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return false;
      if (
        (parent?.type === "AssignmentExpression" &&
          parent.left === node &&
          parent.operator === "=") ||
        (parent?.type === "UnaryExpression" && parent.operator === "delete")
      )
        return false;
      const property = node.computed ? node.property.value : node.property.name;
      const variable = state.references.get(node.object)?.resolved;
      if (!variable) return property === "value";
      if (variable.references.some((reference) => reference.isWrite() && !reference.init))
        return false;
      let plainValue = false;
      for (const definition of variable.defs) {
        if (definition.type !== "Variable" || definition.node.id.type !== "Identifier") continue;
        const initializer = definition.node.init;
        if (
          [
            "ObjectExpression",
            "ArrayExpression",
            "Literal",
            "FunctionExpression",
            "ArrowFunctionExpression",
          ].includes(initializer?.type ?? "")
        )
          plainValue = true;
        if (initializer?.type !== "CallExpression") continue;
        if (
          vueFunction(initializer.callee, ["reactive", "shallowReactive", "defineProps"]) ||
          (vueFunction(initializer.callee, ["withDefaults"]) &&
            initializer.arguments[0]?.type === "CallExpression" &&
            vueFunction(initializer.arguments[0].callee, ["defineProps"])) ||
          (property === "value" &&
            vueFunction(initializer.callee, [
              "ref",
              "shallowRef",
              "computed",
              "customRef",
              "useTemplateRef",
            ]))
        )
          return true;
      }
      return property === "value" && !plainValue;
    };
    type ReadState = {
      after: boolean;
      found: boolean;
      continues: boolean;
      breakAfter?: boolean;
      continueAfter?: Map<string | null, boolean>;
    };
    const mergeContinuations = (...transferSets: ReadState["continueAfter"][]) => {
      const transfers = new Map<string | null, boolean>();
      for (const transfer of transferSets)
        for (const [label, after] of transfer ?? [])
          transfers.set(label, (transfers.get(label) ?? false) || after);
      return transfers;
    };
    const loopContinuations = (body: ReadState, labels: string[]) => {
      const remaining = mergeContinuations(body.continueAfter);
      let after: boolean | undefined;
      for (const label of [null, ...labels]) {
        if (remaining.has(label)) after = (after ?? false) || remaining.get(label)!;
        remaining.delete(label);
      }
      return { after, remaining };
    };
    const scan = (
      node: AnyNode,
      after = false,
      parent?: AnyNode,
      labels: string[] = [],
    ): ReadState => {
      const current: ReadState = { after, found: false, continues: true };
      if (
        !node?.type ||
        ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
      )
        return current;
      if (node.type === "BlockStatement") {
        let previous: AnyNode;
        for (const statement of node.body) {
          if (!current.continues) break;
          const write = previous?.expression;
          if (current.after && write?.type === "AssignmentExpression" && write.operator === "=") {
            const read = immediateReadback(statement);
            if (read?.type === "MemberExpression" && write.left.type === "MemberExpression") {
              const binding = state.references.get(read.object)?.resolved;
              const property = staticProperty(read);
              if (
                binding &&
                binding === state.references.get(write.left.object)?.resolved &&
                property !== undefined &&
                property === staticProperty(write.left)
              )
                state.readbacks.add(read);
            }
          }
          const next = scan(statement, current.after, node);
          current.after = next.after;
          current.found ||= next.found;
          current.continues = next.continues;
          current.breakAfter ||= next.breakAfter;
          current.continueAfter = mergeContinuations(current.continueAfter, next.continueAfter);
          previous = statement;
        }
        return current;
      }
      if (node.type === "LabeledStatement")
        return scan(node.body, after, node, [...labels, node.label.name]);
      if (node.type === "AwaitExpression") {
        const argument = scan(node.argument, after, node);
        return { ...argument, after: true };
      }
      if (node.type === "ForStatement" || node.type === "WhileStatement") {
        const initializer = scan(node.init, after, node);
        const condition = scan(node.test, initializer.after, node);
        const body = scan(node.body, condition.after, node);
        const continuation = loopContinuations(body, labels);
        const updateAfter = (body.continues && body.after) || (continuation.after ?? false);
        const update =
          body.continues || continuation.after !== undefined
            ? scan(node.update, updateAfter, node)
            : body;
        return {
          after: condition.after || body.after || update.after,
          found: initializer.found || condition.found || body.found || update.found,
          continues: true,
          continueAfter: continuation.remaining,
        };
      }
      if (node.type === "DoWhileStatement") {
        const body = scan(node.body, after, node);
        const continuation = loopContinuations(body, labels);
        const condition =
          body.continues || continuation.after !== undefined
            ? scan(node.test, (body.continues && body.after) || (continuation.after ?? false), node)
            : body;
        return {
          after: condition.after,
          found: body.found || condition.found,
          continues: true,
          continueAfter: continuation.remaining,
        };
      }
      if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
        const iterable = scan(node.right, after, node);
        const binding = scan(node.left, iterable.after, node);
        const body = scan(node.body, binding.after, node);
        return {
          after: iterable.after || binding.after || body.after,
          found: iterable.found || binding.found || body.found,
          continues: true,
          continueAfter: loopContinuations(body, labels).remaining,
        };
      }
      if (node.type === "SwitchStatement") {
        const discriminant = scan(node.discriminant, after, node);
        let fallthrough = false;
        let afterSwitch = discriminant.after;
        let found = discriminant.found;
        let continueAfter = new Map<string | null, boolean>();
        for (const branch of node.cases) {
          const selected = scan(branch, discriminant.after || fallthrough, node);
          found ||= selected.found;
          afterSwitch ||= selected.breakAfter ?? false;
          continueAfter = mergeContinuations(continueAfter, selected.continueAfter);
          fallthrough = selected.continues && selected.after;
        }
        return { after: afterSwitch || fallthrough, found, continues: true, continueAfter };
      }
      if (node.type === "LogicalExpression") {
        const left = scan(node.left, after, node);
        if (node.left.type === "Literal") {
          const value = node.left.value;
          const entersRight =
            node.operator === "&&"
              ? Boolean(value)
              : node.operator === "||"
                ? !value
                : value == null;
          if (!entersRight) return left;
        }
        const right = scan(node.right, left.after, node);
        return { ...right, after: left.after || right.after, found: left.found || right.found };
      }
      if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
        const condition = scan(node.test, after, node);
        if (node.test.type === "Literal" && typeof node.test.value === "boolean") {
          const branch = scan(
            node.test.value ? node.consequent : node.alternate,
            condition.after,
            node,
          );
          return { ...branch, found: condition.found || branch.found };
        }
        const consequent = scan(node.consequent, condition.after, node);
        const alternate = scan(node.alternate, condition.after, node);
        return {
          after:
            (consequent.continues && consequent.after) || (alternate.continues && alternate.after),
          found: condition.found || consequent.found || alternate.found,
          continues: consequent.continues || alternate.continues,
          breakAfter: consequent.breakAfter || alternate.breakAfter,
          continueAfter: mergeContinuations(consequent.continueAfter, alternate.continueAfter),
        };
      }
      for (const key of state.visitorKeys[node.type] ?? []) {
        const children = Array.isArray(node[key]) ? node[key] : [node[key]];
        for (const child of children) {
          if (!current.continues) break;
          const next = scan(child, current.after, node);
          current.after = next.after;
          current.found ||= next.found;
          current.continues = next.continues;
          current.breakAfter ||= next.breakAfter;
          current.continueAfter = mergeContinuations(current.continueAfter, next.continueAfter);
        }
      }
      if (current.after && reactiveRead(node, parent) && !state.readbacks.has(node))
        current.found = true;
      if (
        ["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"].includes(
          node.type,
        )
      )
        current.continues = false;
      if (node.type === "BreakStatement") current.breakAfter = current.after;
      if (node.type === "ContinueStatement")
        current.continueAfter = new Map([[node.label?.name ?? null, current.after]]);
      return current;
    };
    const visit = (node: AnyNode) => {
      if (!node?.type) return;
      if (node.type === "CallExpression" && vueFunction(node.callee, ["watchEffect"])) {
        const callback = node.arguments[0];
        if (callback?.async && callback.body && scan(callback.body).found)
          state.result.add(node.range[0]);
      }
      for (const key of state.visitorKeys[node.type] ?? []) {
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      }
    };
    visit(ast);
    return state.result;
  } catch {
    return new Set();
  }
}

function staticProperty(node: AnyNode): string | undefined {
  const property = node.computed ? node.property.value : node.property.name;
  return typeof property === "string" ? property : undefined;
}

function immediateReadback(statement: AnyNode): AnyNode {
  let expression =
    statement.type === "VariableDeclaration"
      ? statement.declarations[0]?.init
      : statement.expression;
  if (
    expression?.type === "AssignmentExpression" &&
    expression.operator === "=" &&
    (expression.left.type === "Identifier" ||
      (expression.left.type === "MemberExpression" &&
        expression.left.object.type === "Identifier" &&
        staticProperty(expression.left) !== undefined))
  )
    expression = expression.right;
  if (expression?.type !== "CallExpression") return expression;
  const { callee } = expression;
  if (
    callee.type === "Identifier" ||
    (callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      staticProperty(callee) !== undefined)
  )
    return expression.arguments[0];
}
