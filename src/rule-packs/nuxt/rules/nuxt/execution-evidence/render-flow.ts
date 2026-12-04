import type { RuleContext, TemplateElementNode } from "../../../../../core/index.js";
import {
  type AnyNode,
  nearestFunctionOrProgram,
  sourceForNode,
} from "../../../../../core/rule-authoring.js";
import {
  getRenderedReferences,
  getServerRenderedTemplateSource,
  getTemplateBlock,
  TEMPLATE_EVENT_RE_G,
  templateParent,
} from "./template.js";
import {
  containingFunction,
  functionBinding,
  getScriptParents,
  nearestVariableDeclarator,
  patternBinds,
  resolveLocalBinding,
  UNBOUNDED_REFERENCE,
} from "./bindings.js";
import { isHydratingStateValue } from "./call-flow.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import {
  constructorReturnsPrimitive,
  isUndefinedValue,
  parameterValue,
  resolveLocalValue,
  unwrapExpression,
} from "./values.js";
import {
  asyncResultIsConsumed,
  generatorSlotIncludes,
  isConsumedIterator,
  isInactivePath,
  reachesFirstYield,
  resultAliases,
} from "./async-results.js";
import { patternPath, projectionIncludes } from "./projection.js";
import { memoizeAnalysis, scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { invocationMethod, resultCallbackCall } from "./callbacks.js";
import type { Node } from "../../../../../core/ast.js";

export function isLikelyRenderedTimeExpression(
  ctx: RuleContext,
  node: AnyNode,
  inactive: ReadonlySet<TemplateElementNode>,
) {
  const text = ctx.file.text;
  // Event bindings do not exclude SSR calls to the same helper. Preserve source offsets for guards.
  const templateBlock = getTemplateBlock(ctx);
  const start = templateBlock?.loc.start.offset;
  const executionSource =
    !templateBlock || start === undefined
      ? text
      : text.slice(0, start) +
        templateBlock.content.replace(TEMPLATE_EVENT_RE_G, (event) => " ".repeat(event.length)) +
        text.slice(start + templateBlock.content.length);
  if (ctx.helpers.isClientOnlyExecutionContext(node, executionSource, ctx.project.nuxt))
    return false;
  const source = sourceForNode(node, text);
  if (!source) return false;
  const template = getServerRenderedTemplateSource(ctx, inactive);
  if (template.includes(source)) return true;

  const references = getRenderedReferences(ctx, inactive);
  const declarator = nearestVariableDeclarator(node);
  const name = declarator?.id?.type === "Identifier" ? declarator.id.name : "";
  if (name && references.some((reference) => reference.name === name)) return true;
  if (isHydratingStateValue(node)) return true;
  const owner = nearestFunctionOrProgram(node);
  if (owner && renderedSetupWrite(ctx, node, owner, references)) return true;
  return Boolean(
    owner &&
    (contributesToReturn(node, owner, getScriptParents(ctx)) ||
      constructorWrite(node, owner, getScriptParents(ctx))) &&
    functionFlowsToTemplate(ctx, owner, new Set(), node, references),
  );
}

export function constructorWrite(
  source: AnyNode,
  owner: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): AnyNode {
  if (owner.async || owner.generator || owner.type === "ArrowFunctionExpression") return null;
  for (let current = source; current && current !== owner; current = parents.get(current)) {
    const parent = parents.get(current);
    if (
      parent?.type !== "AssignmentExpression" ||
      parent.operator !== "=" ||
      parent.right !== current
    )
      continue;
    let target = unwrapExpression(parent.left);
    if (target?.type !== "MemberExpression") continue;
    while (target?.type === "MemberExpression") target = unwrapExpression(target.object);
    if (
      target?.type === "ThisExpression" &&
      contributesToReturn(source, owner, parents, new Set(), parent.right)
    )
      return parent;
  }
  return null;
}

function renderedSetupWrite(
  ctx: RuleContext,
  source: AnyNode,
  owner: AnyNode,
  references: AnyNode[],
): boolean {
  const parents = getScriptParents(ctx);
  let assignment = source;
  while (assignment && assignment !== owner) {
    if (assignment.type === "AssignmentExpression" && assignment.operator === "=") break;
    assignment = parents.get(assignment);
  }
  if (
    !assignment ||
    assignment === owner ||
    isInactivePath(assignment, owner, parents) ||
    !contributesToReturn(source, owner, parents, new Set(), assignment.right)
  )
    return false;
  let target = unwrapExpression(assignment.left);
  while (target?.type === "MemberExpression") target = unwrapExpression(target.object);
  if (target?.type !== "Identifier") return false;
  const binding = resolveLocalBinding(assignment, target.name, parents);
  if (
    !binding ||
    hasPriorAliasWrite(UNBOUNDED_REFERENCE, binding, owner, parents, assignment) ||
    resolveLocalBinding(ctx.file.scriptAst, target.name, parents) !== binding ||
    !references.some(
      (reference) =>
        reference.name === target.name &&
        projectionIncludes(source, assignment, reference, parents),
    )
  )
    return false;
  const executes = (fn: AnyNode, seen: Set<AnyNode>, effect: AnyNode): boolean => {
    if (seen.has(fn) || fn.generator) return false;
    const suspensions: AnyNode[] = [];
    if (fn.async)
      scriptNodesOfType(fn.body, "AwaitExpression").forEach((node) => {
        if (
          node.type === "AwaitExpression" &&
          node.start < effect.end &&
          containingFunction(node, parents) === fn &&
          !isInactivePath(node, fn, parents)
        )
          suspensions.push(node);
      });
    seen.add(fn);
    let found = false;
    scriptNodesOfType(ctx.file.scriptAst, "CallExpression").forEach((call) => {
      if (call.type !== "CallExpression") return;
      const invokes = resolveLocalValue(call.callee, parents) === fn;
      const callback = call.arguments.some(
        (argument: AnyNode) =>
          resolveLocalValue(argument, parents) === fn &&
          resultCallbackCall(fn, parents, argument, true) === call,
      );
      if (!invokes && !callback) return;
      if (
        suspensions.some((node) =>
          writeDominatesReference(node, effect, fn, parents, invokes ? call : undefined),
        ) &&
        (!invokes ||
          !asyncResultIsConsumed(
            call,
            (node) => parents.get(node),
            (node) => !resolveLocalBinding(node, "Promise", parents),
            true,
          ))
      )
        return;
      if (ctx.helpers.isClientOnlyExecutionContext(call, ctx.file.text, ctx.project.nuxt)) return;
      if (isInactivePath(call, containingFunction(call, parents), parents)) return;
      const caller = containingFunction(call, parents);
      if (caller) {
        if (executes(caller, new Set(seen), call)) found = true;
      } else if (
        !hasPriorAliasWrite(UNBOUNDED_REFERENCE, binding, ctx.file.scriptAst, parents, {
          ...assignment,
          start: call.start,
        })
      )
        found = true;
    });
    return found;
  };
  return executes(owner, new Set(), assignment);
}

// What functionFlowsToTemplate knows about the function it traces, shared by its call matchers.
type FlowToTemplate = {
  ctx: RuleContext;
  fn: AnyNode;
  seen: Set<AnyNode>;
  source: AnyNode;
  renderedReferences: AnyNode[];
  parents: WeakMap<AnyNode, AnyNode>;
  getter: boolean;
  method: AnyNode;
  binding: AnyNode;
  memberPath: string[];
  nativeInvocations: WeakSet<AnyNode>;
  capturedReferences: WeakMap<AnyNode, AnyNode>;
};

function functionFlowsToTemplate(
  ctx: RuleContext,
  fn: AnyNode,
  seen: Set<AnyNode>,
  source: AnyNode,
  renderedReferences: AnyNode[],
): boolean {
  const parents = getScriptParents(ctx);
  if (seen.has(fn)) return false;
  seen.add(fn);
  if (callbackResultFlowsToTemplate(ctx, fn, seen, source, renderedReferences, parents))
    return true;
  const getter = parents.get(fn)?.kind === "get";
  const method = parents.get(fn)?.type === "MethodDefinition" ? parents.get(fn) : null;
  const binding = functionBinding(fn, parents);
  const functionName = binding.id?.type === "Identifier" ? binding.id.name : null;
  if (!functionName) return false;
  const memberPath = functionMemberPath(fn, binding, parents);
  if (!memberPath) return false;
  const nativeInvocations = new WeakSet<AnyNode>();
  const capturedReferences = new WeakMap<AnyNode, AnyNode>();
  const state: FlowToTemplate = {
    ctx,
    fn,
    seen,
    source,
    renderedReferences,
    parents,
    getter,
    method,
    binding,
    memberPath,
    nativeInvocations,
    capturedReferences,
  };
  if (templateCallFlows(state, functionName)) return true;
  const sites = renderFlowSites(ctx.file.scriptAst, parents);
  for (let index = 0; index < sites.length; index++) {
    const outcome = visitSite(state, sites[index]);
    if (outcome) return true;
    if (outcome === false) index = sites[index].end - 1;
  }
  return false;
}

function callbackResultFlowsToTemplate(
  ctx: RuleContext,
  fn: AnyNode,
  seen: Set<AnyNode>,
  source: AnyNode,
  renderedReferences: AnyNode[],
  parents: WeakMap<AnyNode, AnyNode>,
): boolean {
  const directCallback = resultCallbackCall(fn, parents);
  const callbackCalls: AnyNode[] = directCallback ? [directCallback] : [];
  if (!directCallback && !fn.async && !fn.generator)
    scriptNodesOfType(ctx.file.scriptAst, "CallExpression").forEach((call) => {
      if (
        call.type === "CallExpression" &&
        call.callee?.type === "CallExpression" &&
        resolveLocalValue(call.callee, parents) === fn &&
        !isInactivePath(call, containingFunction(call, parents), parents)
      )
        callbackCalls.push(call);
    });
  for (const callbackCall of callbackCalls) {
    let inactiveDefault = false;
    for (
      let current = source, child = source;
      current && current !== fn;
      child = current, current = parents.get(current)
    ) {
      if (current.type !== "AssignmentPattern" || current.right !== child) continue;
      const value = parameterValue(current, fn, callbackCall, parents, null, true);
      if (value && !isUndefinedValue(value, parents, ctx.file.scriptAst)) inactiveDefault = true;
    }
    if (inactiveDefault) continue;
    const owner = containingFunction(callbackCall, parents);
    const variable = nearestVariableDeclarator(callbackCall, parents);
    if (
      !owner &&
      (callbackCall.callee.type === "MemberExpression" ||
        resolveLocalValue(callbackCall.callee, parents) === fn) &&
      !ctx.helpers.isClientOnlyExecutionContext(callbackCall, ctx.file.text, ctx.project.nuxt) &&
      renderedReferences.some((reference) => {
        return (
          variable &&
          patternBinds(variable.id, reference.name) &&
          (directCallback
            ? projectionIncludes(source, variable, reference, parents)
            : projectionIncludes(callbackCall, variable, reference, parents, [source, fn]))
        );
      })
    )
      return true;
    if (
      owner &&
      contributesToReturn(callbackCall, owner, parents) &&
      functionFlowsToTemplate(ctx, owner, new Set(seen), callbackCall, renderedReferences)
    )
      return true;
  }
  return false;
}

function functionMemberPath(
  fn: AnyNode,
  binding: AnyNode,
  parents: WeakMap<AnyNode, AnyNode>,
): string[] | undefined {
  const memberPath: string[] = [];
  for (let current = fn; current && current !== binding; current = parents.get(current)) {
    const parent = parents.get(current);
    if (parent?.type !== "Property" && parent?.type !== "MethodDefinition") continue;
    const key = parent.computed ? parent.key?.value : (parent.key?.name ?? parent.key?.value);
    if (key === undefined) return undefined;
    memberPath.unshift(String(key));
  }
  const assigned = parents.get(fn);
  if (assigned?.type === "AssignmentExpression") {
    let target = assigned.left;
    while (target?.type === "MemberExpression") {
      const key = target.computed ? target.property?.value : target.property?.name;
      if (key === undefined) return undefined;
      memberPath.unshift(String(key));
      target = target.object;
    }
  }
  return memberPath;
}

function matchesCallee(state: FlowToTemplate, callee: AnyNode): boolean {
  const { ctx, fn, parents, method, binding, memberPath, nativeInvocations, capturedReferences } =
    state;
  const original = callee;
  if (invocationMethod(callee)) {
    let target = resolveLocalValue(callee.object, parents, new Set(), [], ctx.file.scriptAst);
    const aliases = new Set<AnyNode>();
    while (target?.type === "Identifier" && !aliases.has(target)) {
      aliases.add(target);
      target = resolveLocalValue(target, parents);
    }
    if (target === fn) {
      nativeInvocations.add(original);
      callee = callee.object;
    }
  }
  if (!memberPath.length && callee?.type === "MemberExpression") {
    let value = resolveLocalValue(callee, parents, new Set(), [], ctx.file.scriptAst);
    const captured = value;
    const aliases = new Set<AnyNode>();
    while (value?.type === "Identifier" && !aliases.has(value)) {
      aliases.add(value);
      value = resolveLocalValue(value, parents);
    }
    if (value === fn) {
      capturedReferences.set(original, captured);
      return true;
    }
  }
  const path = [...memberPath];
  const visited = new Set<AnyNode>();
  let captured: AnyNode;
  while (callee) {
    callee = unwrapExpression(callee);
    if (callee?.type === "MemberExpression") {
      const accessed = callee.computed ? callee.property?.value : callee.property?.name;
      if (!path.length || String(accessed) !== path.pop()) return false;
      callee = callee.object;
      continue;
    }
    if (method && !method.static && callee?.type === "NewExpression") {
      const constructor = binding.body?.body?.find(
        (entry: AnyNode) => entry.kind === "constructor",
      );
      if (
        constructor?.value?.body?.body?.some(
          (statement: AnyNode) =>
            statement.type === "ReturnStatement" &&
            ["ObjectExpression", "ArrayExpression", "NewExpression", "CallExpression"].includes(
              unwrapExpression(statement.argument)?.type,
            ),
        )
      )
        return false;
      const methodName = method.computed
        ? method.key?.value
        : (method.key?.name ?? method.key?.value);
      let root = callee;
      while (parents.get(root)) root = parents.get(root);
      let replaced = false;
      scriptNodesOfType(root, "AssignmentExpression").forEach((write) => {
        if (write.type !== "AssignmentExpression" || write.start >= original.start) return;
        const member = unwrapExpression(write.left);
        const prototype = unwrapExpression(member?.object);
        const owner = unwrapExpression(prototype?.object);
        if (
          member?.type === "MemberExpression" &&
          (member.computed ? member.property?.value : member.property?.name) === methodName &&
          prototype?.type === "MemberExpression" &&
          (prototype.computed ? prototype.property?.value : prototype.property?.name) ===
            "prototype" &&
          owner?.type === "Identifier" &&
          resolveLocalBinding(write, owner.name, parents) === binding &&
          containingFunction(write, parents) === containingFunction(original, parents) &&
          writeDominatesReference(
            write,
            original,
            containingFunction(original, parents) ?? root,
            parents,
          )
        )
          replaced = true;
      });
      if (replaced) return false;
      callee = callee.callee;
      continue;
    }
    if (callee?.type !== "Identifier") return false;
    const local = resolveLocalBinding(
      parents.has(callee) ? callee : ctx.file.scriptAst,
      callee.name,
      parents,
    );
    if (local === binding) {
      if (path.length) return false;
      if (captured) capturedReferences.set(original, captured);
      return true;
    }
    if (!local || visited.has(local) || local.type !== "VariableDeclarator") return false;
    visited.add(local);
    const reference = parents.has(callee) ? callee : UNBOUNDED_REFERENCE;
    const owner = containingFunction(local, parents) ?? ctx.file.scriptAst;
    if (hasPriorAliasWrite(reference, local, owner, parents)) return false;
    if (!memberPath.length || path.length) captured = local;
    const aliasPath = patternPath(local.id, callee.name);
    if (!aliasPath) return false;
    for (const key of aliasPath.toReversed()) {
      if (path.pop() !== key) return false;
    }
    callee = local.init;
  }
  return false;
}

function reachesCall(state: FlowToTemplate, call: AnyNode, template = false): boolean {
  const {
    ctx,
    fn,
    source,
    parents,
    getter,
    binding,
    memberPath,
    nativeInvocations,
    capturedReferences,
  } = state;
  const instanceWrite = constructorWrite(source, fn, parents);
  if (instanceWrite && call.type !== "NewExpression" && !contributesToReturn(source, fn, parents))
    return false;
  if (call.type === "NewExpression") {
    let returnsObject = false;
    let replacesInstance = false;
    scriptNodesOfType(fn.body, "ReturnStatement").forEach((statement) => {
      if (statement.type !== "ReturnStatement" || containingFunction(statement, parents) !== fn)
        return;
      const value = resolveLocalValue(statement.argument, parents);
      if (value && !constructorReturnsPrimitive(value, parents)) replacesInstance = true;
      if (
        [
          "ObjectExpression",
          "ArrayExpression",
          "FunctionExpression",
          "ArrowFunctionExpression",
          "NewExpression",
        ].includes(value?.type) &&
        contributesToReturn(source, fn, parents, new Set(), statement.argument)
      )
        returnsObject = true;
    });
    if (!returnsObject && !(instanceWrite && !replacesInstance)) return false;
  }
  const captured = capturedReferences.get(getter ? call : call.callee);
  const reference = captured ?? (template ? { start: Infinity } : call);
  const assignment = parents.get(fn);
  if (
    assignment?.type === "AssignmentExpression" &&
    (assignment.start >= reference.start ||
      !writeDominatesReference(
        assignment,
        reference,
        containingFunction(assignment, parents) ?? ctx.file.scriptAst,
        parents,
      ))
  )
    return false;
  for (
    let current = source, child = source;
    current && current !== fn;
    child = current, current = parents.get(current)
  ) {
    if (current.type !== "AssignmentPattern" || current.right !== child) continue;
    const argument = parameterValue(
      current,
      fn,
      call,
      parents,
      nativeInvocations.has(call.callee) ? invocationMethod(call.callee) : null,
      call.arguments?.some(
        (argument: AnyNode) =>
          matchesCallee(state, argument) && resultCallbackCall(fn, parents, argument) === call,
      ) ?? false,
    );
    if (argument && !isUndefinedValue(argument, parents, ctx.file.scriptAst)) return false;
  }
  const invokedPath = nativeInvocations.has(call.callee)
    ? [...memberPath, invocationMethod(call.callee)]
    : memberPath;
  let replaced = false;
  scriptNodesOfType(ctx.file.scriptAst, "AssignmentExpression").forEach((write) => {
    if (
      write.type !== "AssignmentExpression" ||
      write.operator !== "=" ||
      (assignment?.type === "AssignmentExpression" && write.start <= assignment.start) ||
      (binding.type !== "FunctionDeclaration" && write.start <= binding.start) ||
      write.start >= reference.start
    )
      return;
    let target: Node = write.left;
    const path: string[] = [];
    while (target.type === "MemberExpression") {
      const key = target.computed
        ? target.property.type === "Literal"
          ? target.property.value
          : undefined
        : target.property.name;
      if (key === undefined) return;
      path.unshift(String(key));
      target = target.object;
    }
    if (target?.type !== "Identifier" || !path.every((key, index) => invokedPath[index] === key))
      return;
    if (
      resolveLocalBinding(write, target.name, parents) !== binding &&
      resolveLocalValue(target, parents) !== fn
    )
      return;
    const owner = containingFunction(write, parents);
    if (owner !== (template ? null : containingFunction(call, parents))) return;
    if (writeDominatesReference(write, reference, owner ?? ctx.file.scriptAst, parents))
      replaced = true;
  });
  return !replaced;
}

function templateCallFlows(state: FlowToTemplate, functionName: string): boolean {
  const { ctx, fn, source, renderedReferences, parents, getter, binding } = state;
  return (
    resolveLocalBinding(ctx.file.scriptAst, functionName, parents) === binding &&
    renderedReferences.some((reference) => {
      let callee = reference;
      while (
        templateParent(callee)?.type === "MemberExpression" &&
        templateParent(callee).object === callee &&
        !(getter && matchesCallee(state, callee))
      )
        callee = templateParent(callee);
      const call = getter ? callee : templateParent(callee);
      return (
        (getter ||
          (["CallExpression", "NewExpression"].includes(call?.type) && call.callee === callee)) &&
        matchesCallee(state, callee) &&
        reachesCall(state, call, true) &&
        projectionIncludes(source, fn, call, parents) &&
        (!fn.generator ||
          isConsumedIterator(
            call,
            templateParent,
            () => !resolveLocalBinding(ctx.file.scriptAst, "Array", parents),
            () => reachesFirstYield(source, fn, parents),
          )) &&
        (!fn.async ||
          asyncResultIsConsumed(
            call,
            templateParent,
            () => !resolveLocalBinding(ctx.file.scriptAst, "Promise", parents),
          ))
      );
    })
  );
}

// Returns true when the site renders, false to skip its subtree, undefined to keep scanning.
function visitSite(state: FlowToTemplate, { node, variable }: RenderFlowSite): boolean | undefined {
  const { ctx, fn, seen, source, renderedReferences, parents, getter } = state;
  const callback =
    node.type === "CallExpression" &&
    node.arguments.some(
      (argument: AnyNode) =>
        matchesCallee(state, argument) && resultCallbackCall(fn, parents, argument) === node,
    );

  if (
    (getter
      ? node.type === "MemberExpression"
      : ["CallExpression", "NewExpression"].includes(node.type)) &&
    (callback || matchesCallee(state, getter ? node : node.callee)) &&
    reachesCall(state, node) &&
    !isInactivePath(node, containingFunction(node, parents), parents)
  ) {
    if (
      fn.generator &&
      !isConsumedIterator(
        node,
        (node) => parents.get(node),
        (call) => !resolveLocalBinding(call, "Array", parents),
        () => reachesFirstYield(source, fn, parents),
      )
    )
      return false;
    const originalVariable = variable;
    for (const result of fn.async ? resultAliases(node, parents) : [node]) {
      const owner = containingFunction(result, parents);
      let variable = result === node ? originalVariable : null;
      if (result !== node) {
        for (let current = result; current && current !== owner; current = parents.get(current)) {
          if (["VariableDeclarator", "AssignmentExpression"].includes(current.type)) {
            variable = current;
            break;
          }
        }
      }
      if (
        fn.async &&
        !asyncResultIsConsumed(
          result,
          (node) => parents.get(node),
          (aggregate) => !resolveLocalBinding(aggregate, "Promise", parents),
        )
      )
        continue;
      if (
        variable &&
        (!owner || contributesToReturn(result, owner, parents)) &&
        renderedReferences.some(
          (reference) =>
            patternBinds(variable.id ?? variable.left, reference.name) &&
            resolveLocalBinding(ctx.file.scriptAst, reference.name, parents) ===
              (variable.type === "AssignmentExpression"
                ? resolveLocalBinding(variable, reference.name, parents)
                : variable) &&
            !hasPriorAliasWrite(
              reference,
              resolveLocalBinding(ctx.file.scriptAst, reference.name, parents),
              ctx.file.scriptAst,
              parents,
              variable,
            ) &&
            (!fn.generator || generatorSlotIncludes(source, fn, variable, reference, parents)) &&
            projectionIncludes(result, variable, reference, parents, [source, fn]),
        )
      )
        return true;
      if (
        owner &&
        owner !== fn &&
        contributesToReturn(result, owner, parents) &&
        functionFlowsToTemplate(ctx, owner, new Set(seen), result, renderedReferences)
      )
        return true;
    }
  }
  return undefined;
}

type RenderFlowSite = { node: AnyNode; variable: AnyNode; end: number };

const renderFlowSiteLists = new WeakMap<object, Map<unknown, unknown>>();

// The result-variable context of each call site does not depend on the function being traced, so
// it is collected once per script in the order the per-function scan used to visit it.
function renderFlowSites(root: AnyNode, parents: WeakMap<AnyNode, AnyNode>): RenderFlowSite[] {
  return memoizeAnalysis(renderFlowSiteLists, parents, [root], () => {
    const sites: RenderFlowSite[] = [];
    const collect = (node: AnyNode, owner: AnyNode, variable: AnyNode): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) collect(child, owner, variable);
        return;
      }
      if (
        ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
      ) {
        const call = resultCallbackCall(node, parents);
        if (!call || (owner && !contributesToReturn(call, owner, parents))) variable = null;
        owner = node;
      }
      if (node.type === "VariableDeclarator") return collect(node.init, owner, node);
      if (node.type === "AssignmentExpression" && node.operator === "=")
        return collect(node.right, owner, node);
      const site = ["CallExpression", "NewExpression", "MemberExpression"].includes(node.type)
        ? { node, variable, end: 0 }
        : null;
      if (site) sites.push(site);
      for (const [key, value] of Object.entries(node)) {
        if (key === "__doctorParent" || key === "parent") continue;
        if (value && typeof value === "object") collect(value, owner, variable);
      }
      if (site) site.end = sites.length;
    };
    collect(root, null, null);
    return sites;
  });
}
