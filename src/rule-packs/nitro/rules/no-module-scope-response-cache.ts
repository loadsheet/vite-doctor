import type {
  ArrowFunctionExpression,
  BindingIdentifier,
  Function as FunctionNode,
  IfStatement,
  Program,
  ReturnStatement,
  Statement,
  VariableDeclarator,
} from "oxc-parser";
import { fileTextScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { createRule, nearestFunctionOrProgram, report, walkScriptLocal } from "./shared.js";
import { isFunction } from "./nitro-handlers.js";
import { isNitroRuntimeFile } from "./server-layout.js";
import {
  isNode,
  parentOf,
  propertyIdentifier,
  propertyName,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const RULE_ID = "nitro/cache/no-module-scope-response-cache";
const WRAPPERS: ReadonlySet<string> = TYPE_PARENS_CHAIN;
const RELATIONAL = new Set(["<", "<=", ">", ">="]);
const CLOCK_CALLS = new Set(["Date.now", "performance.now"]);

type FunctionLike = FunctionNode | ArrowFunctionExpression;
type Identifier = NodeOf<"Identifier">;
type Loop = NodeOf<
  "ForStatement" | "ForOfStatement" | "ForInStatement" | "WhileStatement" | "DoWhileStatement"
>;

interface CacheBinding {
  name: string;
  kind: "variable" | "map";
  id: BindingIdentifier;
  reads: boolean;
  writes: boolean;
  expires: boolean;
}

export const noModuleScopeResponseCache = createRule({
  meta: {
    id: RULE_ID,
    title: "Review module-scope response caches",
    category: "cache",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/docs/cache",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    if (!/\b(?:Date|performance)\.now\b|\.getTime\b/.test(ctx.file.text)) return;
    if (!isNitroRuntimeFile(ctx)) return;
    return {
      Program(program) {
        const bindings = cacheBindings(program);
        if (!bindings.size) return;
        const helpers = cacheHelpers(program);
        let references: Map<number, ScopeReference> | undefined;
        const scopeReferences = () =>
          (references ??= new Map(
            Array.from(
              fileTextScope(ctx)?.references.values() ?? [],
              (reference) => [reference.identifier.range[0], reference] as const,
            ),
          ));
        walkScriptLocal(program, (node: Node) => {
          if (node.type !== "Identifier") return;
          const binding = bindings.get(node.name);
          if (!binding || node === binding.id) return;
          const owner: Node | null = nearestFunctionOrProgram(node);
          if (!isFunction(owner) || !resolvesToModuleBinding(node, node.name)) return;
          const access = bindingAccess(node, binding, helpers);
          binding.reads ||= access.reads;
          // Filling the cache from async code is what makes it a response cache rather than,
          // say, a synchronous rate-limit window.
          binding.writes ||= access.writes && isAsyncCode(owner);
          binding.expires ||=
            access.expires ||
            comparesWithClock(owner, (item) => cachedEntryOf(item, [node])) ||
            (access.reads && ageControlsReuse(owner, node, binding, scopeReferences));
        });
        for (const binding of bindings.values()) {
          if (!binding.reads || !binding.writes || !binding.expires) continue;
          report(
            ctx,
            binding.id,
            RULE_ID,
            "warn",
            "cache",
            `${binding.name} is a hand-rolled TTL cache at module scope. Each server instance or isolate keeps its own copy outside Nitro's cache storage and invalidation controls.`,
            "Keep credentials and other sensitive values in memory. Consider defineCachedFunction() only when the value is safe to serialize to Nitro cache storage and a fixed maxAge fits its lifetime. Preserve per-value expiry and explicit invalidation where the code relies on them. If you migrate, include every input that varies the response in getKey, including user or tenant when applicable.",
          );
        }
      },
    };
  },
});

function cacheBindings(program: Program) {
  const bindings = new Map<string, CacheBinding>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const kind = isNew(declarator.init, "Map")
        ? "map"
        : declaration.kind === "const"
          ? null
          : "variable";
      if (!kind) continue;
      bindings.set(declarator.id.name, {
        name: declarator.id.name,
        kind,
        id: declarator.id,
        reads: false,
        writes: false,
        expires: false,
      });
    }
  }
  return bindings;
}

interface CacheHelper {
  reads: Set<number>;
  writes: Set<number>;
  expires: Set<number>;
}

// Caches often go through small read/write helpers that take the Map as a parameter.
function cacheHelpers(program: Program) {
  const helpers = new Map<string, CacheHelper>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    const named = namedFunction(declaration);
    if (!named) continue;
    const { name, fn } = named;
    const helper: CacheHelper = { reads: new Set(), writes: new Set(), expires: new Set() };
    fn.params.forEach((param, index) => {
      if (param.type !== "Identifier") return;
      const references: Identifier[] = [];
      walkScriptLocal(fn.body, (node: Node) => {
        if (
          node.type === "Identifier" &&
          node.name === param.name &&
          isValueReference(node) &&
          resolvesToBinding(node, param.name, fn)
        )
          references.push(node);
      });
      for (const reference of references) {
        const method = mapMethod(reference);
        if (method === "get" || method === "has") helper.reads.add(index);
        if (method === "set") helper.writes.add(index);
      }
      if (references.length && comparesWithClock(fn, (node) => cachedEntryOf(node, references)))
        helper.expires.add(index);
    });
    if (helper.reads.size || helper.writes.size) helpers.set(name, helper);
  }
  return helpers;
}

/** `function name() {}` or `const name = () => {}` as the only declarator. */
function namedFunction(declaration: Node | null): { name: string; fn: FunctionLike } | undefined {
  if (declaration?.type === "FunctionDeclaration")
    return declaration.id ? { name: declaration.id.name, fn: declaration } : undefined;
  if (declaration?.type !== "VariableDeclaration" || declaration.declarations.length !== 1)
    return undefined;
  const declarator = declaration.declarations.at(0);
  const fn = unwrapExpression(declarator?.init, TYPE_PARENS_CHAIN);
  return isFunction(fn) && declarator?.id.type === "Identifier"
    ? { name: declarator.id.name, fn }
    : undefined;
}

function bindingAccess(node: Identifier, binding: CacheBinding, helpers: Map<string, CacheHelper>) {
  const access = { reads: false, writes: false, expires: false };
  const parent = parentOf(node);
  if (binding.kind === "variable") {
    if (parent?.type === "AssignmentExpression" && parent.left === node) access.writes = true;
    else access.reads = isValueReference(node);
    return access;
  }
  const method = mapMethod(node);
  if (method === "get" || method === "has") access.reads = true;
  if (method === "set") access.writes = true;
  if (parent?.type === "CallExpression" && parent.callee.type === "Identifier") {
    const helper = helpers.get(parent.callee.name);
    const index = parent.arguments.findIndex((argument) => argument === node);
    if (helper && index >= 0) {
      access.reads = helper.reads.has(index);
      access.writes = helper.writes.has(index);
      access.expires = helper.expires.has(index);
    }
  }
  return access;
}

// The function, or a function it is nested in, is async or a promise continuation.
function isAsyncCode(fn: Node) {
  for (let current: Node | undefined = fn; current; current = parentOf(current)) {
    if (!isFunction(current)) continue;
    if (current.async) return true;
    const call = parentOf(current);
    if (call?.type !== "CallExpression") continue;
    const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
    const fnNode = current;
    if (
      callee.type === "MemberExpression" &&
      call.arguments.some((argument) => argument === fnNode) &&
      ["then", "catch", "finally"].includes(propertyIdentifier(callee) ?? "")
    )
      return true;
  }
  return false;
}

function mapMethod(node: Node) {
  const member = parentOf(node);
  if (member?.type !== "MemberExpression" || member.object !== node || member.computed) return null;
  const call = parentOf(member);
  if (call?.type !== "CallExpression" || call.callee !== member) return null;
  return member.property.name;
}

// The entry read from the cache, such as `cached` in `const cached = cache.get(key)`.
function cachedEntryOf(node: Node, references: Node[]) {
  if (references.includes(node)) return true;
  if (node.type !== "Identifier") return false;
  return references.some((reference) => {
    const call = parentOf(parentOf(reference));
    const declarator = parentOf(call);
    return (
      declarator?.type === "VariableDeclarator" &&
      unwrapExpression(declarator.init, TYPE_PARENS_CHAIN) === call &&
      declarator.id.type === "Identifier" &&
      declarator.id.name === node.name &&
      resolvesToBinding(node, node.name, nearestFunctionOrProgram(declarator), declarator)
    );
  });
}

// A relational comparison between a clock reading and a value derived from the cache, such as
// `cached.expiresAt > Date.now()`, in the function that owns the cache access.
function comparesWithClock(fn: FunctionLike, isCacheValue: (node: Node) => boolean) {
  return clockComparisons(fn).expirySides.some((side) =>
    mentions(side, (node) => isCacheValue(node) && readsEntryField(node)),
  );
}

// `entry.expiresAt`, not `lastCall` or `hits.get(ip)`: the expiry is a field of the cached entry.
function readsEntryField(node: Node): boolean {
  let current = node;
  for (
    let parent = parentOf(current);
    parent && WRAPPERS.has(parent.type);
    parent = parentOf(current)
  )
    current = parent;
  const member = parentOf(current);
  if (member?.type !== "MemberExpression" || member.object !== current) return false;
  const name = propertyIdentifier(member);
  const call = parentOf(member);
  if (
    name === "get" &&
    (call?.type === "CallExpression" || call?.type === "NewExpression") &&
    call.callee === member
  )
    return readsEntryField(call);
  return !["get", "has", "size"].includes(name ?? "");
}

interface ClockComparisons {
  expirySides: Node[];
  ages: { comparison: NodeOf<"BinaryExpression">; timestamp: Node; freshWhenTrue: boolean }[];
}

const comparisonsByFunction = new WeakMap<FunctionLike, ClockComparisons>();

function clockComparisons(fn: FunctionLike): ClockComparisons {
  const cached = comparisonsByFunction.get(fn);
  if (cached) return cached;
  const found: ClockComparisons = { expirySides: [], ages: [] };
  const clocks = clockLocals(fn);
  walkFunctionBody(fn.body, (node) => {
    if (node.type !== "BinaryExpression" || !RELATIONAL.has(node.operator)) return;
    const leftClock = readsClock(node.left, clocks);
    if (!leftClock && !readsClock(node.right, clocks)) return;
    const clockSide = unwrapExpression(leftClock ? node.left : node.right, TYPE_PARENS_CHAIN);
    found.expirySides.push(leftClock ? node.right : node.left);
    if (
      clockSide.type === "BinaryExpression" &&
      clockSide.operator === "-" &&
      readsClock(clockSide.left, clocks) &&
      !readsClock(clockSide.right, clocks)
    ) {
      found.ages.push({
        comparison: node,
        timestamp: unwrapExpression(clockSide.right, TYPE_PARENS_CHAIN),
        freshWhenTrue: (leftClock ? ["<", "<="] : [">", ">="]).includes(node.operator),
      });
    }
  });
  comparisonsByFunction.set(fn, found);
  return found;
}

type ScopeReferences = () => Map<number, ScopeReference>;

function ageControlsReuse(
  fn: FunctionLike,
  reference: Identifier,
  binding: CacheBinding,
  scopeReferences: ScopeReferences,
) {
  if (binding.kind === "map" && mapMethod(reference) !== "get") return false;
  return clockComparisons(fn).ages.some(({ comparison, timestamp, freshWhenTrue }) => {
    const timestampField = fieldOf(timestamp);
    if (!timestampField || !cachedEntryOf(timestampField.object, [reference])) return false;
    const paths = freshnessPaths(comparison, freshWhenTrue);
    if (!paths) return false;
    const payload = unwrapExpression(straightLineReturn(paths.hit)?.argument, TYPE_PARENS_CHAIN);
    const field = fieldOf(payload);
    const returnedEntry = field?.object;
    if (!field || field.name === timestampField.name || returnedEntry?.type !== "Identifier")
      return false;
    if (
      binding.kind === "map"
        ? !cachedEntryOf(returnedEntry, [reference])
        : returnedEntry.name !== binding.name ||
          !resolvesToModuleBinding(returnedEntry, binding.name)
    )
      return false;
    const lookup = parentOf(parentOf(reference));
    const key =
      binding.kind === "map" && lookup?.type === "CallExpression" ? lookup.arguments.at(0) : null;
    return refreshesPayload(
      fn,
      paths.refresh,
      binding,
      (writeKey) => sameKey(fn, key, writeKey, paths.guard, scopeReferences),
      field.name,
      paths.mustReturn,
    );
  });
}

/** `entry.field` without a computed key: the field name and the unwrapped object. */
function fieldOf(node: Node | null | undefined) {
  if (node?.type !== "MemberExpression" || node.computed) return undefined;
  return { name: node.property.name, object: unwrapExpression(node.object, TYPE_PARENS_CHAIN) };
}

function freshnessPaths(
  comparison: Node,
  freshWhenTrue: boolean,
): { guard: IfStatement; hit: Statement[]; refresh: Statement[]; mustReturn: boolean } | null {
  let current = comparison;
  for (let parent = parentOf(current); parent; parent = parentOf(current)) {
    if (parent.type === "IfStatement" && parent.test === current) {
      const branch = branchStatements(parent.consequent);
      const block = parentOf(parent);
      const other: Statement[] = parent.alternate
        ? branchStatements(parent.alternate)
        : block?.type === "BlockStatement"
          ? block.body.slice(block.body.indexOf(parent) + 1)
          : [];
      return {
        guard: parent,
        hit: freshWhenTrue ? branch : other,
        refresh: freshWhenTrue ? other : branch,
        mustReturn: !freshWhenTrue && !parent.alternate,
      };
    }
    if (parent.type === "UnaryExpression" && parent.operator === "!") {
      freshWhenTrue = !freshWhenTrue;
    } else if (
      !WRAPPERS.has(parent.type) &&
      !(parent.type === "LogicalExpression" && parent.operator === (freshWhenTrue ? "&&" : "||"))
    )
      break;
    current = parent;
  }
  return null;
}

function branchStatements(branch: Statement): Statement[] {
  return branch.type === "BlockStatement" ? branch.body : [branch];
}

function isStraightLine(statement: Statement) {
  return (
    statement.type === "VariableDeclaration" ||
    (statement.type === "ExpressionStatement" &&
      unwrapExpression(statement.expression, TYPE_PARENS_CHAIN).type === "CallExpression")
  );
}

function straightLineReturn(statements: Statement[]): ReturnStatement | null {
  for (const statement of statements) {
    if (statement.type === "ReturnStatement") return statement;
    if (!isStraightLine(statement)) break;
  }
  return null;
}

function refreshesPayload(
  fn: FunctionLike,
  statements: Statement[],
  binding: CacheBinding,
  matchesKey: (writeKey: Node | undefined) => boolean,
  field: string,
  mustReturn: boolean,
) {
  const locals: VariableDeclarator[] = [];
  for (const [index, statement] of statements.entries()) {
    if (statement.type === "VariableDeclaration") {
      if (statement.kind === "const") locals.push(...statement.declarations);
      continue;
    }
    const write =
      statement.type === "ExpressionStatement"
        ? unwrapExpression(statement.expression, TYPE_PARENS_CHAIN)
        : null;
    // Other writes cannot pass the checks below: a `new` call has no `set` method parent, and a
    // binary or logical `left` is never a plain assignment, so only these two shapes are read.
    const target =
      binding.kind === "map"
        ? write?.type === "CallExpression"
          ? memberObject(unwrapExpression(write.callee, TYPE_PARENS_CHAIN))
          : undefined
        : write?.type === "AssignmentExpression"
          ? write.left
          : undefined;
    if (
      target?.type !== "Identifier" ||
      target.name !== binding.name ||
      !resolvesToModuleBinding(target, binding.name)
    ) {
      if (isStraightLine(statement)) continue;
      return false;
    }
    let entry: Node | undefined;
    if (write?.type === "CallExpression") {
      if (mapMethod(target) === "set" && matchesKey(write.arguments.at(0)))
        entry = unwrapExpression(write.arguments.at(1), TYPE_PARENS_CHAIN);
    } else if (write?.type === "AssignmentExpression" && write.operator === "=") {
      entry = unwrapExpression(write.right, TYPE_PARENS_CHAIN);
    }
    if (entry?.type !== "ObjectExpression") return false;
    const property = entry.properties.findLast(
      (item) => item.type === "SpreadElement" || item.computed || propertyName(item) === field,
    );
    const stored =
      property?.type === "Property" && !property.computed
        ? unwrapExpression(property.value, TYPE_PARENS_CHAIN)
        : null;
    const value =
      stored?.type === "Identifier"
        ? unwrapExpression(
            locals.findLast(
              (local) =>
                local.id.type === "Identifier" &&
                local.id.name === stored.name &&
                resolvesToBinding(stored, stored.name, fn, local),
            )?.init,
            TYPE_PARENS_CHAIN,
          )
        : stored;
    return (
      value?.type === "AwaitExpression" &&
      unwrapExpression(value.argument, TYPE_PARENS_CHAIN).type === "CallExpression" &&
      (!mustReturn || straightLineReturn(statements.slice(index + 1)) !== null)
    );
  }
  return false;
}

function memberObject(node: Node | null | undefined) {
  return node?.type === "MemberExpression" ? node.object : undefined;
}

function sameKey(
  fn: FunctionLike,
  read: Node | null | undefined,
  write: Node | undefined,
  guard: IfStatement,
  scopeReferences: ScopeReferences,
) {
  const first = unwrapExpression(read, TYPE_PARENS_CHAIN);
  const second = unwrapExpression(write, TYPE_PARENS_CHAIN);
  if (
    read &&
    write &&
    first?.type === "Identifier" &&
    second?.type === "Identifier" &&
    first.name === second.name
  ) {
    const references = scopeReferences();
    const variable = references.get(first.start)?.resolved;
    if (!variable || variable !== references.get(second.start)?.resolved) return false;
    if (variable.defs.some((definition) => definition.type === "ImportBinding")) return false;
    const writes = variable.references.filter((reference) => reference.isWrite());
    if (!writes.length) return true;
    if (hasInterveningLoopKeyWrite(fn, read, write, guard, writes)) return false;
    const definition = variable.defs.at(0);
    if (
      variable.defs.length === 1 &&
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      writes.every((reference) => reference.init)
    )
      return true;
    return (
      variable.scope.variableScope.block.range[0] === fn.start &&
      writesBeforeLookup(fn, read, write, writes)
    );
  }
  return first?.type === "Literal" && second?.type === "Literal" && first.value === second.value;
}

function hasInterveningLoopKeyWrite(
  fn: FunctionLike,
  read: Node,
  write: Node,
  guard: IfStatement,
  writes: ScopeReference[],
) {
  const declaration = parentOf(parentOf(parentOf(read)));
  const block = parentOf(declaration);
  const guardAndRefreshFollowLookup =
    declaration?.type === "VariableDeclaration" &&
    block?.type === "BlockStatement" &&
    declaration.end <= guard.start &&
    declaration.end <= write.start &&
    Math.max(guard.end, write.end) <= block.end;
  const loops = new Set<Loop>();
  for (const access of [read, write]) {
    for (let node = parentOf(access); node && node !== fn; node = parentOf(node)) {
      if (isLoop(node)) loops.add(node);
    }
  }
  return [...loops].some((loop) => {
    if (guardAndRefreshFollowLookup && loop.body.start <= block.start && block.end <= loop.body.end)
      return false;
    const init = loop.type === "ForStatement" ? loop.init : null;
    const bothInBody =
      loop.body.start <= Math.min(read.start, write.start) &&
      Math.max(read.end, write.end) <= loop.body.end;
    return writes.some(
      ({
        identifier: {
          range: [start, end],
        },
      }) => {
        if (init && bothInBody && init.start <= start && end <= init.end) return false;
        return loop.start <= start && end <= loop.end;
      },
    );
  });
}

function isLoop(node: Node): node is Loop {
  switch (node.type) {
    case "ForStatement":
    case "ForOfStatement":
    case "ForInStatement":
    case "WhileStatement":
    case "DoWhileStatement":
      return true;
    default:
      return false;
  }
}

function writesBeforeLookup(fn: FunctionLike, read: Node, write: Node, writes: ScopeReference[]) {
  const declarator = parentOf(parentOf(read));
  const declaration = parentOf(declarator);
  const lookupBlock = parentOf(declaration);
  if (
    declarator?.type !== "VariableDeclarator" ||
    declaration?.type !== "VariableDeclaration" ||
    lookupBlock?.type !== "BlockStatement" ||
    write.start < declaration.end ||
    write.end > lookupBlock.end
  )
    return false;

  const prefixes: [number, number][] = [[declaration.start, declarator.start]];
  for (
    let statement: Node | undefined = declaration;
    statement && statement !== fn;
    statement = parentOf(statement)
  ) {
    const block = parentOf(statement);
    if (block?.type === "BlockStatement") prefixes.push([block.start, statement.start]);
  }
  return writes.every(
    (reference) =>
      reference.from.variableScope.block.range[0] === fn.start &&
      prefixes.some(
        ([start, end]) =>
          start <= reference.identifier.range[0] && reference.identifier.range[1] <= end,
      ),
  );
}

/** Visits every node under `node` without entering the functions it declares. */
function walkFunctionBody(node: unknown, visit: (node: Node) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkFunctionBody(child, visit);
    return;
  }
  if (isNode(node)) {
    visit(node);
    if (isFunction(node)) return;
  }
  // The parent link is non-enumerable, so `Object.entries` only yields children.
  for (const value of Object.values(node)) walkFunctionBody(value, visit);
}

function clockLocals(fn: FunctionLike) {
  const names = new Set<string>();
  walkFunctionBody(fn.body, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      nearestFunctionOrProgram(node) === fn &&
      readsClock(node.init, names)
    )
      names.add(node.id.name);
  });
  return names;
}

function readsClock(node: Node | null | undefined, locals: Set<string>) {
  return mentions(node, (item) => {
    if (item.type === "Identifier" && locals.has(item.name) && isValueReference(item)) return true;
    if (item.type !== "CallExpression") return false;
    const callee = unwrapExpression(item.callee, TYPE_PARENS_CHAIN);
    if (CLOCK_CALLS.has(calleePath(callee))) return true;
    return (
      callee.type === "MemberExpression" &&
      calleePath(callee) === "getTime" &&
      isNew(callee.object, "Date")
    );
  });
}

function mentions(node: Node | null | undefined, predicate: (node: Node) => boolean) {
  let found = false;
  walkScriptLocal(node, (item: Node) => {
    if (!found && predicate(item)) found = true;
  });
  return found;
}

function resolvesToModuleBinding(node: Node, name: string) {
  return resolvesToBinding(node, name, null);
}

// `node` refers to the `name` bound by `owner` (a function's parameter), or by the module when
// `owner` is null, rather than to a nearer declaration.
function resolvesToBinding(
  node: Node,
  name: string,
  owner: Node | null,
  expectedDeclarator?: Node,
) {
  for (let current = parentOf(node); current; current = parentOf(current)) {
    if (current === owner || current.type === "Program") return true;
    if (isFunction(current)) {
      if (current.type === "FunctionExpression" && current.id?.name === name) return false;
      if (current.params.some((param) => bindsName(param, name))) return false;
      if (declaresVar(current.body, name)) return false;
    } else {
      if (current.type === "CatchClause" && bindsName(current.param, name)) return false;
      if (
        lexicalStatements(current).some(
          (statement) =>
            declaresLexical(statement, name) && !containsNode(statement, expectedDeclarator),
        )
      )
        return false;
    }
  }
  return false;
}

/** The statements of a block or loop head whose lexical declarations scope to it. */
function lexicalStatements(node: Node): readonly (Node | null)[] {
  switch (node.type) {
    case "BlockStatement":
    case "StaticBlock":
      return node.body;
    case "SwitchCase":
      return node.consequent;
    case "ForStatement":
      return [node.init];
    case "ForOfStatement":
    case "ForInStatement":
      return [node.left];
    default:
      return [];
  }
}

function containsNode(root: Node | null, target?: Node): boolean {
  if (!target || !root) return false;
  return containsValue(root, target);
}

function containsValue(value: unknown, target: Node): boolean {
  if (value === target) return true;
  if (!value || typeof value !== "object") return false;
  // The parent link is non-enumerable, so `Object.values` only yields children.
  return Object.values(value).some((child: unknown) => containsValue(child, target));
}

function declaresLexical(statement: Node | null, name: string): boolean {
  if (!statement) return false;
  if (statement.type === "VariableDeclaration")
    return statement.declarations.some((item) => bindsName(item.id, name));
  return (
    (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
    statement.id?.name === name
  );
}

function declaresVar(body: Node | null, name: string) {
  let found = false;
  walkScriptLocal(body, (node: Node) => {
    if (found || node.type !== "VariableDeclaration" || node.kind !== "var") return;
    if (nearestFunctionOrProgram(node) !== parentOf(body)) return;
    found = node.declarations.some((item) => bindsName(item.id, name));
  });
  return found;
}

function bindsName(pattern: Node | null, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "AssignmentPattern") return bindsName(pattern.left, name);
  if (pattern.type === "RestElement") return bindsName(pattern.argument, name);
  if (pattern.type === "ArrayPattern")
    return pattern.elements.some((item) => bindsName(item, name));
  if (pattern.type === "ObjectPattern")
    return pattern.properties.some((item) =>
      bindsName(item.type === "RestElement" ? item.argument : item.value, name),
    );
  if (pattern.type === "TSParameterProperty") return bindsName(pattern.parameter, name);
  return false;
}

// Unlike prefer-route-method-suffix's copy, a declarator id is no reference and a computed key is.
function isValueReference(node: Node) {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
    return false;
  return !(parent?.type === "VariableDeclarator" && parent.id === node);
}

/** `now` for `now()`, `Date.now` for `Date.now()`, `getTime` for `x.y.getTime()`. */
function calleePath(node: Node): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed)
    return node.object.type === "Identifier"
      ? `${node.object.name}.${node.property.name}`
      : node.property.name;
  return "";
}

function isNew(node: Node | null | undefined, name: string) {
  const value = unwrapExpression(node, TYPE_PARENS_CHAIN);
  return (
    value?.type === "NewExpression" &&
    value.callee.type === "Identifier" &&
    value.callee.name === name
  );
}
