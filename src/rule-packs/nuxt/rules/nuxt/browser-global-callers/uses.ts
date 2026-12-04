import { resolve } from "pathe";
import type { RuleContext } from "../../../../../core/index.js";
import { isClientOnlyNuxtHookCallback } from "../../../../../core/internal/doctor-helpers/nuxt-hooks.js";
import { isDeferredVueWatcherCallback } from "../../../../../core/internal/doctor-helpers/watchers.js";
import { isVueUseClientCallbackRegistration } from "../vueuse-callback-evidence.js";
import {
  parentOf,
  type Node,
  calleeName,
  propertyName,
  memberName,
  walk,
  moduleExportName,
} from "../../../../../core/ast.js";
import { resolveSourceImport } from "./module-links.js";
import {
  callerNuxt,
  MAX_DEPTH,
  type Root,
  type Source,
  sourcesMentioning,
  type Trace,
  type Use,
} from "./sources.js";
import {
  declaredAtTopLevel,
  destructured,
  isReference,
  localEvidence,
  topLevelBinding,
} from "./syntax.js";
import { templateUses } from "./template-uses.js";

export function usesOf(
  trace: Trace,
  source: Source,
  name: string,
  declaration?: Node,
  path: string[] = [],
): Use[] {
  const target = declaration ?? topLevelBinding(source.program, name);
  const uses: Use[] = [];
  bindingUses(trace, source, { name, path }, target ?? null, uses);
  return uses;
}

/**
 * Uses of a binding whose value holds the traced function at `root.path`. `target` is its
 * declaration, or `null` for a global such as a Nuxt auto-import.
 */
export function bindingUses(
  trace: Trace,
  source: Source,
  root: Root,
  target: Node | null,
  uses: Use[],
) {
  const key = `${source.file}#${target?.start ?? "global"}:${root.name}.${root.path.join(".")}`;
  if (trace.seen.has(key)) return;
  trace.seen.add(key);
  const { program } = source;
  const evidence = localEvidence(program);
  walk(program, (node) => {
    if (node.type !== "Identifier" || node.name !== root.name || node === target) return;
    if (trace.registrationReferences?.has(node) || !isReference(node)) return;
    const binding = evidence.binding(node);
    if (target ? binding && binding.node === target && !binding.written : !binding)
      valueUses(trace, source, node, root, uses);
  });
  if (source.template && (!target || declaredAtTopLevel(target)))
    templateUses(trace, source, source.template.children, [root], false, uses);
}

/** Follow an expression whose value holds the traced function at `root.path`. */
export function valueUses(trace: Trace, source: Source, expression: Node, root: Root, uses: Use[]) {
  let value = expression;
  let path = root.path;
  for (;;) {
    const parent = parentOf(value);
    if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
      value = parent;
      continue;
    }
    if (parent?.type !== "MemberExpression" || parent.object !== value) break;
    if (!path.length || memberName(parent) !== path[0]) return;
    value = parent;
    path = path.slice(1);
  }
  const parent = parentOf(value);
  if (!path.length && isClientOnlyNuxtHookCallback(value, trace.ctx.project.nuxt)) return;
  if (!path.length && isVueUseClientCallbackRegistration(trace.ctx, source, value)) return;
  if (parent?.type === "CallExpression" || parent?.type === "NewExpression") {
    if (parent.callee === value) {
      if (!path.length)
        uses.push({ source, node: parent, callee: [root.name, ...root.path].join(".") });
      return;
    }
    if (!parent.arguments.some((argument) => argument === value)) return;
    if (
      !path.length &&
      isDeferredVueWatcherCallback(value, source.text, callerNuxt(trace.ctx, source.file))
    )
      return;
    const callee = calleeName(parent);
    if (callee === "defineExpose") return;
    if (callee === "provide" && parent.arguments.at(1) === value) {
      if (!injectUses(trace, source, parent.arguments.at(0), path, uses))
        uses.push({ source, node: value, callee, passed: true });
      return;
    }
    // The wrapper only calls the function when its own result is called.
    if (callee && RATE_LIMITERS.has(callee) && !path.length) {
      valueUses(trace, source, parent, { name: root.name, path }, uses);
      return;
    }
    uses.push({ source, node: value, callee: callee ?? root.name, passed: true });
    return;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === value) {
    const declaration = parentOf(parent);
    if (parent.id.type === "Identifier") {
      if (declaration?.type === "VariableDeclaration" && declaration.kind === "const")
        bindingUses(trace, source, { name: parent.id.name, path }, parent.id, uses);
      return;
    }
    const local = destructured(parent.id, path[0]);
    if (local) bindingUses(trace, source, { name: local.name, path: path.slice(1) }, local, uses);
    return;
  }
  const object = parentOf(parent);
  if (
    parent?.type === "Property" &&
    parent.value === value &&
    !parent.computed &&
    object?.type === "ObjectExpression"
  ) {
    const key = propertyName(parent);
    if (key) valueUses(trace, source, object, { name: root.name, path: [key, ...path] }, uses);
  }
}

/** `inject(key)` calls that receive what `provide(key, value)` provides. */
function injectUses(
  trace: Trace,
  source: Source,
  key: Node | undefined,
  path: string[],
  uses: Use[],
) {
  const wanted = injectionKey(trace.ctx, source, key);
  if (!wanted || !consumerHop(trace)) return false;
  for (const consumer of sourcesMentioning(trace.ctx, source.file, /\binject\s*[(<]/)) {
    walk(consumer.program, (node) => {
      if (node.type !== "CallExpression" || calleeName(node) !== "inject") return;
      const actual = injectionKey(trace.ctx, consumer, node.arguments.at(0));
      if (!actual || actual === wanted)
        valueUses(trace, consumer, node, { name: path[0] ?? "inject", path }, uses);
    });
  }
  trace.hops--;
  return true;
}

function injectionKey(
  ctx: RuleContext,
  source: Source,
  node: Node | null | undefined,
  depth = 0,
): string | null {
  if (depth > MAX_DEPTH) return null;
  if (node?.type === "Literal" && typeof node.value === "string") return `string:${node.value}`;
  if (node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression")
    return injectionKey(ctx, source, node.expression, depth + 1);
  if (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Symbol" &&
    !localEvidence(source.program).binding(node.callee)
  )
    return `symbol:${resolve(ctx.project.root, source.file)}:${node.start}`;
  if (node?.type !== "Identifier") return null;
  const binding = localEvidence(source.program).binding(node);
  if (!binding || binding.written) return null;
  if (binding.kind === "const") return injectionKey(ctx, source, binding.init, depth + 1);
  const specifier = parentOf(binding.node);
  if (specifier?.type !== "ImportSpecifier" && specifier?.type !== "ImportDefaultSpecifier")
    return null;
  const imported =
    specifier.type === "ImportDefaultSpecifier" ? "default" : moduleExportName(specifier.imported);
  const declaration = parentOf(specifier);
  const target = resolveSourceImport(
    ctx,
    source,
    declaration?.type === "ImportDeclaration" ? declaration.source.value : undefined,
  );
  if (!target || !imported) return null;
  for (const statement of target.program.body) {
    if (statement.type === "ExportDefaultDeclaration" && imported === "default")
      return injectionKey(ctx, target, statement.declaration, depth + 1);
    if (statement.type !== "ExportNamedDeclaration" || statement.source) continue;
    const variables =
      statement.declaration?.type === "VariableDeclaration" ? statement.declaration : undefined;
    for (const declaration of variables?.declarations ?? [])
      if (
        variables?.kind === "const" &&
        declaration.id.type === "Identifier" &&
        declaration.id.name === imported
      )
        return injectionKey(ctx, target, declaration.init, depth + 1);
    for (const specifier of statement.specifiers)
      if (moduleExportName(specifier.exported) === imported)
        return injectionKey(ctx, target, specifier.local, depth + 1);
  }
  return null;
}

export function consumerHop(trace: Trace): boolean {
  if (trace.hops >= MAX_DEPTH) return false;
  trace.hops++;
  return true;
}

const RATE_LIMITERS = new Set(["debounce", "throttle", "useDebounceFn", "useThrottleFn"]);
