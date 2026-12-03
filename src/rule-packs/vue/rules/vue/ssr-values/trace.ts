import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { dirname, resolve } from "pathe";
import { parseScript } from "../../../../../core/internal/script.js";
import {
  defaultValues,
  exportedName,
  isStateCall,
  memberKey,
  objectProperty,
  reassignments,
  resolveName,
  topLevelBinding,
} from "./bindings.js";
import { projectedBranches, survivesServer } from "./branches.js";
import {
  browserRead,
  direct,
  isGlobal,
  type ScriptModule,
  type SsrValue,
  type TracerState,
} from "./index.js";
import {
  FUNCTION_TYPES,
  isMethodCallback,
  isReference,
  isVnodeContent,
  linkParents,
  unwrap,
  walk,
} from "./syntax.js";

export type PropertyPath = readonly (string | null)[];

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

const MAX_DEPTH = 5;

/**
 * SSR-varying values that the value of `node` depends on. Nested functions run later, if at all,
 * except callbacks of method calls such as `items.find(...)`, whose result can be the value.
 */
export function expression(
  state: TracerState,
  node: AnyNode,
  module: ScriptModule,
  seen = new Set<AnyNode>(),
  depth = 0,
  path: PropertyPath = [],
): SsrValue[] {
  const found: SsrValue[] = [];
  node = unwrap(node);
  // A function value runs later, if at all.
  if (!node || FUNCTION_TYPES.has(node.type)) return found;
  if (path.length) {
    switch (node.type) {
      case "ObjectExpression":
        return expression(state, objectProperty(node, path[0]), module, seen, depth, path.slice(1));
      case "Identifier":
        if (!browserRead(node, module))
          return bindingValues(state, node, module, seen, depth, path);
        break;
      case "MemberExpression":
        if (!browserRead(node, module))
          return expression(state, node.object, module, seen, depth, [memberKey(node), ...path]);
        break;
      case "ConditionalExpression":
      case "LogicalExpression":
        return projectedBranches(
          node,
          path,
          (value, selection = []) => expression(state, value, module, seen, depth, selection),
          (test) => {
            if (test.type !== "Identifier") return undefined;
            const binding = resolveName(test, test.name, module);
            return binding?.kind === "variable" &&
              binding.declarationKind === "const" &&
              binding.node.id.type === "Identifier"
              ? binding.node
              : undefined;
          },
        );
      case "CallExpression": {
        const target = callTarget(state, node, module);
        if (target) return callValues(state, node, module, seen, depth, path, target);
        const callee = unwrap(node.callee);
        if (
          callee?.type === "MemberExpression" &&
          memberKey(callee) === "parse" &&
          isGlobal(callee.object, "JSON", module)
        )
          return expression(state, node.arguments?.[0], module, seen, depth);
        return expression(state, callee, module, seen, depth);
      }
      default:
        return found;
    }
  }
  walk(node, (child) => {
    if (child !== node && FUNCTION_TYPES.has(child.type)) {
      if (isMethodCallback(child))
        for (const value of returnedValues(state, child, module, seen, depth))
          found.push({ ...value, node: child });
      return false;
    }
    if (
      state.kind === "browser" &&
      child.type === "MemberExpression" &&
      !browserRead(child, module)
    ) {
      found.push(...expression(state, child.object, module, seen, depth, [memberKey(child)]));
      return false;
    }
    const label = direct(state, child, module);
    if (label)
      found.push({
        label,
        node: child,
        via: [],
        ...(state.kind === "browser" && survivesServer(child) ? { guarded: true } : {}),
      });
    if (child.type === "CallExpression" || child.type === "NewExpression") {
      const target = callTarget(state, child, module);
      for (const value of callValues(state, child, module, seen, depth, [], target))
        found.push({ ...value, node: child });
      if (state.kind === "browser" && target) return false;
    }
    if (child.type === "Identifier" && isReference(child)) {
      for (const value of bindingValues(state, child, module, seen, depth))
        found.push({ ...value, node: child });
    }
    return true;
  });
  return found;
}

/** Values a binding holds where `identifier` reads it. */
function bindingValues(
  state: TracerState,
  identifier: AnyNode,
  module: ScriptModule,
  seen: Set<AnyNode>,
  depth: number,
  path: PropertyPath = [],
): SsrValue[] {
  const binding = resolveName(identifier, identifier.name, module);
  if (!binding || seen.has(binding.node)) return [];
  if (binding.kind === "param") {
    const pattern = binding.node.type === "AssignmentPattern" ? binding.node.left : binding.node;
    if (state.kind === "browser" && pattern.type !== "Identifier") return [];
    return [
      {
        label: "",
        node: identifier,
        via: [],
        param: { fn: binding.fn, index: binding.index, path },
      },
    ];
  }
  if (binding.kind !== "variable") return [];
  if (state.kind === "browser" && binding.node.id.type !== "Identifier") return [];
  const next = new Set(seen).add(binding.node);
  const init = unwrap(binding.node.init);
  // Reactive state reports where it is created, not again in state derived from it.
  if (state.kind === "browser" && isStateCall(init, module)) return [];
  const sources = [
    ...(init && !FUNCTION_TYPES.has(init.type) ? [init] : []),
    ...reassignments(binding.node, identifier, module),
  ];
  return sources.flatMap((source) => expression(state, source, module, next, depth, path));
}

function callTarget(state: TracerState, call: AnyNode, module: ScriptModule) {
  const callee = unwrap(call.callee);
  return callee?.type === "Identifier" ? resolveFunction(state, callee, module) : undefined;
}

export function callValues(
  state: TracerState,
  call: AnyNode,
  module: ScriptModule,
  seen: Set<AnyNode>,
  depth: number,
  path: PropertyPath = [],
  target = callTarget(state, call, module),
): SsrValue[] {
  if (!target || depth >= MAX_DEPTH) return [];
  const { fn, module: calleeModule } = target;
  const args = call.arguments ?? [];
  function substitute(value: SsrValue, defaults: Set<number>): SsrValue[] {
    const param = value.param;
    if (!param || param.fn !== fn) return [value];
    if (
      defaults.has(param.index) ||
      args.slice(0, param.index + 1).some((arg: AnyNode) => arg.type === "SpreadElement")
    )
      return [];
    const argument = unwrap(args[param.index]);
    const useDefault =
      !argument ||
      isGlobal(argument, "undefined", module) ||
      (argument.type === "UnaryExpression" && argument.operator === "void");
    const inputs = useDefault
      ? defaultValues(fn.params[param.index]).flatMap((source) =>
          expression(state, source, calleeModule, new Set(), depth + 1, param.path).flatMap(
            (item) => substitute(item, new Set(defaults).add(param.index)),
          ),
        )
      : state.kind === "browser"
        ? expression(state, argument, module, seen, depth + 1, param.path)
        : [];
    return inputs.map((input) => ({ ...input, via: [...value.via, ...input.via] }));
  }
  return (
    summary(state, fn, calleeModule, depth + 1, path)
      .flatMap((value) => substitute(value, new Set()))
      // A helper that renders the value into its own vnodes reports it there, once.
      .filter((value) => state.kind !== "render" || !isVnodeContent(value.node, fn))
      .map((value) => ({
        ...value,
        via: [`${unwrap(call.callee).name}()`, ...value.via],
      }))
  );
}

/** What a function returns, so a call's value depends on it. */
function summary(
  state: TracerState,
  fn: AnyNode,
  module: ScriptModule,
  depth: number,
  path: PropertyPath,
): SsrValue[] {
  let bySelection = state.summaries.get(fn);
  if (!bySelection) state.summaries.set(fn, (bySelection = new Map()));
  const key = JSON.stringify([depth, path]);
  const cached = bySelection.get(key);
  if (cached) return cached;
  const values = returnedValues(state, fn, module, new Set(), depth, path);
  bySelection.set(key, values);
  return values;
}

export function returnedValues(
  state: TracerState,
  fn: AnyNode,
  module: ScriptModule,
  seen: Set<AnyNode>,
  depth: number,
  path: PropertyPath = [],
): SsrValue[] {
  if (fn.async || fn.generator) return [];
  if (fn.body?.type !== "BlockStatement")
    return expression(state, fn.body, module, seen, depth, path);
  const returned: AnyNode[] = [];
  walk(fn.body, (child) => {
    if (FUNCTION_TYPES.has(child.type) || child.type === "ClassBody") return false;
    if (child.type === "ReturnStatement" && child.argument) returned.push(child.argument);
    return true;
  });
  return returned.flatMap((value) => expression(state, value, module, seen, depth, path));
}

function resolveFunction(
  state: TracerState,
  callee: AnyNode,
  module: ScriptModule,
): { fn: AnyNode; module: ScriptModule } | undefined {
  const binding = resolveName(callee, callee.name, module);
  if (binding?.kind === "function") return { fn: binding.node, module };
  if (binding?.kind === "variable") {
    const init = unwrap(binding.node.init);
    return FUNCTION_TYPES.has(init?.type) ? { fn: init, module } : undefined;
  }
  if (binding?.kind === "import")
    return importedFunction(state, module, binding.source, binding.name);
  return undefined;
}

function importedFunction(
  state: TracerState,
  from: ScriptModule,
  source: string,
  name: string,
  depth = 0,
): { fn: AnyNode; module: ScriptModule } | undefined {
  if (!source.startsWith(".") || depth > MAX_DEPTH) return undefined;
  const module = loadModule(state, resolve(dirname(from.file), source));
  if (!module) return undefined;
  for (const statement of module.program.body ?? []) {
    if (statement.type === "ExportNamedDeclaration") {
      const declaration = statement.declaration;
      if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === name)
        return { fn: declaration, module };
      if (declaration?.type === "VariableDeclaration")
        for (const declarator of declaration.declarations ?? [])
          if (declarator.id?.name === name && FUNCTION_TYPES.has(unwrap(declarator.init)?.type))
            return { fn: unwrap(declarator.init), module };
      for (const specifier of statement.specifiers ?? []) {
        if (exportedName(specifier) !== name) continue;
        const local = specifier.local?.name ?? specifier.local?.value;
        if (statement.source?.value)
          return importedFunction(state, module, statement.source.value, local, depth + 1);
        const binding = topLevelBinding(module.program, local);
        if (binding?.kind === "function") return { fn: binding.node, module };
        if (binding?.kind === "variable" && FUNCTION_TYPES.has(unwrap(binding.node.init)?.type))
          return { fn: unwrap(binding.node.init), module };
        if (binding?.kind === "import")
          return importedFunction(state, module, binding.source, binding.name, depth + 1);
      }
    }
    if (statement.type === "ExportAllDeclaration" && !statement.exported) {
      const found = importedFunction(state, module, statement.source.value, name, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function loadModule(state: TracerState, base: string): ScriptModule | null {
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((extension) => base.replace(/\.[cm]?js$/, "") + extension),
    ...SOURCE_EXTENSIONS.map((extension) => `${base}/index${extension}`),
  ];
  for (const file of candidates) {
    if (state.modules.has(file)) return state.modules.get(file)!;
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const text = state.ctx.fs.readText(file);
    if (text === undefined) continue;
    const program = parseScript(file, text);
    if (program) linkParents(program);
    const module = program ? { file, program } : null;
    state.modules.set(file, module);
    return module;
  }
  return null;
}
