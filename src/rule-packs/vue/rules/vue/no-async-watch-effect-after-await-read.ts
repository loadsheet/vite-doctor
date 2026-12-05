import type { RuleContext } from "../../../../core/index.js";
import {
  fileScriptScope,
  scriptMayName,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  isNode,
  memberName,
  scopeNode,
  scopeProgram,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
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
      CallExpression(node) {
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
  readbacks: WeakSet<Node>;
  /** Parents inside the watchEffect callback being scanned. */
  parents: Map<Node, Node>;
  suspensionAtRead: WeakMap<Node, boolean>;
  loopsResumedAfterAwait: WeakSet<Node>;
  collectingSuspension: boolean;
  conservativeFlow: boolean;
  earliestPossibleSuspension: number;
  /** Start offsets of the watchEffect calls that read reactive state after an await. */
  result: Set<number>;
}

function effectsWithUntrackedReads(ctx: RuleContext): Set<number> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Set();
  try {
    const { visitorKeys, references } = scope;
    const state: ScanState = {
      ctx,
      visitorKeys,
      references,
      readbacks: new WeakSet<Node>(),
      parents: new Map(),
      suspensionAtRead: new WeakMap(),
      loopsResumedAfterAwait: new WeakSet(),
      collectingSuspension: false,
      conservativeFlow: false,
      earliestPossibleSuspension: Infinity,
      result: new Set<number>(),
    };
    visit(state, scopeProgram(scope));
    return state.result;
  } catch {
    // Scope analysis can throw on a script it cannot analyze; nothing is reported for the file.
    return new Set();
  }
}

// Kept apart from vue-api's vueApiCall: it does not see through TypeScript wrappers, accepts
// only `vue` (and `#imports` in Nuxt), and an unbound name matches only as a bare identifier.
function vueFunction(state: ScanState, node: Node | undefined, names: readonly string[]): boolean {
  const namespace = node?.type === "MemberExpression";
  const name = namespace ? memberName(node) : node?.type === "Identifier" ? node.name : undefined;
  const target = namespace ? node.object : node;
  if (target?.type !== "Identifier") return false;
  const variable = state.references.get(target)?.resolved;
  if (!variable) return !namespace && name !== undefined && names.includes(name);
  return variable.defs.some((definition) => {
    if (definition.type !== "ImportBinding") return false;
    const declaration = scopeNode(definition.parent);
    if (
      declaration.type !== "ImportDeclaration" ||
      declaration.importKind === "type" ||
      (declaration.source.value !== "vue" &&
        !(state.ctx.project.framework === "nuxt" && declaration.source.value === "#imports"))
    )
      return false;
    const specifier = scopeNode(definition.node);
    if (namespace)
      return (
        specifier.type === "ImportNamespaceSpecifier" && name !== undefined && names.includes(name)
      );
    return (
      specifier.type === "ImportSpecifier" &&
      specifier.importKind !== "type" &&
      names.includes(
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value,
      )
    );
  });
}

const PLAIN_VALUE_TYPES = new Set([
  "ObjectExpression",
  "ArrayExpression",
  "Literal",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function reactiveRead(state: ScanState, node: Node, parent: Node | undefined): boolean {
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return false;
  if (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  )
    return false;
  const property = memberName(node);
  const variable = state.references.get(node.object)?.resolved;
  if (!variable) return property === "value";
  if (variable.references.some((reference) => reference.isWrite() && !reference.init)) return false;
  let plainValue = false;
  for (const definition of variable.defs) {
    if (definition.type !== "Variable") continue;
    const declarator = scopeNode(definition.node);
    if (declarator.type !== "VariableDeclarator" || declarator.id.type !== "Identifier") continue;
    const initializer = declarator.init;
    if (initializer && PLAIN_VALUE_TYPES.has(initializer.type)) plainValue = true;
    if (initializer?.type !== "CallExpression") continue;
    const firstArgument = initializer.arguments.at(0);
    if (
      vueFunction(state, initializer.callee, ["reactive", "shallowReactive", "defineProps"]) ||
      (vueFunction(state, initializer.callee, ["withDefaults"]) &&
        firstArgument?.type === "CallExpression" &&
        vueFunction(state, firstArgument.callee, ["defineProps"])) ||
      (property === "value" &&
        vueFunction(state, initializer.callee, [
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
}

type ReadState = {
  after: boolean;
  found: boolean;
  continues: boolean;
  breakAfter?: boolean;
  continueAfter?: Map<string | null, boolean>;
};

function mergeContinuations(...transferSets: (Map<string | null, boolean> | undefined)[]) {
  const transfers = new Map<string | null, boolean>();
  for (const transfer of transferSets)
    for (const [label, after] of transfer ?? [])
      transfers.set(label, (transfers.get(label) ?? false) || after);
  return transfers;
}

function loopContinuations(body: ReadState, labels: string[]) {
  const remaining = mergeContinuations(body.continueAfter);
  let after: boolean | undefined;
  for (const label of [null, ...labels]) {
    const transfer = remaining.get(label);
    if (transfer !== undefined) after = (after ?? false) || transfer;
    remaining.delete(label);
  }
  return { after, remaining };
}

/** Folds the scan of the next node into the scan of the sequence it belongs to. */
function absorb(current: ReadState, next: ReadState) {
  current.after = next.after;
  current.found ||= next.found;
  current.continues = next.continues;
  if (next.breakAfter !== undefined) current.breakAfter ||= next.breakAfter;
  current.continueAfter = mergeContinuations(current.continueAfter, next.continueAfter);
}

function scan(
  state: ScanState,
  node: Node | null | undefined,
  after = false,
  parent?: Node,
  labels: string[] = [],
): ReadState {
  const current: ReadState = { after, found: false, continues: true };
  if (!node || isFunctionNode(node)) return current;
  if (node.type === "BlockStatement") return scanBlock(state, node, after);
  if (node.type === "LabeledStatement")
    return scan(state, node.body, after, node, [...labels, node.label.name]);
  if (node.type === "AwaitExpression") {
    const argument = scan(state, node.argument, after, node);
    return { ...argument, after: true };
  }
  if (node.type === "ForStatement" || node.type === "WhileStatement")
    return scanFor(state, node, after, labels);
  if (node.type === "DoWhileStatement") return scanDoWhile(state, node, after, labels);
  if (node.type === "ForOfStatement" || node.type === "ForInStatement")
    return scanForEach(state, node, after, labels);
  if (node.type === "SwitchStatement") return scanSwitch(state, node, after);
  if (node.type === "LogicalExpression") return scanLogical(state, node, after);
  if (node.type === "IfStatement" || node.type === "ConditionalExpression")
    return scanBranch(state, node, after);
  for (const key of state.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    const children: unknown[] = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (!current.continues) break;
      if (isNode(child)) absorb(current, scan(state, child, current.after, node));
    }
  }
  if (state.collectingSuspension) {
    if (node.type === "MemberExpression") state.suspensionAtRead.set(node, current.after);
  } else if (
    current.after &&
    reactiveRead(state, node, parent) &&
    !state.readbacks.has(node) &&
    !readBefore(state, node)
  )
    current.found = true;
  if (
    node.type === "ReturnStatement" ||
    node.type === "ThrowStatement" ||
    node.type === "BreakStatement" ||
    node.type === "ContinueStatement"
  )
    current.continues = false;
  if (node.type === "BreakStatement") current.breakAfter = current.after;
  if (node.type === "ContinueStatement")
    current.continueAfter = new Map([[node.label?.name ?? null, current.after]]);
  return current;
}

function scanBlock(state: ScanState, node: NodeOf<"BlockStatement">, after: boolean): ReadState {
  const current: ReadState = { after, found: false, continues: true };
  let previous: Node | undefined;
  for (const statement of node.body) {
    if (!current.continues) break;
    const write = previous?.type === "ExpressionStatement" ? previous.expression : undefined;
    if (
      !state.collectingSuspension &&
      current.after &&
      write?.type === "AssignmentExpression" &&
      write.operator === "="
    ) {
      const read = immediateReadback(statement);
      if (read?.type === "MemberExpression" && write.left.type === "MemberExpression") {
        const binding = state.references.get(read.object)?.resolved;
        const property = memberName(read);
        if (
          binding &&
          binding === state.references.get(write.left.object)?.resolved &&
          property !== undefined &&
          property === memberName(write.left)
        )
          state.readbacks.add(read);
      }
    }
    absorb(current, scan(state, statement, current.after, node));
    previous = statement;
  }
  return current;
}

function conditionIsFalse(node: Node | null | undefined): boolean {
  return node?.type === "SequenceExpression"
    ? conditionIsFalse(node.expressions.at(-1))
    : node?.type === "Literal" && !node.value;
}

function scanFor(
  state: ScanState,
  node: NodeOf<"ForStatement" | "WhileStatement">,
  after: boolean,
  labels: string[],
): ReadState {
  // `while` has neither an initializer nor an update.
  const initializer = scan(state, node.type === "ForStatement" ? node.init : null, after, node);
  const condition = scan(state, node.test, initializer.after, node);
  if (state.collectingSuspension && conditionIsFalse(node.test)) return condition;
  const body = scan(state, node.body, condition.after, node);
  const continuation = loopContinuations(body, labels);
  const updateAfter = (body.continues && body.after) || (continuation.after ?? false);
  const update =
    body.continues || continuation.after !== undefined
      ? scan(state, node.type === "ForStatement" ? node.update : null, updateAfter, node)
      : body;
  if (state.collectingSuspension) {
    const resumes = (body.continues || continuation.after !== undefined) && update.after;
    if (resumes) state.loopsResumedAfterAwait.add(node);
    return {
      after: condition.after || resumes || (body.breakAfter ?? false),
      found: false,
      continues: true,
      continueAfter: continuation.remaining,
    };
  }
  return {
    after: condition.after || body.after || update.after,
    found: initializer.found || condition.found || body.found || update.found,
    continues: true,
    continueAfter: continuation.remaining,
  };
}

function scanDoWhile(
  state: ScanState,
  node: NodeOf<"DoWhileStatement">,
  after: boolean,
  labels: string[],
): ReadState {
  const body = scan(state, node.body, after, node);
  const continuation = loopContinuations(body, labels);
  const reachesTest = body.continues || continuation.after !== undefined;
  const condition = reachesTest
    ? scan(state, node.test, (body.continues && body.after) || (continuation.after ?? false), node)
    : body;
  if (state.collectingSuspension) {
    if (reachesTest && condition.after && !conditionIsFalse(node.test))
      state.loopsResumedAfterAwait.add(node);
    return {
      after: (reachesTest && condition.after) || (body.breakAfter ?? false),
      found: false,
      continues: reachesTest || body.breakAfter !== undefined,
      continueAfter: continuation.remaining,
    };
  }
  return {
    after: condition.after,
    found: body.found || condition.found,
    continues: true,
    continueAfter: continuation.remaining,
  };
}

function scanForEach(
  state: ScanState,
  node: NodeOf<"ForOfStatement" | "ForInStatement">,
  after: boolean,
  labels: string[],
): ReadState {
  const iterable = scan(state, node.right, after, node);
  const entryAfter =
    iterable.after ||
    (state.collectingSuspension && !!(node.type === "ForOfStatement" && node.await));
  const binding = scan(state, node.left, entryAfter, node);
  const body = scan(state, node.body, binding.after, node);
  const continuation = loopContinuations(body, labels);
  if (state.collectingSuspension) {
    const resumes = (body.continues && body.after) || (continuation.after ?? false);
    if (resumes) state.loopsResumedAfterAwait.add(node);
    return {
      after: entryAfter || resumes || (body.breakAfter ?? false),
      found: false,
      continues: true,
      continueAfter: continuation.remaining,
    };
  }
  return {
    after: iterable.after || binding.after || body.after,
    found: iterable.found || binding.found || body.found,
    continues: true,
    continueAfter: continuation.remaining,
  };
}

function scanSwitch(state: ScanState, node: NodeOf<"SwitchStatement">, after: boolean): ReadState {
  const discriminant = scan(state, node.discriminant, after, node);
  let selectionAfter = discriminant.after;
  let found = discriminant.found;
  const selectorPrefixes = node.cases.map((branch) => {
    const test = scan(state, branch.test, selectionAfter, branch);
    selectionAfter = test.after;
    found ||= test.found;
    return selectionAfter;
  });
  let fallthrough = false;
  let afterSwitch = selectionAfter;
  let continueAfter = new Map<string | null, boolean>();
  for (const [index, branch] of node.cases.entries()) {
    const selected: ReadState = {
      after: fallthrough || (branch.test ? selectorPrefixes[index] : selectionAfter),
      found: false,
      continues: true,
    };
    for (const statement of branch.consequent) {
      if (!selected.continues) break;
      absorb(selected, scan(state, statement, selected.after, branch));
    }
    found ||= selected.found;
    afterSwitch ||= selected.breakAfter ?? false;
    continueAfter = mergeContinuations(continueAfter, selected.continueAfter);
    fallthrough = selected.continues && selected.after;
  }
  return { after: afterSwitch || fallthrough, found, continues: true, continueAfter };
}

function scanLogical(
  state: ScanState,
  node: NodeOf<"LogicalExpression">,
  after: boolean,
): ReadState {
  const left = scan(state, node.left, after, node);
  if (node.left.type === "Literal") {
    const value = node.left.value;
    const entersRight =
      node.operator === "&&" ? Boolean(value) : node.operator === "||" ? !value : value == null;
    if (!entersRight) return left;
  }
  const right = scan(state, node.right, left.after, node);
  return { ...right, after: left.after || right.after, found: left.found || right.found };
}

function scanBranch(
  state: ScanState,
  node: NodeOf<"IfStatement" | "ConditionalExpression">,
  after: boolean,
): ReadState {
  const condition = scan(state, node.test, after, node);
  if (node.test.type === "Literal" && typeof node.test.value === "boolean") {
    const branch = scan(
      state,
      node.test.value ? node.consequent : node.alternate,
      condition.after,
      node,
    );
    return { ...branch, found: condition.found || branch.found };
  }
  const consequent = scan(state, node.consequent, condition.after, node);
  const alternate = scan(state, node.alternate, condition.after, node);
  return {
    after: (consequent.continues && consequent.after) || (alternate.continues && alternate.after),
    found: condition.found || consequent.found || alternate.found,
    continues: consequent.continues || alternate.continues,
    breakAfter:
      consequent.breakAfter === true ? true : (alternate.breakAfter ?? consequent.breakAfter),
    continueAfter: mergeContinuations(consequent.continueAfter, alternate.continueAfter),
  };
}

function visit(state: ScanState, node: Node) {
  if (node.type === "CallExpression" && vueFunction(state, node.callee, ["watchEffect"])) {
    const callback = node.arguments.at(0);
    if (isFunctionNode(callback) && callback.async) {
      state.parents = new Map();
      state.conservativeFlow = false;
      state.earliestPossibleSuspension = Infinity;
      indexParents(state, callback.body);
      if (state.earliestPossibleSuspension !== Infinity) {
        state.collectingSuspension = true;
        scan(state, callback.body);
        state.collectingSuspension = false;
        if (scan(state, callback.body).found) state.result.add(node.start);
      }
    }
  }
  for (const key of state.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) visit(state, child);
    } else if (isNode(value)) visit(state, value);
  }
}

function immediateReadback(statement: Node): Node | null | undefined {
  let expression =
    statement.type === "VariableDeclaration"
      ? statement.declarations.at(0)?.init
      : statement.type === "ExpressionStatement"
        ? statement.expression
        : undefined;
  if (
    expression?.type === "AssignmentExpression" &&
    expression.operator === "=" &&
    (expression.left.type === "Identifier" ||
      (expression.left.type === "MemberExpression" &&
        expression.left.object.type === "Identifier" &&
        memberName(expression.left) !== undefined))
  )
    expression = expression.right;
  if (expression?.type !== "CallExpression") return expression;
  const { callee } = expression;
  if (
    callee.type === "Identifier" ||
    (callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      memberName(callee) !== undefined)
  )
    return expression.arguments.at(0);
  return undefined;
}

function indexParents(state: ScanState, node: Node | null | undefined) {
  if (!node || isFunctionNode(node)) return;
  if (node.type === "TryStatement" || (node.type === "BreakStatement" && node.label))
    state.conservativeFlow = true;
  if (node.type === "AwaitExpression")
    state.earliestPossibleSuspension = Math.min(
      state.earliestPossibleSuspension,
      node.argument.end,
    );
  if (node.type === "ForOfStatement" && node.await)
    state.earliestPossibleSuspension = Math.min(state.earliestPossibleSuspension, node.right.end);
  for (const key of state.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    for (const child of Array.isArray(value) ? value : [value]) {
      if (!isNode(child)) continue;
      state.parents.set(child, node);
      indexParents(state, child);
    }
  }
}

function sameRead(state: ScanState, node: Node, read: NodeOf<"MemberExpression">): boolean {
  if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return false;
  if (read.object.type !== "Identifier" || memberName(node) !== memberName(read)) return false;
  const variable = state.references.get(read.object)?.resolved;
  return variable
    ? state.references.get(node.object)?.resolved === variable
    : !state.references.get(node.object)?.resolved && node.object.name === read.object.name;
}

// `if (!ready.value) { await until(ready); if (!ready.value) ... }`: the test read `ready.value`
// on every path to the second read, so the effect already tracks it.
function readBefore(state: ScanState, read: Node): boolean {
  if (read.type !== "MemberExpression" || memberName(read) === undefined) return false;
  const reads = (node: Node | null | undefined): boolean =>
    !!node && readsOnEveryPath(state, node, read);
  let tracked = false;
  for (
    let child: Node = read, current = state.parents.get(read);
    current;
    child = current, current = state.parents.get(current)
  ) {
    if (
      (current.type === "IfStatement" || current.type === "ConditionalExpression") &&
      child !== current.test &&
      reads(current.test)
    )
      tracked = true;
    if (current.type === "LogicalExpression" && child === current.right && reads(current.left))
      tracked = true;
    if (
      current.type === "BlockStatement" ||
      (current.type === "SwitchCase" && child !== current.test)
    ) {
      for (const statement of current.type === "SwitchCase" ? current.consequent : current.body) {
        if (statement === child) break;
        if (reads(statement)) {
          tracked = true;
          break;
        }
      }
    }
    if (
      state.loopsResumedAfterAwait.has(current) ||
      (state.conservativeFlow &&
        (current.type === "ForStatement" ||
          current.type === "ForOfStatement" ||
          current.type === "ForInStatement" ||
          current.type === "WhileStatement" ||
          current.type === "DoWhileStatement"))
    )
      tracked = false;
  }
  return tracked;
}

function readsOnEveryPath(state: ScanState, node: Node, read: NodeOf<"MemberExpression">): boolean {
  if (sameRead(state, node, read))
    return (
      state.suspensionAtRead.get(node) === false &&
      (!state.conservativeFlow || node.end <= state.earliestPossibleSuspension) &&
      reactiveRead(state, node, state.parents.get(node))
    );
  // Only the part of a branch or loop that always runs counts.
  const always =
    node.type === "IfStatement" ||
    node.type === "ConditionalExpression" ||
    node.type === "WhileStatement"
      ? node.test
      : node.type === "LogicalExpression"
        ? node.left
        : node.type === "SwitchStatement"
          ? node.discriminant
          : undefined;
  if (always) return readsOnEveryPath(state, always, read);
  if (node.type === "AssignmentExpression")
    return (
      readsOnEveryPath(state, node.left, read) ||
      (!["&&=", "||=", "??="].includes(node.operator) && readsOnEveryPath(state, node.right, read))
    );
  if (
    ![
      "ArrayExpression",
      "AwaitExpression",
      "BinaryExpression",
      "BlockStatement",
      "CallExpression",
      "ExpressionStatement",
      "MemberExpression",
      "NewExpression",
      "ObjectExpression",
      "Property",
      "SequenceExpression",
      "SpreadElement",
      "TemplateLiteral",
      "UnaryExpression",
      "UpdateExpression",
      "VariableDeclaration",
      "VariableDeclarator",
      "TSAsExpression",
      "TSNonNullExpression",
      "TSSatisfiesExpression",
      "TSTypeAssertion",
    ].includes(node.type)
  )
    return false;
  for (const property of state.visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, property);
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child) && readsOnEveryPath(state, child, read)) return true;
  }
  return false;
}
