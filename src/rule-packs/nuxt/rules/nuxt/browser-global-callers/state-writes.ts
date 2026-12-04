import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../../core/index.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import {
  isFunctionNode,
  parentOf,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { ssrCallSite } from "./call-sites.js";
import { autoImportNames, importedNames, importMatcher } from "./module-links.js";
import {
  callerNuxt,
  parsedSource,
  type Source,
  sourceRoot,
  type Trace,
  type Use,
} from "./sources.js";
import { isFalsyLiteral, type SharedState, stateSourceFiles } from "./state.js";
import {
  declares,
  destructured,
  isReference,
  localEvidence,
  propertyName,
  staticMemberName,
  walk,
} from "./syntax.js";
import { valueUses } from "./uses.js";

export function onlyClientWrites(
  ctx: RuleContext,
  state: SharedState,
  field: string | null,
  initialRender: boolean,
): boolean {
  const { composable } = state;
  const refs = bindingReferences(state.source.program, state.binding, composable?.fn);
  if (!refs.every((ref) => clientWritesOnly(ctx, state, state.source, ref, field, initialRender)))
    return false;
  if (!composable) return true;
  const calls = composableCalls(ctx, state.source, composable.name);
  if (!calls) return false;
  return calls.every(({ source, id }) => {
    if (id.type === "ObjectPattern") {
      const local = destructured(id, composable.key);
      return (
        !local ||
        bindingReferences(source.program, local).every((ref) =>
          clientWritesOnly(ctx, state, source, ref, field, initialRender),
        )
      );
    }
    return bindingReferences(source.program, id).every((ref) => {
      const member = parentOf(ref);
      if (member?.type !== "MemberExpression" || member.object !== ref) return false;
      const name = staticMemberName(member);
      if (!name) return false;
      return (
        name !== composable.key ||
        clientWritesOnly(ctx, state, source, member, field, initialRender)
      );
    });
  });
}

function bindingReferences(
  program: Program,
  binding: NodeOf<"Identifier">,
  scope: Node | null | undefined = program,
): Node[] {
  const evidence = localEvidence(program);
  const refs: Node[] = [];
  walk(scope, (node) => {
    if (node.type !== "Identifier" || node === binding || node.name !== binding.name) return;
    if (isReference(node) && evidence.binding(node)?.node === binding) refs.push(node);
  });
  return refs;
}

/** A composable call and the `const` name or `{ key }` pattern it initializes. */
type ComposableCall = {
  source: Source;
  call: NodeOf<"CallExpression">;
  id: NodeOf<"Identifier"> | NodeOf<"ObjectPattern">;
};

/** Calls of the composable, each the initializer of a `const` the caller reads it through. */
function composableCalls(
  ctx: RuleContext,
  definition: Source,
  name: string,
): ComposableCall[] | null {
  const root = sourceRoot(ctx, definition.file);
  const publicNames = autoImportNames(ctx, definition.file, root, name);
  const calls: ComposableCall[] = [];
  for (const file of stateSourceFiles(ctx, definition.file)) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const source = file === definition.file ? definition : parsedSource(ctx, file, text);
    if (!source) return null;
    const matchesDefinition = importMatcher(ctx, file, definition.file);
    for (const statement of source.program.body) {
      if (
        statement.type !== "ImportDeclaration" &&
        statement.type !== "ExportNamedDeclaration" &&
        statement.type !== "ExportAllDeclaration"
      )
        continue;
      const kind =
        statement.type === "ImportDeclaration" ? statement.importKind : statement.exportKind;
      const path = statement.source?.value;
      if (kind === "type" || path === undefined) continue;
      const namespace =
        statement.type === "ImportDeclaration" &&
        statement.specifiers.some((item) => item.type === "ImportNamespaceSpecifier");
      if (matchesDefinition(path)) {
        if (statement.type !== "ImportDeclaration" || namespace) return null;
      } else if (path === "#imports" && publicNames.length && namespace) return null;
    }
    const locals =
      file === definition.file ? [name] : importedNames(source.program, name, matchesDefinition);
    if (file !== definition.file)
      for (const publicName of publicNames) {
        locals.push(
          ...importedNames(source.program, publicName, (specifier) => specifier === "#imports"),
        );
        if (!declares(source.program, publicName)) locals.push(publicName);
      }
    const evidence = localEvidence(source.program);
    const escapes: Node[] = [];
    walk(source.program, (node) => {
      if (
        node.type === "ImportExpression" &&
        node.source.type === "Literal" &&
        typeof node.source.value === "string" &&
        matchesDefinition(node.source.value)
      )
        escapes.push(node);
      if (node.type !== "Identifier" || !locals.includes(node.name) || !isReference(node)) return;
      const binding = evidence.binding(node);
      if (binding && parentOf(binding.node)?.type !== "FunctionDeclaration") {
        const specifier = parentOf(binding.node);
        if (specifier?.type !== "ImportSpecifier") return;
      }
      const call = parentOf(node);
      const declarator = parentOf(call);
      const declaration = parentOf(declarator);
      const id = declarator?.type === "VariableDeclarator" ? declarator.id : undefined;
      if (
        call?.type === "CallExpression" &&
        call.callee === node &&
        declarator?.type === "VariableDeclarator" &&
        declarator.init === call &&
        declaration?.type === "VariableDeclaration" &&
        declaration.kind === "const" &&
        (id?.type === "Identifier" ||
          (id?.type === "ObjectPattern" &&
            id.properties.every((item) => item.type === "Property" && !item.computed)))
      )
        calls.push({ source, call, id });
      else escapes.push(node);
    });
    if (escapes.length) return null;
  }
  return calls;
}

/** Whether every write through this reference to the state is falsy or has no SSR caller. */
function clientWritesOnly(
  ctx: RuleContext,
  state: SharedState,
  source: Source,
  ref: Node,
  field: string | null,
  initialRender: boolean,
): boolean {
  const value = parentOf(ref);
  if (value?.type === "Property" && value.value === ref && source === state.source)
    return parentOf(parentOf(value))?.type === "ReturnStatement";
  if (value?.type !== "MemberExpression" || value.object !== ref) return false;
  if (staticMemberName(value) !== "value") return false;
  let target = value;
  if (field !== null) {
    const member = parentOf(value);
    if (member?.type !== "MemberExpression" || member.object !== value)
      return member?.type === "SpreadElement";
    const name = staticMemberName(member);
    if (name === null) return !isAssigned(member);
    if (name !== field) return true;
    target = member;
  }
  const assignment = assignmentOf(target);
  if (!assignment) return true;
  if (
    assignment.type === "AssignmentExpression" &&
    assignment.left === target &&
    assignment.operator === "=" &&
    isFalsyLiteral(expression(assignment.right, true))
  )
    return true;
  return writeHasNoSsrCaller(ctx, state, source, target, initialRender);
}

function isAssigned(node: Node): boolean {
  return Boolean(assignmentOf(node));
}

function assignmentOf(node: Node): Node | null {
  for (
    let child = node, parent = parentOf(node);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    switch (parent.type) {
      case "AssignmentExpression":
      case "ForInStatement":
      case "ForOfStatement":
        return parent.left === child ? parent : null;
      case "UpdateExpression":
        return parent;
      case "UnaryExpression":
        return parent.operator === "delete" ? parent : null;
      case "Property":
        if (parent.value !== child || parentOf(parent)?.type !== "ObjectPattern") return null;
        break;
      case "AssignmentPattern":
        if (parent.left !== child) return null;
        break;
      case "ObjectPattern":
      case "ArrayPattern":
      case "RestElement":
        break;
      default:
        return null;
    }
  }
  return null;
}

function writeHasNoSsrCaller(
  ctx: RuleContext,
  state: SharedState,
  source: Source,
  write: Node,
  initialRender: boolean,
): boolean {
  const composable = source === state.source ? state.composable : undefined;
  let command: FunctionNode | null = null;
  if (composable)
    for (let node = parentOf(write); node && node !== composable.fn; node = parentOf(node))
      if (isFunctionNode(node)) command = node;
  if (!composable || !command || commandDeclarator(command, composable.fn) === null)
    return (
      ssrCallSite(ctx, { source, node: write, callee: "write" }, new Set(), 0, initialRender) ===
      null
    );
  return commandHasNoSsrCaller(ctx, state, composable, command, initialRender, new Set());
}

/** The name a function declared directly in the composable's body is bound to. */
function commandDeclarator(command: FunctionNode, fn: FunctionNode): NodeOf<"Identifier"> | null {
  if (command.type === "FunctionDeclaration")
    return command.id && parentOf(command) === fn.body ? command.id : null;
  const holder = parentOf(command);
  const statement = parentOf(holder);
  if (
    holder?.type !== "VariableDeclarator" ||
    holder.id.type !== "Identifier" ||
    statement?.type !== "VariableDeclaration" ||
    statement.kind !== "const" ||
    parentOf(statement) !== fn.body
  )
    return null;
  return holder.id;
}

/**
 * A function the composable returns runs on the server when a caller calls it there; one it only
 * calls itself runs where those calls do.
 */
function commandHasNoSsrCaller(
  ctx: RuleContext,
  state: SharedState,
  composable: NonNullable<SharedState["composable"]>,
  command: FunctionNode,
  initialRender: boolean,
  seen: Set<Node>,
): boolean {
  if (seen.has(command)) return true;
  seen.add(command);
  const { fn, name } = composable;
  const id = commandDeclarator(command, fn);
  if (!id) return false;
  const exported = new Set<string>();
  for (const ref of bindingReferences(state.source.program, id, fn.body)) {
    const parent = parentOf(ref);
    if (parent?.type === "CallExpression" && parent.callee === ref) {
      let caller: FunctionNode | null = null;
      for (let node = parentOf(parent); node && node !== fn; node = parentOf(node))
        if (isFunctionNode(node)) caller = node;
      const ok =
        caller && commandDeclarator(caller, fn)
          ? commandHasNoSsrCaller(ctx, state, composable, caller, initialRender, seen)
          : ctx.helpers.isClientOnlyExecutionContext(parent, state.source.text, {
              initialRender,
              vueSfc: !state.source.isModule,
              nuxt: callerNuxt(ctx, state.source.file),
            });
      if (!ok) return false;
      continue;
    }
    const object = parentOf(parent);
    if (
      parent?.type !== "Property" ||
      parent.value !== ref ||
      parent.computed ||
      object?.type !== "ObjectExpression" ||
      parentOf(object)?.type !== "ReturnStatement"
    )
      return false;
    const key = propertyName(parent.key);
    if (!key) return false;
    exported.add(key);
  }
  if (!exported.size) return true;
  const calls = composableCalls(ctx, state.source, name);
  if (!calls) return false;
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  return calls.every(({ source, call }) => {
    const uses: Use[] = [];
    for (const key of exported) valueUses(trace, source, call, { name: key, path: [key] }, uses);
    return uses.every((use) => ssrCallSite(ctx, use, new Set(), 0, initialRender) === null);
  });
}
