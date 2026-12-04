import type { RuleContext, TemplateElementNode } from "../../../../../core/index.js";
import { nearestFunctionOrProgram, sourceForNode } from "../../../../../core/rule-authoring.js";
import {
  type FunctionNode,
  isFunctionNode,
  isUndefined,
  isNodeOf,
  type Node,
  type NodeOf,
  memberName,
  propertyKeyOrIndex,
  unwrapExpression,
} from "../../../../../core/ast.js";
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
  type Parents,
  patternBinds,
  resolveLocalBinding,
  UNBOUNDED_REFERENCE,
} from "./bindings.js";
import { isHydratingStateValue } from "./call-flow.js";
import { contributesToReturn, hasPriorAliasWrite, writeDominatesReference } from "./returns.js";
import {
  constructorReturnsPrimitive,
  isOneOf,
  unshadowedIn,
  parameterValue,
  resolveLocalValue,
  VALUE_WRAPPERS,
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
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { invocationMethod, resultCallbackCall } from "./callbacks.js";
import { rootOf } from "./flow-nodes.js";
import { type RenderFlowSite, renderFlowSites, type ResultVariable } from "./render-flow-sites.js";

type Program = NodeOf<"Program">;
type CallNode = NodeOf<"CallExpression">;
type Identifier = NodeOf<"Identifier">;

// The script a flow is traced in.
type Script = { ctx: RuleContext; program: Program; parents: Parents };

export function isLikelyRenderedTimeExpression(
  ctx: RuleContext,
  node: Node,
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
  const name = declarator?.id.type === "Identifier" ? declarator.id.name : "";
  if (name && references.some((reference) => reference.name === name)) return true;
  if (isHydratingStateValue(node)) return true;
  // A program owner never flows to the template, so only a function owner is traced.
  const owner = nearestFunctionOrProgram(node);
  const program = ctx.file.scriptAst;
  if (!isFunctionNode(owner) || !isNodeOf(program, "Program")) return false;
  const script: Script = { ctx, program, parents: getScriptParents(ctx) };
  if (renderedSetupWrite(script, node, owner, references)) return true;
  return (
    (contributesToReturn(node, owner, script.parents) ||
      constructorWrite(node, owner, script.parents) !== null) &&
    functionFlowsToTemplate(script, owner, new Set(), node, references)
  );
}

export function constructorWrite(
  source: Node,
  owner: Node,
  parents: Parents,
): NodeOf<"AssignmentExpression"> | null {
  if (!isFunctionNode(owner) || owner.async || owner.generator) return null;
  if (owner.type === "ArrowFunctionExpression") return null;
  for (
    let current: Node | undefined = source;
    current && current !== owner;
    current = parents.get(current)
  ) {
    const parent = parents.get(current);
    if (
      parent?.type !== "AssignmentExpression" ||
      parent.operator !== "=" ||
      parent.right !== current
    )
      continue;
    let target = unwrapExpression(parent.left, VALUE_WRAPPERS);
    if (target.type !== "MemberExpression") continue;
    while (target.type === "MemberExpression")
      target = unwrapExpression(target.object, VALUE_WRAPPERS);
    if (
      target.type === "ThisExpression" &&
      contributesToReturn(source, owner, parents, new Set(), parent.right)
    )
      return parent;
  }
  return null;
}

// The `=` assignment `source` sits in, inside `owner`.
function enclosingWrite(
  source: Node,
  owner: FunctionNode,
  parents: Parents,
): NodeOf<"AssignmentExpression"> | undefined {
  for (
    let current: Node | undefined = source;
    current && current !== owner;
    current = parents.get(current)
  ) {
    if (current.type === "AssignmentExpression" && current.operator === "=") return current;
  }
  return undefined;
}

function renderedSetupWrite(
  script: Script,
  source: Node,
  owner: FunctionNode,
  references: Identifier[],
): boolean {
  const { ctx, program, parents } = script;
  const assignment = enclosingWrite(source, owner, parents);
  if (
    !assignment ||
    isInactivePath(assignment, owner, parents) ||
    !contributesToReturn(source, owner, parents, new Set(), assignment.right)
  )
    return false;
  let target = unwrapExpression(assignment.left, VALUE_WRAPPERS);
  while (target.type === "MemberExpression")
    target = unwrapExpression(target.object, VALUE_WRAPPERS);
  if (target.type !== "Identifier") return false;
  const targetName = target.name;
  const binding = resolveLocalBinding(assignment, targetName, parents);
  if (
    !binding ||
    hasPriorAliasWrite(UNBOUNDED_REFERENCE, binding, owner, parents, assignment) ||
    resolveLocalBinding(program, targetName, parents) !== binding ||
    !references.some(
      (reference) =>
        reference.name === targetName && projectionIncludes(source, assignment, reference, parents),
    )
  )
    return false;
  const executes = (fn: FunctionNode, seen: Set<Node>, effect: Node): boolean => {
    if (seen.has(fn) || fn.generator) return false;
    const suspensions = fn.async
      ? scriptNodesOfType(fn.body, "AwaitExpression").filter(
          (node) =>
            node.start < effect.end &&
            containingFunction(node, parents) === fn &&
            !isInactivePath(node, fn, parents),
        )
      : [];
    seen.add(fn);
    let found = false;
    for (const call of scriptNodesOfType(program, "CallExpression")) {
      const invokes = resolveLocalValue(call.callee, parents) === fn;
      const callback = call.arguments.some(
        (argument) =>
          resolveLocalValue(argument, parents) === fn &&
          resultCallbackCall(fn, parents, argument, true) === call,
      );
      if (!invokes && !callback) continue;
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
        continue;
      if (ctx.helpers.isClientOnlyExecutionContext(call, ctx.file.text, ctx.project.nuxt)) continue;
      if (isInactivePath(call, containingFunction(call, parents), parents)) continue;
      const caller = containingFunction(call, parents);
      if (caller) {
        if (executes(caller, new Set(seen), call)) found = true;
      } else if (
        !hasPriorAliasWrite(UNBOUNDED_REFERENCE, binding, program, parents, {
          ...assignment,
          start: call.start,
        })
      )
        found = true;
    }
    return found;
  };
  return executes(owner, new Set(), assignment);
}

// What functionFlowsToTemplate knows about the function it traces, shared by its call matchers.
type FlowToTemplate = Script & {
  fn: FunctionNode;
  seen: Set<Node>;
  source: Node;
  renderedReferences: Identifier[];
  getter: boolean;
  method: NodeOf<"MethodDefinition"> | null;
  binding: Node;
  memberPath: string[];
  nativeInvocations: WeakSet<Node>;
  capturedReferences: WeakMap<Node, Node>;
};

// The name a binding declares, for the bindings that have an `id`.
function bindingName(binding: Node): string | null {
  const id = "id" in binding ? binding.id : null;
  return id?.type === "Identifier" ? id.name : null;
}

function functionFlowsToTemplate(
  script: Script,
  fn: FunctionNode,
  seen: Set<Node>,
  source: Node,
  renderedReferences: Identifier[],
): boolean {
  const { parents } = script;
  if (seen.has(fn)) return false;
  seen.add(fn);
  if (callbackResultFlowsToTemplate(script, fn, seen, source, renderedReferences)) return true;
  const owner = parents.get(fn);
  const getter =
    (owner?.type === "Property" || owner?.type === "MethodDefinition") && owner.kind === "get";
  const method = owner?.type === "MethodDefinition" ? owner : null;
  const binding = functionBinding(fn, parents);
  const functionName = bindingName(binding);
  if (!functionName) return false;
  const memberPath = functionMemberPath(fn, binding, parents);
  if (!memberPath) return false;
  const state: FlowToTemplate = {
    ...script,
    fn,
    seen,
    source,
    renderedReferences,
    getter,
    method,
    binding,
    memberPath,
    nativeInvocations: new WeakSet(),
    capturedReferences: new WeakMap(),
  };
  if (templateCallFlows(state, functionName)) return true;
  const sites = renderFlowSites(script.program, parents);
  for (let index = 0; index < sites.length; index++) {
    const outcome = visitSite(state, sites[index]);
    if (outcome) return true;
    if (outcome === false) index = sites[index].end - 1;
  }
  return false;
}

// Whether `source` sits in a default of one of `fn`'s parameters that `value` gives an argument for.
function defaultIsOverridden(
  script: Script,
  fn: FunctionNode,
  source: Node,
  value: (pattern: NodeOf<"AssignmentPattern">) => Node | null | undefined,
): boolean {
  for (
    let current: Node | undefined = source, child: Node = source;
    current && current !== fn;
    child = current, current = script.parents.get(current)
  ) {
    if (current.type !== "AssignmentPattern" || current.right !== child) continue;
    const argument = value(current);
    if (argument && !isUndefined(argument, unshadowedIn(script.parents, script.program)))
      return true;
  }
  return false;
}

function callbackResultFlowsToTemplate(
  script: Script,
  fn: FunctionNode,
  seen: Set<Node>,
  source: Node,
  renderedReferences: Identifier[],
): boolean {
  const { ctx, program, parents } = script;
  const directCallback = resultCallbackCall(fn, parents);
  const callbackCalls: CallNode[] = directCallback ? [directCallback] : [];
  if (!directCallback && !fn.async && !fn.generator)
    callbackCalls.push(
      ...scriptNodesOfType(program, "CallExpression").filter(
        (call) =>
          call.callee.type === "CallExpression" &&
          resolveLocalValue(call.callee, parents) === fn &&
          !isInactivePath(call, containingFunction(call, parents), parents),
      ),
    );
  for (const callbackCall of callbackCalls) {
    if (
      defaultIsOverridden(script, fn, source, (pattern) =>
        parameterValue(pattern, fn, callbackCall, parents, null, true),
      )
    )
      continue;
    const owner = containingFunction(callbackCall, parents);
    const variable = nearestVariableDeclarator(callbackCall, parents);
    if (
      !owner &&
      (callbackCall.callee.type === "MemberExpression" ||
        resolveLocalValue(callbackCall.callee, parents) === fn) &&
      !ctx.helpers.isClientOnlyExecutionContext(callbackCall, ctx.file.text, ctx.project.nuxt) &&
      renderedReferences.some(
        (reference) =>
          variable &&
          patternBinds(variable.id, reference.name) &&
          (directCallback
            ? projectionIncludes(source, variable, reference, parents)
            : projectionIncludes(callbackCall, variable, reference, parents, [source, fn])),
      )
    )
      return true;
    if (
      owner &&
      contributesToReturn(callbackCall, owner, parents) &&
      functionFlowsToTemplate(script, owner, new Set(seen), callbackCall, renderedReferences)
    )
      return true;
  }
  return false;
}

// The key a property or method definition spells, with private names as their name.
function definitionKey(definition: NodeOf<"Property" | "MethodDefinition">) {
  const { key } = definition;
  if (definition.computed) return key.type === "Literal" ? key.value : undefined;
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
  return key.type === "Literal" ? key.value : undefined;
}

function functionMemberPath(
  fn: FunctionNode,
  binding: Node,
  parents: Parents,
): string[] | undefined {
  const memberPath: string[] = [];
  for (
    let current: Node | undefined = fn;
    current && current !== binding;
    current = parents.get(current)
  ) {
    const parent = parents.get(current);
    if (parent?.type !== "Property" && parent?.type !== "MethodDefinition") continue;
    const key = definitionKey(parent);
    if (key === undefined) return undefined;
    memberPath.unshift(String(key));
  }
  const assigned = parents.get(fn);
  if (assigned?.type === "AssignmentExpression") {
    let target: Node = assigned.left;
    while (target.type === "MemberExpression") {
      const key = propertyKeyOrIndex(target.property, target.computed);
      if (key === undefined) return undefined;
      memberPath.unshift(key);
      target = target.object;
    }
  }
  return memberPath;
}

// Where `start` ends up after following local aliases (`const b = a`).
function followAliases(start: Node | null, parents: Parents): Node | null {
  let value = start;
  const aliases = new Set<Node>();
  while (value?.type === "Identifier" && !aliases.has(value)) {
    aliases.add(value);
    value = resolveLocalValue(value, parents);
  }
  return value;
}

// Whether `new Class().method()` cannot reach the method: the constructor returns another object
// or an earlier `Class.prototype.method = ...` replaced it.
function instanceMethodShadowed(
  state: FlowToTemplate,
  instance: NodeOf<"NewExpression">,
  original: Node,
  method: NodeOf<"MethodDefinition">,
): boolean {
  const { parents, binding } = state;
  const classBody =
    binding.type === "ClassDeclaration" || binding.type === "ClassExpression"
      ? binding.body.body
      : [];
  const constructorMethod = classBody.find(
    (entry) => entry.type === "MethodDefinition" && entry.kind === "constructor",
  );
  if (
    constructorMethod?.type === "MethodDefinition" &&
    constructorMethod.value.body?.body.some(
      (statement) =>
        statement.type === "ReturnStatement" &&
        isOneOf(unwrapExpression(statement.argument, VALUE_WRAPPERS)?.type, [
          "ObjectExpression",
          "ArrayExpression",
          "NewExpression",
          "CallExpression",
        ]),
    )
  )
    return true;
  const methodName = definitionKey(method);
  const root = rootOf(instance, parents);
  return scriptNodesOfType(root, "AssignmentExpression").some((write) => {
    if (write.start >= original.start) return false;
    const member = unwrapExpression(write.left, VALUE_WRAPPERS);
    if (member.type !== "MemberExpression") return false;
    const prototype = unwrapExpression(member.object, VALUE_WRAPPERS);
    if (prototype.type !== "MemberExpression") return false;
    const owner = unwrapExpression(prototype.object, VALUE_WRAPPERS);
    return (
      memberName(member) === methodName &&
      memberName(prototype) === "prototype" &&
      owner.type === "Identifier" &&
      resolveLocalBinding(write, owner.name, parents) === binding &&
      containingFunction(write, parents) === containingFunction(original, parents) &&
      writeDominatesReference(
        write,
        original,
        containingFunction(original, parents) ?? root,
        parents,
      )
    );
  });
}

function matchesCallee(state: FlowToTemplate, original: Node): boolean {
  const {
    program,
    fn,
    parents,
    method,
    binding,
    memberPath,
    nativeInvocations,
    capturedReferences,
  } = state;
  let callee: Node | null | undefined = original;
  if (original.type === "MemberExpression" && invocationMethod(original)) {
    const target = followAliases(
      resolveLocalValue(original.object, parents, new Set(), [], program),
      parents,
    );
    if (target === fn) {
      nativeInvocations.add(original);
      callee = original.object;
    }
  }
  if (!memberPath.length && callee.type === "MemberExpression") {
    const captured = resolveLocalValue(callee, parents, new Set(), [], program);
    if (captured && followAliases(captured, parents) === fn) {
      capturedReferences.set(original, captured);
      return true;
    }
  }
  const path = [...memberPath];
  const visited = new Set<Node>();
  let captured: Node | undefined;
  while (callee) {
    callee = unwrapExpression(callee, VALUE_WRAPPERS);
    if (callee.type === "MemberExpression") {
      if (!path.length || propertyKeyOrIndex(callee.property, callee.computed) !== path.pop())
        return false;
      callee = callee.object;
      continue;
    }
    if (method && !method.static && callee.type === "NewExpression") {
      if (instanceMethodShadowed(state, callee, original, method)) return false;
      callee = callee.callee;
      continue;
    }
    if (callee.type !== "Identifier") return false;
    const local = resolveLocalBinding(parents.has(callee) ? callee : program, callee.name, parents);
    if (local === binding) {
      if (path.length) return false;
      if (captured) capturedReferences.set(original, captured);
      return true;
    }
    if (!local || visited.has(local) || local.type !== "VariableDeclarator") return false;
    visited.add(local);
    const reference = parents.has(callee) ? callee : UNBOUNDED_REFERENCE;
    const owner = containingFunction(local, parents) ?? program;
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

// Whether `new fn()` yields something the template renders: a returned object or the instance.
function constructedValueFlows(
  state: FlowToTemplate,
  instanceWrite: NodeOf<"AssignmentExpression"> | null,
): boolean {
  const { fn, source, parents } = state;
  let returnsObject = false;
  let replacesInstance = false;
  for (const statement of scriptNodesOfType(fn.body, "ReturnStatement")) {
    if (containingFunction(statement, parents) !== fn) continue;
    const value = resolveLocalValue(statement.argument, parents);
    if (value && !constructorReturnsPrimitive(value, parents)) replacesInstance = true;
    if (
      value &&
      isOneOf(value.type, [
        "ObjectExpression",
        "ArrayExpression",
        "FunctionExpression",
        "ArrowFunctionExpression",
        "NewExpression",
      ]) &&
      contributesToReturn(source, fn, parents, new Set(), statement.argument ?? undefined)
    )
      returnsObject = true;
  }
  return returnsObject || (instanceWrite !== null && !replacesInstance);
}

// Whether a write after the function's own assignment and before `reference` replaces it.
function replacedBefore(
  state: FlowToTemplate,
  call: Node,
  reference: Node | { readonly start: number },
  template: boolean,
): boolean {
  const { program, fn, parents, binding, memberPath, nativeInvocations } = state;
  const callee =
    call.type === "CallExpression" || call.type === "NewExpression" ? call.callee : undefined;
  const assignment = parents.get(fn);
  const invokedPath: (string | null)[] =
    callee && nativeInvocations.has(callee) && callee.type === "MemberExpression"
      ? [...memberPath, invocationMethod(callee)]
      : memberPath;
  return scriptNodesOfType(program, "AssignmentExpression").some((write) => {
    if (
      write.operator !== "=" ||
      (assignment?.type === "AssignmentExpression" && write.start <= assignment.start) ||
      (binding.type !== "FunctionDeclaration" && write.start <= binding.start) ||
      write.start >= reference.start
    )
      return false;
    let target: Node = write.left;
    const path: string[] = [];
    while (target.type === "MemberExpression") {
      const key = propertyKeyOrIndex(target.property, target.computed);
      if (key === undefined) return false;
      path.unshift(key);
      target = target.object;
    }
    if (target.type !== "Identifier" || !path.every((key, index) => invokedPath[index] === key))
      return false;
    if (
      resolveLocalBinding(write, target.name, parents) !== binding &&
      resolveLocalValue(target, parents) !== fn
    )
      return false;
    const owner = containingFunction(write, parents);
    if (owner !== (template ? null : containingFunction(call, parents))) return false;
    return writeDominatesReference(write, reference, owner ?? program, parents);
  });
}

function reachesCall(state: FlowToTemplate, call: Node, template = false): boolean {
  const { program, fn, source, parents, getter, nativeInvocations, capturedReferences } = state;
  const callee =
    call.type === "CallExpression" || call.type === "NewExpression" ? call.callee : undefined;
  const instanceWrite = constructorWrite(source, fn, parents);
  if (instanceWrite && call.type !== "NewExpression" && !contributesToReturn(source, fn, parents))
    return false;
  if (call.type === "NewExpression" && !constructedValueFlows(state, instanceWrite)) return false;
  const capturedKey = getter ? call : callee;
  const captured = capturedKey && capturedReferences.get(capturedKey);
  const reference: Node | { readonly start: number } =
    captured ?? (template ? { start: Infinity } : call);
  const assignment = parents.get(fn);
  if (
    assignment?.type === "AssignmentExpression" &&
    (assignment.start >= reference.start ||
      !writeDominatesReference(
        assignment,
        reference,
        containingFunction(assignment, parents) ?? program,
        parents,
      ))
  )
    return false;
  if (call.type === "CallExpression" || call.type === "NewExpression") {
    const nativeMethod =
      nativeInvocations.has(call.callee) && call.callee.type === "MemberExpression"
        ? invocationMethod(call.callee)
        : null;
    const overridden = defaultIsOverridden(state, fn, source, (pattern) =>
      parameterValue(
        pattern,
        fn,
        call,
        parents,
        nativeMethod,
        call.arguments.some(
          (argument) =>
            matchesCallee(state, argument) && resultCallbackCall(fn, parents, argument) === call,
        ),
      ),
    );
    if (overridden) return false;
  }
  return !replacedBefore(state, call, reference, template);
}

function templateCallFlows(state: FlowToTemplate, functionName: string): boolean {
  const { program, fn, source, renderedReferences, parents, getter, binding } = state;
  return (
    resolveLocalBinding(program, functionName, parents) === binding &&
    renderedReferences.some((reference) => {
      let callee: Node = reference;
      for (
        let parent = templateParent(callee);
        parent?.type === "MemberExpression" &&
        parent.object === callee &&
        !(getter && matchesCallee(state, callee));
        parent = templateParent(callee)
      )
        callee = parent;
      let call: Node;
      if (getter) call = callee;
      else {
        const parent = templateParent(callee);
        if (
          (parent?.type !== "CallExpression" && parent?.type !== "NewExpression") ||
          parent.callee !== callee
        )
          return false;
        call = parent;
      }
      return (
        matchesCallee(state, callee) &&
        reachesCall(state, call, true) &&
        projectionIncludes(source, fn, call, parents) &&
        (!fn.generator ||
          isConsumedIterator(
            call,
            templateParent,
            () => !resolveLocalBinding(program, "Array", parents),
            () => reachesFirstYield(source, fn, parents),
          )) &&
        (!fn.async ||
          asyncResultIsConsumed(
            call,
            templateParent,
            () => !resolveLocalBinding(program, "Promise", parents),
          ))
      );
    })
  );
}

// Returns true when the site renders, false to skip its subtree, undefined to keep scanning.
function visitSite(state: FlowToTemplate, { node, variable }: RenderFlowSite): boolean | undefined {
  const { fn, seen, source, renderedReferences, parents, getter } = state;
  const callback =
    node.type === "CallExpression" &&
    node.arguments.some(
      (argument) =>
        matchesCallee(state, argument) && resultCallbackCall(fn, parents, argument) === node,
    );
  const matches = getter
    ? node.type === "MemberExpression" && (callback || matchesCallee(state, node))
    : node.type !== "MemberExpression" && (callback || matchesCallee(state, node.callee));
  if (
    !matches ||
    !reachesCall(state, node) ||
    isInactivePath(node, containingFunction(node, parents), parents)
  )
    return undefined;
  if (
    fn.generator &&
    !isConsumedIterator(
      node,
      (current) => parents.get(current),
      (call) => !resolveLocalBinding(call, "Array", parents),
      () => reachesFirstYield(source, fn, parents),
    )
  )
    return false;
  for (const result of fn.async ? resultAliases(node, parents) : [node]) {
    const owner = containingFunction(result, parents);
    let resultVariable = result === node ? variable : null;
    if (result !== node) {
      for (
        let current: Node | undefined = result;
        current && current !== owner;
        current = parents.get(current)
      ) {
        if (current.type === "VariableDeclarator" || current.type === "AssignmentExpression") {
          resultVariable = current;
          break;
        }
      }
    }
    if (
      fn.async &&
      !asyncResultIsConsumed(
        result,
        (current) => parents.get(current),
        (aggregate) => !resolveLocalBinding(aggregate, "Promise", parents),
      )
    )
      continue;
    if (
      resultVariable &&
      (!owner || contributesToReturn(result, owner, parents)) &&
      renderedReferences.some((reference) =>
        resultVariableRenders(state, result, resultVariable, reference),
      )
    )
      return true;
    if (
      owner &&
      owner !== fn &&
      contributesToReturn(result, owner, parents) &&
      functionFlowsToTemplate(state, owner, new Set(seen), result, renderedReferences)
    )
      return true;
  }
  return undefined;
}

// Whether the rendered `reference` reads the variable `result` is stored in, as the traced value.
function resultVariableRenders(
  state: FlowToTemplate,
  result: Node,
  variable: ResultVariable,
  reference: Identifier,
): boolean {
  const { program, fn, source, parents } = state;
  const target = variable.type === "VariableDeclarator" ? variable.id : variable.left;
  const global = resolveLocalBinding(program, reference.name, parents);
  return (
    patternBinds(target, reference.name) &&
    !!global &&
    global ===
      (variable.type === "AssignmentExpression"
        ? resolveLocalBinding(variable, reference.name, parents)
        : variable) &&
    !hasPriorAliasWrite(reference, global, program, parents, variable) &&
    (!fn.generator || generatorSlotIncludes(source, fn, variable, reference, parents)) &&
    projectionIncludes(result, variable, reference, parents, [source, fn])
  );
}
