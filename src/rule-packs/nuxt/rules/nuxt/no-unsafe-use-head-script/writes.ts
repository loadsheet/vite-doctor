import type { Argument } from "oxc-parser";
import { staticMemberName } from "../../../../../core/internal/request-values.js";
import { nearestFunctionOrProgram, walkScriptLocal } from "../../../../../core/rule-authoring.js";
import {
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import {
  type UnorderedEntries,
  type Value,
  MISSING_VALUE,
  OPAQUE_ENTRIES,
  logicalFallback,
  unwrapValue,
  expressionResults,
  returnedValue,
  staticTruthiness,
} from "./values.js";

export const MAX_ARRAY_LAYOUTS = 16;

const ARRAY_MUTATORS = new Set([
  "push",
  "unshift",
  "pop",
  "shift",
  "splice",
  "fill",
  "copyWithin",
  "reverse",
  "sort",
]);

export type WriteOperation = NodeOf<
  "AssignmentExpression" | "UpdateExpression" | "UnaryExpression" | "CallExpression"
>;

interface PropertyWrite {
  node: WriteOperation;
  key: string | undefined;
  value: Value;
  method?: undefined;
}

/** A mutating method call on an array, such as `list.push(entry)`. */
interface MethodWrite {
  node: NodeOf<"CallExpression">;
  key: string;
  method: string;
  value: Argument[];
}

export type HeadWrite = PropertyWrite | MethodWrite;

export type Change = HeadWrite & { definite: boolean };

export type PropertyChange = PropertyWrite & { definite: boolean };

export function writtenMemberName(node: NodeOf<"MemberExpression">): string | undefined {
  const property = unwrapExpression(node.property, TYPE_AND_PARENS);
  return node.computed && property.type === "Literal" && typeof property.value === "number"
    ? String(property.value)
    : staticMemberName(node);
}

export function arrayIndex(key: string): number | null {
  return /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff ? Number(key) : null;
}

export function arrayPrefix(entries: Value[]): number {
  const index = entries.findIndex((entry) => entry.type === "UnorderedEntries");
  return index < 0 ? entries.length : index;
}

export function arrayMembers(entries: Value[]): Value[] {
  return entries.flatMap((entry) => (entry.type === "UnorderedEntries" ? entry.entries : [entry]));
}

export function unorderedEntries(entries: Value[]): UnorderedEntries {
  return { type: "UnorderedEntries", entries: arrayMembers(entries) };
}

function integerArgument(input: Value | null | undefined): number | undefined {
  const node = unwrapValue(input);
  if (
    node?.type === "Literal" &&
    typeof node.value === "number" &&
    Number.isSafeInteger(node.value)
  )
    return node.value;
  if (
    node?.type === "UnaryExpression" &&
    node.operator === "-" &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number" &&
    Number.isSafeInteger(node.argument.value)
  )
    return -node.argument.value;
  return undefined;
}

export function replayArrayWrite(
  entries: Value[],
  write: HeadWrite,
  isReceiver: (node: Node) => boolean,
  expand: (entry: Value | null) => Value[][],
): Value[] {
  if (write.method !== undefined) return replayArrayCall(entries, write, isReceiver, expand);
  const { key, value } = write;
  const prefix = arrayPrefix(entries);
  const ordered = prefix === entries.length;
  if (key === "length") {
    const length = integerArgument(value);
    if (length === undefined || length < 0) return [OPAQUE_ENTRIES];
    if (ordered && length > entries.length + 256) return [...entries, OPAQUE_ENTRIES];
    if (length <= prefix) return entries.slice(0, length);
    return ordered
      ? [...entries, ...Array<Value>(length - entries.length).fill(MISSING_VALUE)]
      : [...entries.slice(0, prefix), OPAQUE_ENTRIES];
  }
  if (key === undefined) return [OPAQUE_ENTRIES];
  const index = arrayIndex(key);
  if (index === null) return entries;
  if (index < prefix || (ordered && index <= entries.length + 256)) {
    if (index >= entries.length && value === MISSING_VALUE) return entries;
    const result = entries.slice();
    while (result.length < index) result.push(MISSING_VALUE);
    result[index] = value;
    return result;
  }
  return [...entries.slice(0, prefix), unorderedEntries([value])];
}

function replayArrayCall(
  entries: Value[],
  { method, value }: MethodWrite,
  isReceiver: (node: Node) => boolean,
  expand: (entry: Value | null) => Value[][],
): Value[] {
  const expandArguments = (args: Argument[]) =>
    args.flatMap((argument) => {
      const expanded = expand(argument);
      return expanded.length === 1 ? expanded[0] : [OPAQUE_ENTRIES];
    });
  const prefix = arrayPrefix(entries);
  const ordered = prefix === entries.length;
  if (method === "push") return [...entries, ...expandArguments(value)];
  if (method === "unshift") return [...expandArguments(value), ...entries];
  if (method === "reverse") return entries.slice().reverse();
  if (method === "sort") return entries.length > 1 ? [unorderedEntries(entries)] : entries;
  if (method === "pop" || method === "shift") {
    const result = method === "pop" ? entries.slice() : entries.slice().reverse();
    let opaque = false;
    while (result.length > 0) {
      const last = result.pop();
      if (last?.type !== "UnorderedEntries") break;
      opaque = true;
      if (last.entries.some((entry) => entry.type !== "SpreadElement")) break;
    }
    if (opaque) result.push(OPAQUE_ENTRIES);
    return method === "pop" ? result : result.reverse();
  }
  if (method === "splice") {
    if (value.length === 0) return entries;
    const startNode = unwrapExpression(value[0], TYPE_AND_PARENS);
    const atEnd =
      startNode.type === "MemberExpression" &&
      staticMemberName(startNode) === "length" &&
      isReceiver(startNode.object);
    const start = atEnd && ordered ? entries.length : integerArgument(startNode);
    const count = integerArgument(value.at(1));
    if (value.slice(0, 2).some((entry) => entry.type === "SpreadElement")) return [OPAQUE_ENTRIES];
    const inserted = expandArguments(value.slice(2));
    if (atEnd) return [...entries, ...inserted];
    if (start !== undefined && (value.length === 1 || count !== undefined) && ordered) {
      const result = entries.slice();
      if (count === undefined) result.splice(start);
      else result.splice(start, count, ...inserted);
      return result;
    }
    if (start !== undefined && start >= 0 && start <= prefix) {
      if (count !== undefined && start + Math.max(0, count) <= prefix) {
        return [
          ...entries.slice(0, start),
          ...inserted,
          ...entries.slice(start + Math.max(0, count)),
        ];
      }
      if (value.length === 1) return entries.slice(0, start);
      return [...entries.slice(0, start), ...inserted, OPAQUE_ENTRIES];
    }
    return [
      unorderedEntries(count !== undefined && count <= 0 ? [...entries, ...inserted] : inserted),
    ];
  }
  if (method === "fill" || method === "copyWithin") {
    if (value.some((entry) => entry.type === "SpreadElement")) return [OPAQUE_ENTRIES];
    if (method === "fill" && value.length === 0)
      return entries.map((entry) =>
        entry.type === "UnorderedEntries" ? OPAQUE_ENTRIES : MISSING_VALUE,
      );
    const target =
      method === "copyWithin"
        ? (integerArgument(value.at(0)) ?? (value.length === 0 ? 0 : undefined))
        : 0;
    const start = value.length < 2 ? 0 : integerArgument(value[1]);
    const end =
      value.length < 3 ? (ordered ? entries.length : undefined) : integerArgument(value[2]);
    if (
      target !== undefined &&
      start !== undefined &&
      end !== undefined &&
      (ordered ||
        (target >= 0 &&
          start >= 0 &&
          end >= 0 &&
          end <= prefix &&
          target + Math.max(0, end - start) <= prefix))
    ) {
      const result = entries.slice();
      return method === "fill"
        ? result.fill(value[0], start, end)
        : result.copyWithin(target, start, end);
    }
    const firstWrite = method === "fill" ? start : target;
    const unaffected =
      firstWrite !== undefined && firstWrite >= 0 ? Math.min(firstWrite, prefix) : 0;
    if (
      method === "fill" &&
      start !== undefined &&
      start >= 0 &&
      start < prefix &&
      value.length === 2
    )
      return [...entries.slice(0, start), unorderedEntries([value[0]])];
    return [...entries.slice(0, unaffected), OPAQUE_ENTRIES];
  }
  return entries;
}

export function precedingWrites(
  call: Node,
  cache: WeakMap<object, WriteOperation[]>,
): WriteOperation[] {
  let program = call;
  for (let parent = parentOf(call); parent; parent = parentOf(parent)) program = parent;
  let writes = cache.get(program);
  if (!writes) {
    const collected: WriteOperation[] = [];
    walkScriptLocal(program, (node) => {
      if (
        node.type === "AssignmentExpression" ||
        node.type === "UpdateExpression" ||
        (node.type === "UnaryExpression" && node.operator === "delete") ||
        (node.type === "CallExpression" &&
          node.callee.type === "MemberExpression" &&
          ARRAY_MUTATORS.has(staticMemberName(node.callee) ?? ""))
      )
        collected.push(node);
    });
    writes = collected.sort((left, right) => left.end - right.end);
    cache.set(program, writes);
  }
  return writes;
}

export function writeRelation(
  write: Node,
  read: Node,
  call: Node,
  deferred: boolean,
): "definite" | "possible" | undefined {
  const scope = nearestFunctionOrProgram(write);
  let anchor = read;
  if (nearestFunctionOrProgram(read) !== scope && nearestFunctionOrProgram(call) === scope) {
    anchor = call;
  }
  const ancestors = new Set<Node>();
  for (let node: Node | undefined = anchor; node; node = parentOf(node)) {
    ancestors.add(node);
    if (node === scope) break;
    if (nearestFunctionOrProgram(node) === node) anchor = node;
  }
  const setupRead = deferred && scope === nearestFunctionOrProgram(call) && anchor === call;
  if (!scope || !ancestors.has(scope) || (!setupRead && write.end > anchor.start)) return;
  let definite = true;
  if (
    setupRead &&
    write.start >= call.end &&
    ![...ancestors].some(
      (node) => node.type === "TryStatement" && containsNode(node.finalizer, write),
    )
  ) {
    for (
      let child = call, parent = parentOf(child);
      parent;
      child = parent, parent = parentOf(parent)
    ) {
      if (parent.type === "BlockStatement" || parent.type === "Program") {
        for (const statement of parent.body) {
          if (statement.start < child.end || statement.end > write.start) continue;
          const exit = returnedValue(statement, () => true);
          if (
            exit.terminates &&
            (containsNode(parent, write) || statement.type === "ReturnStatement")
          )
            return;
          if (exit.found || exit.terminates) definite = false;
        }
      }
      if (parent === scope) break;
    }
  }
  for (
    let child = write, parent = parentOf(child);
    parent && parent !== scope;
    child = parent, parent = parentOf(parent)
  ) {
    if (ancestors.has(child)) return;
    if (ancestors.has(parent) && (parent.type === "BlockStatement" || parent.type === "Program"))
      break;
    if (parent.type === "TryStatement" && child === parent.finalizer && ancestors.has(parent))
      break;
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      child !== parent.test
    ) {
      if (ancestors.has(parent)) return;
      const truthiness = staticTruthiness(parent.test);
      if (truthiness !== null && child !== (truthiness ? parent.consequent : parent.alternate))
        return;
      definite &&= truthiness !== null;
    } else if (parent.type === "LogicalExpression" && child === parent.right) {
      const fallback = logicalFallback(parent.operator);
      if (!expressionResults(parent.left, (_, kind) => (kind & fallback) !== 0)) return;
      definite &&= !expressionResults(parent.left, (_, kind) => (kind & ~fallback) !== 0);
    } else if (
      [
        "SwitchCase",
        "CatchClause",
        "TryStatement",
        "ForStatement",
        "ForInStatement",
        "ForOfStatement",
        "WhileStatement",
        "DoWhileStatement",
      ].includes(parent.type)
    ) {
      definite = false;
    }
  }
  return definite ? "definite" : "possible";
}

function containsNode(container: Node | null, node: Node): boolean {
  return container ? container.start <= node.start && node.end <= container.end : false;
}
