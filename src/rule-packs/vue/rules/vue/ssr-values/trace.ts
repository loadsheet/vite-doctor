import { dirname, resolve } from "pathe";
import {
  isFunctionNode,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  memberName,
  propertyKeyOrIndex,
  moduleExportName,
} from "../../../../../core/ast.js";
import { parseScriptResult } from "../../../../../core/internal/script.js";
import {
  defaultValues,
  isStateCall,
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
  isMethodCallback,
  isReference,
  isVnodeContent,
  linkParents,
  SSR_WRAPPERS,
  walkRuntime,
} from "./syntax.js";

export type PropertyPath = readonly (string | null)[];

type CallLike = NodeOf<"CallExpression" | "NewExpression">;

type FunctionTarget = { fn: FunctionNode; module: ScriptModule };

/** A resolved call: the function it runs and the name the call spells. */
type CallTarget = FunctionTarget & { name: string };

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

const MAX_DEPTH = 5;

/**
 * SSR-varying values that the value of `node` depends on. Nested functions run later, if at all,
 * except callbacks of method calls such as `items.find(...)`, whose result can be the value.
 */
export function expression(
  state: TracerState,
  node: Node | null | undefined,
  module: ScriptModule,
  seen = new Set<Node>(),
  depth = 0,
  path: PropertyPath = [],
): SsrValue[] {
  const found: SsrValue[] = [];
  const root = unwrapExpression(node, SSR_WRAPPERS);
  // A function value runs later, if at all.
  if (!root || isFunctionNode(root)) return found;
  if (path.length) {
    const projected = projectedExpression(state, root, module, seen, depth, path);
    if (projected) return projected;
  }
  walkRuntime(root, (child) => {
    if (child !== root && isFunctionNode(child)) {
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
      found.push(
        ...expression(state, child.object, module, seen, depth, [
          propertyKeyOrIndex(child.property, child.computed) ?? null,
        ]),
      );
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

/**
 * The values of the property `path` selects from `node`, or `undefined` when the whole node has
 * to be traced instead.
 */
function projectedExpression(
  state: TracerState,
  node: Node,
  module: ScriptModule,
  seen: Set<Node>,
  depth: number,
  path: PropertyPath,
): SsrValue[] | undefined {
  switch (node.type) {
    case "ObjectExpression":
      return expression(
        state,
        objectProperty(node, path.at(0)),
        module,
        seen,
        depth,
        path.slice(1),
      );
    case "Identifier":
      if (!browserRead(node, module)) return bindingValues(state, node, module, seen, depth, path);
      return undefined;
    case "MemberExpression":
      if (!browserRead(node, module))
        return expression(state, node.object, module, seen, depth, [
          propertyKeyOrIndex(node.property, node.computed) ?? null,
          ...path,
        ]);
      return undefined;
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
      const callee = unwrapExpression(node.callee, SSR_WRAPPERS);
      if (
        callee.type === "MemberExpression" &&
        memberName(callee) === "parse" &&
        isGlobal(callee.object, "JSON", module)
      )
        return expression(state, node.arguments.at(0), module, seen, depth);
      return expression(state, callee, module, seen, depth);
    }
    default:
      return [];
  }
}

/** Values a binding holds where `identifier` reads it. */
function bindingValues(
  state: TracerState,
  identifier: NodeOf<"Identifier">,
  module: ScriptModule,
  seen: Set<Node>,
  depth: number,
  path: PropertyPath = [],
): SsrValue[] {
  const binding = resolveName(identifier, identifier.name, module);
  if (!binding || (binding.node && seen.has(binding.node))) return [];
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
  const init = unwrapExpression(binding.node.init, SSR_WRAPPERS);
  // Reactive state reports where it is created, not again in state derived from it.
  if (state.kind === "browser" && isStateCall(init, module)) return [];
  const sources: Node[] = [
    ...(init && !isFunctionNode(init) ? [init] : []),
    ...reassignments(binding.node, identifier, module),
  ];
  return sources.flatMap((source) => expression(state, source, module, next, depth, path));
}

function callTarget(
  state: TracerState,
  call: CallLike,
  module: ScriptModule,
): CallTarget | undefined {
  const callee = unwrapExpression(call.callee, SSR_WRAPPERS);
  if (callee.type !== "Identifier") return undefined;
  const target = resolveFunction(state, callee, module);
  return target && { ...target, name: callee.name };
}

export function callValues(
  state: TracerState,
  call: CallLike,
  module: ScriptModule,
  seen: Set<Node>,
  depth: number,
  path: PropertyPath = [],
  target = callTarget(state, call, module),
): SsrValue[] {
  if (!target || depth >= MAX_DEPTH) return [];
  const { fn, module: calleeModule } = target;
  const args = call.arguments;
  function substitute(value: SsrValue, defaults: Set<number>): SsrValue[] {
    const param = value.param;
    if (!param || param.fn !== fn) return [value];
    if (
      defaults.has(param.index) ||
      args.slice(0, param.index + 1).some((arg) => arg.type === "SpreadElement")
    )
      return [];
    const argument = unwrapExpression(args.at(param.index), SSR_WRAPPERS);
    const useDefault =
      !argument ||
      isGlobal(argument, "undefined", module) ||
      (argument.type === "UnaryExpression" && argument.operator === "void");
    const inputs = useDefault
      ? defaultValues(fn.params.at(param.index)).flatMap((source) =>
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
      .map((value) => ({ ...value, via: [`${target.name}()`, ...value.via] }))
  );
}

/** What a function returns, so a call's value depends on it. */
function summary(
  state: TracerState,
  fn: FunctionNode,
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
  fn: FunctionNode,
  module: ScriptModule,
  seen: Set<Node>,
  depth: number,
  path: PropertyPath = [],
): SsrValue[] {
  if (fn.async || fn.generator) return [];
  if (fn.body?.type !== "BlockStatement")
    return expression(state, fn.body, module, seen, depth, path);
  const returned: Node[] = [];
  walkRuntime(fn.body, (child) => {
    if (isFunctionNode(child) || child.type === "ClassBody") return false;
    if (child.type === "ReturnStatement" && child.argument) returned.push(child.argument);
    return true;
  });
  return returned.flatMap((value) => expression(state, value, module, seen, depth, path));
}

function resolveFunction(
  state: TracerState,
  callee: NodeOf<"Identifier">,
  module: ScriptModule,
): FunctionTarget | undefined {
  const binding = resolveName(callee, callee.name, module);
  if (binding?.kind === "function") return { fn: binding.node, module };
  if (binding?.kind === "variable") {
    const init = unwrapExpression(binding.node.init, SSR_WRAPPERS);
    return isFunctionNode(init) ? { fn: init, module } : undefined;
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
): FunctionTarget | undefined {
  if (!source.startsWith(".") || depth > MAX_DEPTH) return undefined;
  const module = loadModule(state, resolve(dirname(from.file), source));
  if (!module) return undefined;
  for (const statement of module.program.body) {
    if (statement.type === "ExportNamedDeclaration") {
      const declaration = statement.declaration;
      if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === name)
        return { fn: declaration, module };
      if (declaration?.type === "VariableDeclaration")
        for (const declarator of declaration.declarations) {
          const init = unwrapExpression(declarator.init, SSR_WRAPPERS);
          if (
            declarator.id.type === "Identifier" &&
            declarator.id.name === name &&
            isFunctionNode(init)
          )
            return { fn: init, module };
        }
      for (const specifier of statement.specifiers) {
        if (moduleExportName(specifier.exported) !== name) continue;
        const local = moduleExportName(specifier.local);
        if (statement.source?.value)
          return importedFunction(state, module, statement.source.value, local, depth + 1);
        const binding = topLevelBinding(module.program, local);
        if (binding?.kind === "function") return { fn: binding.node, module };
        if (binding?.kind === "variable") {
          const init = unwrapExpression(binding.node.init, SSR_WRAPPERS);
          if (isFunctionNode(init)) return { fn: init, module };
        }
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
    const cached = state.modules.get(file);
    if (cached !== undefined) return cached;
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const text = state.ctx.fs.readText(file);
    if (text === undefined) continue;
    const program = parseScriptResult(file, text).ast;
    if (program) linkParents(program);
    const module = program ? { file, program } : null;
    state.modules.set(file, module);
    return module;
  }
  return null;
}
