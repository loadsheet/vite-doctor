import type { RuleContext } from "../../../../../core/index.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { type AnyNode } from "../../../../../core/rule-authoring.js";
import { parentOf } from "../../../../../core/ast.js";
import { ssrCallSite } from "./call-sites.js";
import { autoImportNames, importedNames, resolvesTo } from "./module-links.js";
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
  const refs = bindingReferences(state.source.program, state.binding, state.composable?.fn);
  if (!refs.every((ref) => clientWritesOnly(ctx, state, state.source, ref, field, initialRender)))
    return false;
  if (!state.composable) return true;
  const calls = composableCalls(ctx, state.source, state.composable.name);
  if (!calls) return false;
  return calls.every(({ source, call }) => {
    const declarator = parentOf(call);
    if (declarator.id.type === "ObjectPattern") {
      const local = destructured(declarator.id, state.composable!.key);
      return (
        !local ||
        bindingReferences(source.program, local).every((ref) =>
          clientWritesOnly(ctx, state, source, ref, field, initialRender),
        )
      );
    }
    return bindingReferences(source.program, declarator.id).every((ref) => {
      const member = parentOf(ref);
      if (member?.type !== "MemberExpression" || member.object !== ref) return false;
      const name = staticMemberName(member);
      if (!name) return false;
      return (
        name !== state.composable!.key ||
        clientWritesOnly(ctx, state, source, member, field, initialRender)
      );
    });
  });
}

function bindingReferences(program: AnyNode, binding: AnyNode, scope = program): AnyNode[] {
  const evidence = localEvidence(program);
  const refs: AnyNode[] = [];
  walk(scope, (node) => {
    if (node.type !== "Identifier" || node === binding || node.name !== binding.name) return;
    if (isReference(node) && evidence.binding(node)?.node === binding) refs.push(node);
  });
  return refs;
}

/** Calls of the composable, each the initializer of a `const` the caller reads it through. */
function composableCalls(
  ctx: RuleContext,
  definition: Source,
  name: string,
): Array<{ source: Source; call: AnyNode }> | null {
  const root = sourceRoot(ctx, definition.file);
  const publicNames = autoImportNames(ctx, definition.file, root, name);
  const calls: Array<{ source: Source; call: AnyNode }> = [];
  for (const file of stateSourceFiles(ctx, definition.file)) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const source = file === definition.file ? definition : parsedSource(ctx, file, text);
    if (!source) return null;
    const nuxt = callerNuxt(ctx, file);
    const matchesDefinition = (specifier: string) =>
      resolvesTo(ctx, specifier, file, definition.file, nuxt);
    for (const statement of source.program.body ?? []) {
      if (statement.importKind === "type" || statement.exportKind === "type") continue;
      const path = statement.source?.value;
      if (typeof path !== "string") continue;
      if (matchesDefinition(path)) {
        if (
          statement.type.startsWith("Export") ||
          statement.specifiers?.some((item: AnyNode) => item.type === "ImportNamespaceSpecifier")
        )
          return null;
      } else if (
        path === "#imports" &&
        publicNames.length &&
        statement.specifiers?.some((item: AnyNode) => item.type === "ImportNamespaceSpecifier")
      )
        return null;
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
    let escaped = false;
    walk(source.program, (node) => {
      if (
        node.type === "ImportExpression" &&
        typeof node.source?.value === "string" &&
        matchesDefinition(node.source.value)
      )
        escaped = true;
      if (node.type !== "Identifier" || !locals.includes(node.name) || !isReference(node)) return;
      const binding = evidence.binding(node);
      if (binding && parentOf(binding.node)?.type !== "FunctionDeclaration") {
        const specifier = parentOf(binding.node);
        if (specifier?.type !== "ImportSpecifier") return;
      }
      const call = parentOf(node);
      const declarator = parentOf(call);
      if (
        call?.type !== "CallExpression" ||
        call.callee !== node ||
        declarator?.type !== "VariableDeclarator" ||
        declarator.init !== call ||
        parentOf(declarator)?.kind !== "const" ||
        !(
          declarator.id.type === "Identifier" ||
          (declarator.id.type === "ObjectPattern" &&
            declarator.id.properties.every(
              (item: AnyNode) => item.type === "Property" && !item.computed,
            ))
        )
      )
        escaped = true;
      else calls.push({ source, call });
    });
    if (escaped) return null;
  }
  return calls;
}

/** Whether every write through this reference to the state is falsy or has no SSR caller. */
function clientWritesOnly(
  ctx: RuleContext,
  state: SharedState,
  source: Source,
  ref: AnyNode,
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

function isAssigned(node: AnyNode): boolean {
  return Boolean(assignmentOf(node));
}

function assignmentOf(node: AnyNode): AnyNode {
  for (let child = node; parentOf(child); child = parentOf(child)) {
    const parent = parentOf(child);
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
  write: AnyNode,
  initialRender: boolean,
): boolean {
  const fn = state.composable && source === state.source ? state.composable.fn : null;
  let command: AnyNode = null;
  for (let node = parentOf(write); fn && node && node !== fn; node = parentOf(node))
    if (/Function/.test(node.type)) command = node;
  if (!command || commandDeclarator(command, fn) === null)
    return (
      ssrCallSite(ctx, { source, node: write, callee: "write" }, new Set(), 0, initialRender) ===
      null
    );
  return commandHasNoSsrCaller(ctx, state, command, initialRender, new Set());
}

/** The name a function declared directly in the composable's body is bound to. */
function commandDeclarator(command: AnyNode, fn: AnyNode): AnyNode {
  const holder = command.type === "FunctionDeclaration" ? command : parentOf(command);
  const id = command.type === "FunctionDeclaration" ? command.id : holder?.id;
  const statement = command.type === "FunctionDeclaration" ? command : parentOf(holder);
  if (
    id?.type !== "Identifier" ||
    (command.type !== "FunctionDeclaration" &&
      (holder?.type !== "VariableDeclarator" || statement?.kind !== "const")) ||
    parentOf(statement) !== fn.body
  )
    return null;
  return id;
}

/**
 * A function the composable returns runs on the server when a caller calls it there; one it only
 * calls itself runs where those calls do.
 */
function commandHasNoSsrCaller(
  ctx: RuleContext,
  state: SharedState,
  command: AnyNode,
  initialRender: boolean,
  seen: Set<AnyNode>,
): boolean {
  if (seen.has(command)) return true;
  seen.add(command);
  const { fn, name } = state.composable!;
  const id = commandDeclarator(command, fn);
  if (!id) return false;
  const exported = new Set<string>();
  for (const ref of bindingReferences(state.source.program, id, fn.body)) {
    const parent = parentOf(ref);
    if (parent?.type === "CallExpression" && parent.callee === ref) {
      let caller: AnyNode = null;
      for (let node = parentOf(parent); node && node !== fn; node = parentOf(node))
        if (/Function/.test(node.type)) caller = node;
      const ok =
        caller && commandDeclarator(caller, fn)
          ? commandHasNoSsrCaller(ctx, state, caller, initialRender, seen)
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
