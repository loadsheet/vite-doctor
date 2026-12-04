import {
  type FunctionNode,
  type Node,
  type NodeOf,
  isFunctionNode,
  isNode,
  propertyIdentifier,
} from "../../../../../core/ast.js";
import { resolveLexicalBinding } from "../../../../../core/internal/request-values.js";
import { patternNames, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { type Branches, type Composable } from "./model.js";
import { unwrap } from "./source.js";

type Guard = "client" | "server" | "mixed" | null;
type GuardReader = (test: Node | null | undefined) => Guard;

function runtimeFlag(node: Node): boolean | undefined {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  const { object } = node;
  const importMeta =
    object.type === "MetaProperty" &&
    object.meta.name === "import" &&
    object.property.name === "meta";
  const globalProcess =
    object.type === "Identifier" && object.name === "process" && !resolveLexicalBinding(object);
  if (!importMeta && !globalProcess) return undefined;
  const name = propertyIdentifier(node);
  if (name === "server") return true;
  if (name === "client" || name === "browser") return false;
  return undefined;
}

export function guardOf(test: Node | null | undefined, args?: Map<Node, boolean>): Guard {
  const node = unwrap(test);
  if (!node) return null;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = guardOf(node.argument, args);
    return inner === "client" ? "server" : inner === "server" ? "client" : inner;
  }
  const value =
    node.type === "Literal" && typeof node.value === "boolean"
      ? node.value
      : args?.size && node.type === "Identifier"
        ? argumentValue(args, node)
        : runtimeFlag(node);
  if (typeof value === "boolean") return value ? "server" : "client";
  return scriptNodesOfType(node, "MemberExpression").some(
    (member) => runtimeFlag(member) !== undefined,
  )
    ? "mixed"
    : null;
}

function argumentValue(args: Map<Node, boolean>, identifier: NodeOf<"Identifier">) {
  const binding = resolveLexicalBinding(identifier);
  return binding ? args.get(binding) : undefined;
}

export function writtenNames(fn: FunctionNode): Set<string> {
  const written = new Set<string>();
  for (const node of scriptNodesOfType(
    fn,
    "AssignmentExpression",
    "UpdateExpression",
    "VariableDeclaration",
    "ForInStatement",
    "ForOfStatement",
  )) {
    if (node.type === "VariableDeclaration") {
      if (node.kind === "var")
        for (const declaration of node.declarations)
          if (declaration.init) for (const name of patternNames(declaration.id)) written.add(name);
      continue;
    }
    const target = node.type === "UpdateExpression" ? node.argument : node.left;
    if (target.type === "VariableDeclaration") {
      if (target.kind === "var")
        for (const declaration of target.declarations)
          for (const name of patternNames(declaration.id)) written.add(name);
    } else {
      for (const name of patternNames(target)) written.add(name);
    }
  }
  return written;
}

export function booleanArguments(
  composable: Composable,
  args: readonly Node[],
): Map<Node, boolean> {
  const known = new Map<Node, boolean>();
  const params = composable.fn.params;
  const first = params.at(0);
  const runtimeParams =
    first?.type === "Identifier" && first.name === "this" ? params.slice(1) : params;
  for (const [index, param] of runtimeParams.entries()) {
    const arg = unwrap(args.at(index));
    if (!arg || arg.type === "SpreadElement") break;
    if (
      param.type === "Identifier" &&
      !composable.written.has(param.name) &&
      arg.type === "Literal" &&
      typeof arg.value === "boolean"
    )
      known.set(param, arg.value);
  }
  return known;
}

/** What `walkServer` visits: a node, a statement or element list, or nothing. */
export type Walkable = Node | readonly unknown[] | null | undefined;

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function withBranch(branches: Branches, node: Node, side: boolean | number[]): Branches {
  return new Map<Node, boolean | number[]>([...branches, [node, side]]);
}

/**
 * Visits nodes that run when the body runs during SSR. Nested functions run later or not at all,
 * and branches behind a client or mixed import.meta guard may not run on the server.
 */
export function walkServer(
  readGuard: GuardReader,
  node: Walkable,
  visit: (node: Node, branches: Branches, certain: boolean) => void,
  branches: Branches = new Map(),
  certain = true,
) {
  if (!node) return;
  if (isList(node)) {
    for (const item of node) {
      const statement = isNode(item) ? item : null;
      walkServer(readGuard, statement, visit, branches, certain);
      const outcomes = completions(statement, readGuard);
      if (!outcomes.has("normal")) return;
      certain &&= outcomes.size === 1;
      if (statement?.type === "SwitchStatement") {
        const continuing = switchPaths(statement, readGuard).continuing;
        if (!continuing.length) return;
        branches = withBranch(branches, statement, continuing);
      }
      if (
        statement?.type === "IfStatement" &&
        !statement.alternate &&
        alwaysExits(statement.consequent)
      ) {
        const guard = readGuard(statement.test);
        if (guard === "mixed") return;
      }
    }
    return;
  }
  if (isFunctionNode(node) || node.type === "ClassBody") return;
  if (node.type.startsWith("TS") && !TS_EXPRESSIONS.has(node.type)) return;
  visit(node, branches, certain);
  const into = (child: Walkable, reachable = certain, path = branches) =>
    walkServer(readGuard, child, visit, path, reachable);
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
    const guard = readGuard(node.test);
    into(node.test);
    if (guard !== "client" && guard !== "mixed")
      into(node.consequent, certain && guard === "server", withBranch(branches, node, true));
    if (guard !== "server" && guard !== "mixed")
      into(node.alternate, certain && guard === "client", withBranch(branches, node, false));
    return;
  }
  if (node.type === "SwitchStatement") {
    into(node.discriminant);
    const { entries } = switchPaths(node, readGuard);
    node.cases.forEach((item, index) => {
      into(item.consequent, false, withBranch(branches, node, entries[index]));
    });
    return;
  }
  if (node.type === "LogicalExpression") {
    const guard = readGuard(node.left);
    into(node.left);
    const rightRuns =
      (node.operator === "&&" && guard === "server") ||
      (node.operator === "||" && guard === "client");
    if (rightRuns || guard === null) into(node.right, certain && rightRuns);
    return;
  }
  if (UNCERTAIN_STATEMENTS.has(node.type)) certain = false;
  for (const key of Object.keys(node)) {
    if (key === "__doctorParent" || key === "parent" || key === "typeAnnotation") continue;
    const value: unknown = Reflect.get(node, key);
    if (isList(value) || isNode(value)) into(value);
  }
}

const TS_EXPRESSIONS: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

/** Possible switch entry labels for each body and for code after the switch. */
function switchPaths(
  node: NodeOf<"SwitchStatement">,
  readGuard: GuardReader,
): { entries: number[][]; continuing: number[] } {
  const entries: number[][] = [];
  const continuing: number[] = node.cases.some((item) => !item.test) ? [] : [-1];
  let active: number[] = [];
  node.cases.forEach((item, index) => {
    active = [...active, index];
    entries.push(active);
    const outcomes = completions(item.consequent, readGuard);
    if (outcomes.has("break")) continuing.push(...active);
    if (!outcomes.has("normal")) active = [];
  });
  return { entries, continuing: [...continuing, ...active] };
}

type Completion = "normal" | "break" | "exit";
const UNCERTAIN_STATEMENTS: ReadonlySet<string> = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
  "TryStatement",
  "LabeledStatement",
]);

/** Possible ways a statement finishes; nested switches consume their own breaks. */
export function completions(node: Walkable, readGuard: GuardReader): Set<Completion> {
  if (!node) return new Set(["normal"]);
  if (isList(node)) {
    const result = new Set<Completion>(["normal"]);
    for (const item of node) {
      if (!result.delete("normal")) break;
      for (const outcome of completions(isNode(item) ? item : null, readGuard)) result.add(outcome);
    }
    return result;
  }
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return new Set(["exit"]);
  if (node.type === "BreakStatement" && !node.label) return new Set(["break"]);
  if (node.type === "BlockStatement") return completions(node.body, readGuard);
  if (node.type === "IfStatement") {
    const guard = readGuard(node.test);
    if (guard === "server") return completions(node.consequent, readGuard);
    if (guard === "client") return completions(node.alternate, readGuard);
    return new Set([
      ...completions(node.consequent, readGuard),
      ...completions(node.alternate, readGuard),
    ]);
  }
  if (node.type === "SwitchStatement") {
    const result = new Set<Completion>();
    if (!node.cases.some((item) => !item.test)) result.add("normal");
    let following = new Set<Completion>(["normal"]);
    for (const item of [...node.cases].reverse()) {
      const outcomes = completions(item.consequent, readGuard);
      if (outcomes.delete("normal")) for (const outcome of following) outcomes.add(outcome);
      following = outcomes;
      for (const outcome of outcomes) result.add(outcome === "break" ? "normal" : outcome);
    }
    return result;
  }
  return UNCERTAIN_STATEMENTS.has(node.type) ? new Set(["normal", "exit"]) : new Set(["normal"]);
}

function alwaysExits(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(alwaysExits);
  if (node.type === "IfStatement")
    return alwaysExits(node.consequent) && alwaysExits(node.alternate);
  return false;
}

/** Whether a key or URL expression evaluates to the same value on every call of the composable. */
