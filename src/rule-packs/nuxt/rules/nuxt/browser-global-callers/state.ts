import { relative } from "pathe";
import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../../core/index.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { nearestFunctionOrProgram } from "../../../../../core/rule-authoring.js";
import {
  requestImportName,
  staticRequestString,
} from "../../../../../core/internal/request-values.js";
import {
  hasNode,
  isFunctionNode,
  isNode,
  parentOf,
  type FunctionNode,
  type Node,
  type NodeOf,
  propertyName,
  memberName,
  walk,
  moduleExportName,
} from "../../../../../core/ast.js";
import { resolveSourceImport } from "./module-links.js";
import {
  AUTO_IMPORTED_PATH,
  callerNuxt,
  parsedSource,
  readSource,
  registeredLayerRoots,
  sameSource,
  type Source,
  sourceFiles,
  sourceRoot,
} from "./sources.js";
import { onlyClientWrites } from "./state-writes.js";
import {
  functionOwner,
  isComposableName,
  isReference,
  localEvidence,
  nearestProgram,
  topLevelBinding,
} from "./syntax.js";

const NUXT_STATE_SOURCE =
  /^(?:#app|nuxt\/app|nuxt)$|(?:^#app\/|(?:^|\/)nuxt\/dist\/app\/)composables\/state(?:\.[cm]?[jt]s)?$/;

/** The `useState()` behind a state access, and the composable that returns it, if any. */
export interface SharedState {
  source: Source;
  binding: NodeOf<"Identifier">;
  call: NodeOf<"CallExpression">;
  composable?: { fn: FunctionNode; name: string; key: string };
}

const provingEmptyState = new Set<string>();

/**
 * Whether `state.value` or `state.value.field` is falsy while Nuxt renders on the server: `state`
 * comes from `useState()` with a falsy initial value there, and every truthy write to it, in the
 * composable that returns it and in every caller of that composable, has no SSR caller.
 */
export function stateEmptyOnServer(ctx: RuleContext, file = ctx.file.path) {
  return (node: unknown, initialRender = false) => {
    if (!isNode(node)) return false;
    const program = nearestProgram(node);
    if (!program) return false;
    const source: Source = {
      file,
      text: file === ctx.file.path ? ctx.file.text : (ctx.fs.readText(file) ?? ""),
      program,
      template: null,
      isModule: !file.endsWith(".vue"),
    };
    const access = stateAccess(node);
    if (!access) return false;
    const state = resolveSharedState(ctx, source, access.ref);
    if (!state || !startsEmpty(state.call, access.field)) return false;
    const key = `nuxt:browser-global-callers:state-empty:${state.source.file}:${state.binding.start}:${access.field ?? ""}:${initialRender}`;
    const cached = ctx.cache.get<boolean>(key);
    if (cached !== undefined) return cached;
    // A write traced back to this same flag cannot prove the flag empty.
    if (provingEmptyState.has(key)) return false;
    provingEmptyState.add(key);
    let empty: boolean;
    try {
      empty =
        !sharesStateKey(ctx, state) && onlyClientWrites(ctx, state, access.field, initialRender);
    } finally {
      provingEmptyState.delete(key);
    }
    ctx.cache.set(key, empty);
    return empty;
  };
}

function stateAccess(node: Node): { ref: Node; field: string | null } | null {
  if (node.type !== "MemberExpression") return null;
  if (memberName(node) === "value") return { ref: node.object, field: null };
  const field = memberName(node);
  const value = node.object;
  if (!field || value.type !== "MemberExpression" || memberName(value) !== "value") return null;
  return { ref: value.object, field };
}

function resolveSharedState(ctx: RuleContext, source: Source, ref: Node): SharedState | null {
  if (ref.type === "MemberExpression") {
    const key = memberName(ref);
    const holder = ref.object;
    if (!key || holder.type !== "Identifier") return null;
    const binding = localEvidence(source.program).binding(holder);
    const declarator = binding && parentOf(binding.node);
    if (
      !binding ||
      binding.kind !== "const" ||
      declarator?.type !== "VariableDeclarator" ||
      declarator.init?.type !== "CallExpression"
    )
      return null;
    return composableState(ctx, source, declarator.init, key);
  }
  if (ref.type !== "Identifier") return null;
  const binding = localEvidence(source.program).binding(ref);
  if (!binding || binding.kind !== "const") return null;
  const declarator = parentOf(binding.node);
  if (declarator?.type === "VariableDeclarator" && declarator.id === binding.node)
    return localState(ctx, source, binding.node);
  const property = declarator?.type === "Property" ? declarator : null;
  const pattern = parentOf(property);
  const outer = parentOf(pattern);
  if (
    !property ||
    property.computed ||
    pattern?.type !== "ObjectPattern" ||
    outer?.type !== "VariableDeclarator" ||
    outer.id !== pattern ||
    outer.init?.type !== "CallExpression"
  )
    return null;
  const key = propertyName(property);
  return key ? composableState(ctx, source, outer.init, key) : null;
}

/** `const state = useState(...)`, returned or not by the composable that declares it. */
function localState(
  ctx: RuleContext,
  source: Source,
  binding: NodeOf<"Identifier">,
): SharedState | null {
  const declarator = parentOf(binding);
  const call = declarator?.type === "VariableDeclarator" ? declarator.init : undefined;
  if (call?.type !== "CallExpression" || !isNuxtUseState(ctx, source, call)) return null;
  const fn = nearestFunctionOrProgram(binding);
  if (!fn || fn.type === "Program") return { source, binding, call };
  const owner = functionOwner(fn);
  if (!owner || !isComposableName(owner.name)) return null;
  const key = returnedKey(fn, binding);
  if (key === null) return { source, binding, call };
  return key ? { source, binding, call, composable: { fn, name: owner.name, key } } : null;
}

/** `useFoo().state`, destructured or read from a const, where `useFoo` returns its own useState. */
function composableState(
  ctx: RuleContext,
  source: Source,
  call: NodeOf<"CallExpression">,
  key: string,
): SharedState | null {
  if (call.callee.type !== "Identifier" || call.arguments.length) return null;
  const definition = composableDefinition(ctx, source, call.callee);
  if (!definition) return null;
  const returns: NodeOf<"ReturnStatement">[] = [];
  if (!definition.fn.body) return null;
  walk(definition.fn.body, (node) => {
    if (node.type === "ReturnStatement" && nearestFunctionOrProgram(node) === definition.fn)
      returns.push(node);
  });
  let binding: NodeOf<"Identifier"> | null = null;
  let unknown = definition.fn.body.type !== "BlockStatement";
  const evidence = localEvidence(definition.source.program);
  for (const node of returns) {
    const object = expression(node.argument, true);
    if (
      object?.type !== "ObjectExpression" ||
      object.properties.some((item) => item.type !== "Property" || item.computed)
    ) {
      unknown = true;
      continue;
    }
    const property = object.properties.findLast(
      (item) => item.type === "Property" && propertyName(item) === key,
    );
    const value =
      property?.type === "Property" && property.kind === "init" ? property.value : undefined;
    const resolved = value?.type === "Identifier" ? evidence.binding(value) : undefined;
    if (!resolved || resolved.kind !== "const" || (binding && binding !== resolved.node))
      unknown = true;
    else binding = resolved.node;
  }
  const declarator = parentOf(binding);
  if (unknown || !binding || declarator?.type !== "VariableDeclarator" || declarator.id !== binding)
    return null;
  const state = localState(ctx, definition.source, binding);
  const composable = state?.composable;
  return composable && composable.fn === definition.fn && composable.key === key ? state : null;
}

/** The property a composable returns the binding under, `null` when it is not returned. */
function returnedKey(fn: FunctionNode, binding: NodeOf<"Identifier">): string | null | false {
  const program = nearestProgram(binding);
  if (!program) return null;
  const evidence = localEvidence(program);
  let key: string | null | false = null;
  if (!fn.body) return key;
  walk(fn.body, (node) => {
    if (node.type !== "Identifier" || node === binding || node.name !== binding.name) return;
    if (!isReference(node) || evidence.binding(node)?.node !== binding) return;
    const property = parentOf(node);
    const object = parentOf(property);
    if (
      property?.type !== "Property" ||
      property.value !== node ||
      object?.type !== "ObjectExpression" ||
      parentOf(object)?.type !== "ReturnStatement"
    )
      return;
    const name = !property.computed && propertyName(property);
    key = name && (key === null || key === name) ? name : false;
  });
  return key;
}

function composableDefinition(
  ctx: RuleContext,
  source: Source,
  callee: NodeOf<"Identifier">,
): { source: Source; fn: FunctionNode; name: string } | null {
  const binding = localEvidence(source.program).binding(callee);
  let target: Source | null = null;
  let name: string | null = callee.name;
  if (binding) {
    const specifier = parentOf(binding.node);
    if (specifier?.type === "ImportSpecifier") {
      name = moduleExportName(specifier.imported);
      const declaration = parentOf(specifier);
      target = resolveSourceImport(
        ctx,
        source,
        declaration?.type === "ImportDeclaration" ? declaration.source.value : undefined,
      );
    } else if (parentOf(binding.node)?.type === "FunctionDeclaration") target = source;
  } else {
    const nuxt = callerNuxt(ctx, source.file);
    if (nuxt && !nuxt.autoImportEnabled) return null;
    const entry = nuxt?.autoImportsAuthoritative ? nuxt.autoImports.get(callee.name) : undefined;
    if (nuxt?.autoImportsAuthoritative && (!entry || entry.type)) return null;
    const wanted = entry ? entry.name : callee.name;
    name = wanted;
    const root = sourceRoot(ctx, source.file);
    const files = sourceFiles(ctx, root).filter((file) =>
      entry
        ? sameSource(ctx, entry.from, file)
        : AUTO_IMPORTED_PATH.test(relative(root, file)) &&
          ctx.fs.readText(file)?.includes(callee.name),
    );
    const candidates = files.flatMap((file) => {
      const parsed = readSource(ctx, file);
      return parsed && composableFunction(parsed.program, wanted) ? [parsed] : [];
    });
    target = candidates.length === 1 ? candidates[0] : null;
  }
  if (!target || !name) return null;
  const fn = composableFunction(target.program, name);
  return fn ? { source: target, fn, name } : null;
}

function composableFunction(program: Program, name: string): FunctionNode | null {
  const parent = parentOf(topLevelBinding(program, name));
  const fn =
    parent?.type === "FunctionDeclaration"
      ? parent
      : parent?.type === "VariableDeclarator"
        ? parent.init
        : undefined;
  if (!isFunctionNode(fn)) return null;
  return functionOwner(fn)?.exports.includes(name) ? fn : null;
}

function isNuxtUseState(ctx: RuleContext, source: Source, call: NodeOf<"CallExpression">): boolean {
  const imported = requestImportName(
    call.callee,
    (path) => path === "#imports" || NUXT_STATE_SOURCE.test(path),
  );
  if (imported !== undefined) return imported === "useState";
  const nuxt = callerNuxt(ctx, source.file);
  if (nuxt?.autoImportEnabled === false) return false;
  const name = call.callee.type === "Identifier" ? call.callee.name : undefined;
  const entry = name === undefined ? undefined : nuxt?.autoImports.get(name);
  return entry
    ? !entry.type &&
        entry.name === "useState" &&
        (NUXT_STATE_SOURCE.test(entry.from) || (entry.from === "#imports" && entry.kind === "nuxt"))
    : name === "useState" && !nuxt?.autoImportsAuthoritative;
}

function stateKey(source: Source, call: NodeOf<"CallExpression">): string | null | undefined {
  let first: Node | null | undefined = expression(call.arguments.at(0), true);
  if (/^(?:ArrowFunctionExpression|FunctionExpression)$/.test(first?.type ?? "")) return null;
  const seen = new Set<Node>();
  while (first?.type === "Identifier") {
    const binding = localEvidence(source.program).binding(first);
    if (!binding || binding.kind !== "const" || seen.has(binding.node)) return undefined;
    const declaration = parentOf(binding.node);
    if (!declaration || !("id" in declaration) || declaration.id !== binding.node) return undefined;
    seen.add(binding.node);
    first = expression(
      declaration.type === "VariableDeclarator" ? declaration.init : undefined,
      true,
    );
  }
  return staticRequestString(first);
}

function startsEmpty(call: NodeOf<"CallExpression">, field: string | null): boolean {
  const init = expression(call.arguments.at(-1), true);
  if (init?.type !== "ArrowFunctionExpression" && init?.type !== "FunctionExpression") return false;
  let value: Node | null | undefined = init.body;
  if (value?.type === "BlockStatement") {
    const statement = value.body.length === 1 ? value.body[0] : null;
    value = statement?.type === "ReturnStatement" ? statement.argument : null;
  }
  value = expression(value, true);
  if (field === null) return isFalsyLiteral(value);
  if (value?.type !== "ObjectExpression") return false;
  if (value.properties.some((item) => item.type !== "Property" || item.computed)) return false;
  const property = value.properties.findLast(
    (item) => item.type === "Property" && propertyName(item) === field,
  );
  return (
    property?.type === "Property" &&
    property.kind === "init" &&
    isFalsyLiteral(expression(property.value, true))
  );
}

export function isFalsyLiteral(node: Node | null | undefined): boolean {
  if (node?.type === "Literal") return !("regex" in node) && !node.value;
  return node?.type === "Identifier" && node.name === "undefined";
}

/** Another `useState()` with the same key shares the value, and Doctor does not follow it. */
function sharesStateKey(ctx: RuleContext, state: SharedState): boolean {
  const key = stateKey(state.source, state.call);
  if (key === undefined) return true;
  if (key === null) return false;
  for (const file of stateSourceFiles(ctx, state.source.file)) {
    const text = ctx.fs.readText(file);
    if (!text) continue;
    const other = file === state.source.file ? state.source : parsedSource(ctx, file, text);
    if (!other) return true;
    const shared = hasNode(other.program, (node) => {
      if (
        (file === state.source.file && node.start === state.call.start) ||
        node.type !== "CallExpression" ||
        !isNuxtUseState(ctx, other, node)
      )
        return false;
      const otherKey = stateKey(other, node);
      return otherKey === undefined || otherKey === key;
    });
    if (shared) return true;
  }
  return false;
}

export function stateSourceFiles(ctx: RuleContext, file: string): Set<string> {
  const roots = [sourceRoot(ctx, file), ...registeredLayerRoots(ctx, callerNuxt(ctx, file))];
  return new Set(roots.flatMap((root) => sourceFiles(ctx, root)));
}
