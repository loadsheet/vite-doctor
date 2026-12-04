import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import { walkScriptLocal } from "../../../../core/rule-authoring.js";
import { localEvidence, storageComposableCallSites } from "../nuxt/browser-global-callers.js";
import { getRenderedReferences } from "../nuxt/execution-evidence.js";
import { storageRendersOnServer } from "../nuxt/storage-render-context.js";
import { isRenderedTemplateName } from "../nuxt/shared.js";
import {
  isFunctionNode,
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";
import {
  boundIdentifier,
  type Call,
  DEFERRED_CALLBACKS,
  directCalleeName,
  functionName,
  type Identifier,
  isDiscarded,
  isInsideCallback,
  isReference,
  isWithin,
  isWriteOnly,
  type KeyValue,
  memberOf,
  type Owner,
  ownerFunction,
  storageFieldKey,
} from "./syntax.js";

// Callbacks that run during setup and feed rendered state, so a storage read inside them
// still reaches the hydrating render. Effects only feed it when they assign state.
const RENDER_CALLBACKS = new Set(["computed", "reactiveComputed"]);

const EFFECT_CALLBACKS = new Set(["watchEffect", "watchSyncEffect"]);

function reachesRender(
  ctx: RuleContext,
  call: Call,
  identifiers: Identifier[],
  depth = 0,
): boolean {
  const binding = boundIdentifier(call);
  if (!binding) return !isDiscarded(call);
  if (depth > 4) return false;
  const owner = ownerFunction(binding);
  if (owner?.type === "Program" && !ctx.file.relativePath.endsWith(".vue")) return true;
  if (owner?.type === "Program" && isRenderedTemplateName(ctx, binding.name)) return true;
  return identifiers.some(
    (identifier) =>
      identifier !== binding &&
      identifier.name === binding.name &&
      isReference(identifier) &&
      isWithin(identifier, owner) &&
      isRenderReference(ctx, identifier, owner, identifiers, depth),
  );
}

type StorageRenderEvidence = { render: "none" | "partial" | "rendered"; setupRead: boolean };

export function storageRenderEvidence(
  ctx: RuleContext,
  program: Program,
  call: Call,
  identifiers: Identifier[],
  calls: Call[],
): StorageRenderEvidence {
  const binding = boundIdentifier(call);
  const owner = ownerFunction(call);
  const refs = binding ? storageReferences(program, binding) : [];
  const setupRead = refs.some((reference) => readsStorageInSetup(reference, owner, calls));
  if (ctx.file.isVueSfc) {
    return { render: reachesRender(ctx, call, identifiers) ? "rendered" : "none", setupRead };
  }
  const parent = parentOf(call);
  const assigned =
    parent?.type === "AssignmentExpression" &&
    parent.operator === "=" &&
    parent.right === call &&
    parent.left.type === "Identifier"
      ? parent.left
      : binding;
  const paths = new Set<KeyValue | null>();
  const referencesToStorage: Node[] = assigned ? storageReferences(program, assigned) : [call];
  for (const node of referencesToStorage) {
    const path = returnedField(node, owner);
    if (path !== undefined) paths.add(path);
  }
  const localSetupRead =
    setupRead || referencesToStorage.some((node) => readsStorageInSetup(node, owner, calls));
  const consumers = paths.size && owner ? storageComposableCallSites(ctx, owner) : undefined;
  if (!consumers?.sites.length)
    return {
      render: reachesRender(ctx, call, identifiers) ? "partial" : "none",
      setupRead: localSetupRead,
    };

  let partial =
    consumers.partial ||
    referencesToStorage.some(
      (node) =>
        returnedField(node, owner) === undefined &&
        node !== assigned &&
        !isWriteOnly(node) &&
        !isInsideCallback(node, DEFERRED_CALLBACKS),
    );
  let eager = localSetupRead;
  let rendered = false;
  let hasServerCaller = false;
  for (const { source, node } of consumers.sites) {
    // Storage call sites are script calls; only a rendered template use has no oxc node.
    if (!isNode(node)) continue;
    if (!storageRendersOnServer(ctx, source.file) || isInsideCallback(node, DEFERRED_CALLBACKS))
      continue;
    hasServerCaller = true;
    const sourceIdentifiers: Identifier[] = [];
    const sourceCalls: Call[] = [];
    walkScriptLocal(source.program, (node) => {
      if (node.type === "Identifier") sourceIdentifiers.push(node);
      if (node.type === "CallExpression") sourceCalls.push(node);
    });
    const sourceOwner = ownerFunction(node);
    const templateNames = getRenderedReferences(ctx, undefined, source.template);
    const sourceCtx = { ...ctx, file: { ...ctx.file, templateAst: source.template } };
    if (sourceOwner?.type !== "Program") partial = true;
    for (const field of paths) {
      const target = resultReferences(source.program, node, field, templateNames);
      if (!target) {
        partial = true;
        continue;
      }
      rendered ||= target.rendered;
      const setupRead = target.references.some((reference) =>
        readsStorageInSetup(reference, sourceOwner, sourceCalls),
      );
      eager ||= setupRead;
      partial ||= setupRead;
      for (const reference of target.references) {
        if (isWriteOnly(reference)) continue;
        const computed = computedCall(ownerFunction(reference));
        const binding = computed && boundIdentifier(computed);
        if (binding && isRenderedTemplateName(sourceCtx, binding.name)) rendered = true;
        else if (isRenderReference(sourceCtx, reference, sourceOwner, sourceIdentifiers, 0))
          partial = true;
      }
    }
  }
  partial = hasServerCaller ? partial : consumers.partial;
  return { render: rendered ? "rendered" : partial ? "partial" : "none", setupRead: eager };
}

function storageReferences(program: Node, identifier: Identifier) {
  const evidence = localEvidence(program);
  const binding = evidence.binding(identifier)?.node;
  return binding ? evidence.references(binding).filter(isReference) : [];
}

function returnedField(node: Node, owner: Owner | undefined): KeyValue | null | undefined {
  let result = node;
  let field: KeyValue | null | undefined = null;
  const property = parentOf(result);
  const object = parentOf(property);
  if (
    property?.type === "Property" &&
    property.value === result &&
    object?.type === "ObjectExpression"
  ) {
    field = storageFieldKey(property);
    if (field === undefined) return undefined;
    result = object;
  }
  const parent = parentOf(result);
  if (
    parent?.type === "ReturnStatement" &&
    parent.argument === result &&
    ownerFunction(parent) === owner
  )
    return field;
  if (owner?.type === "ArrowFunctionExpression" && owner.body === result) return field;
  return undefined;
}

function resultReferences(
  program: Program,
  call: Node,
  field: KeyValue | null,
  templateNames: Identifier[],
): { references: Node[]; rendered: boolean } | undefined {
  const parent = parentOf(call);
  if (parent?.type === "ExpressionStatement") return { references: [], rendered: false };
  const member = field !== null ? memberOf(call, field) : undefined;
  if (member) return { references: [member], rendered: false };
  if (parent?.type !== "VariableDeclarator" || parent.init !== call) return undefined;
  const pattern = parent.id;
  if (pattern.type === "ObjectPattern" && field !== null) {
    if (pattern.properties.some((option) => option.type !== "Property" || option.computed))
      return undefined;
    const option = pattern.properties.find((option) => storageFieldKey(option) === field);
    const binding = option?.type === "Property" ? option.value : undefined;
    if (!binding) return { references: [], rendered: false };
    if (binding.type !== "Identifier") return undefined;
    return {
      references: storageReferences(program, binding),
      rendered: templateNames.some((ref) => ref.name === binding.name),
    };
  }
  if (pattern.type !== "Identifier") return undefined;
  const refs = storageReferences(program, pattern);
  const templateRefs = templateNames.filter((ref) => ref.name === pattern.name);
  if (field === null) return { references: refs, rendered: templateRefs.length > 0 };
  if (
    refs.some((ref) => {
      const parent = parentOf(ref);
      return parent?.type !== "MemberExpression" || parent.object !== ref || parent.computed;
    })
  )
    return undefined;
  return {
    references: refs.flatMap((ref) => memberOf(ref, field) ?? []),
    rendered: templateRefs.some((ref) => {
      const parent = parentOf(ref);
      return (
        memberOf(ref, field) !== undefined || parent?.type !== "MemberExpression" || parent.computed
      );
    }),
  };
}

function readsStorageInSetup(
  node: Node,
  owner: Owner | undefined,
  calls: Call[],
  seen = new Set<Node>(),
): boolean {
  const read = parentOf(node);
  const unwrapsRef =
    read?.type === "CallExpression" &&
    read.arguments[0] === node &&
    ["unref", "toValue"].includes(directCalleeName(read));
  if (
    !(memberOf(node, "value") || unwrapsRef) ||
    isWriteOnly(node) ||
    isInsideCallback(node, DEFERRED_CALLBACKS)
  )
    return false;
  const scope = ownerFunction(node);
  if (scope === owner) return true;
  return calledDuringSetup(scope, owner, calls, seen);
}

function calledDuringSetup(
  scope: Owner | undefined,
  owner: Owner | undefined,
  calls: Call[],
  seen: Set<Node>,
): boolean {
  if (!scope || seen.has(scope) || ownerFunction(scope) !== owner) return false;
  seen.add(scope);
  const name = functionName(scope);
  return Boolean(
    name &&
    calls.some(
      (call) =>
        directCalleeName(call) === name &&
        !isInsideCallback(call, DEFERRED_CALLBACKS) &&
        (ownerFunction(call) === owner ||
          calledDuringSetup(ownerFunction(call), owner, calls, seen)),
    ),
  );
}

function isRenderReference(
  ctx: RuleContext,
  identifier: Node,
  owner: Owner | undefined,
  identifiers: Identifier[],
  depth: number,
) {
  const parent = parentOf(identifier);
  const assignment = parentOf(parent);
  if (
    parent?.type === "MemberExpression" &&
    parent.object === identifier &&
    assignment?.type === "AssignmentExpression" &&
    assignment.operator === "=" &&
    assignment.left === parent
  )
    return false;
  let child = identifier;
  for (let current = parent; current && current !== owner; current = parentOf(current)) {
    if (current.type === "CallExpression" && directCalleeName(current) === "watch") {
      if (current.arguments[0] === child) return false;
    }
    if (current.type === "CallExpression" && isConsoleCall(current)) return false;
    if (isFunctionNode(current)) {
      const computed = computedCall(current);
      // A computed() is lazy, so its storage read only matters when the computed is rendered.
      if (computed) return reachesRender(ctx, computed, identifiers, depth + 1);
      if (!isRenderCallback(current, ctx, identifiers)) return false;
    }
    child = current;
  }
  return true;
}

function isConsoleCall(call: Call) {
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "console"
  );
}

function computedCall(fn: Node | undefined): Call | undefined {
  const parent = parentOf(fn);
  if (parent?.type === "CallExpression" && parent.arguments[0] === fn)
    return RENDER_CALLBACKS.has(directCalleeName(parent)) ? parent : undefined;
  if (parent?.type === "Property" && storageFieldKey(parent) === "get" && parent.value === fn) {
    const object = parentOf(parent);
    const call = parentOf(object);
    if (
      call?.type === "CallExpression" &&
      call.arguments[0] === object &&
      directCalleeName(call) === "computed"
    )
      return call;
  }
  return undefined;
}

function isRenderCallback(fn: FunctionNode, ctx: RuleContext, identifiers: Identifier[]) {
  const parent = parentOf(fn);
  return (
    parent?.type === "CallExpression" &&
    parent.arguments[0] === fn &&
    EFFECT_CALLBACKS.has(directCalleeName(parent)) &&
    assignsState(fn, ctx, identifiers)
  );
}

// Writes to `state.value` or `store.field` can feed the render; writes to plain locals cannot.
function assignsState(fn: FunctionNode, ctx: RuleContext, identifiers: Identifier[]) {
  let assigns = false;
  walkScriptLocal(fn.body, (node) => {
    const target =
      node.type === "AssignmentExpression"
        ? node.left
        : node.type === "UpdateExpression"
          ? node.argument
          : undefined;
    const unwrapped = unwrapExpression(target, TYPE_AND_PARENS);
    if (unwrapped?.type === "MemberExpression") assigns = true;
    if (unwrapped?.type === "Identifier" && isRenderedTemplateName(ctx, unwrapped.name)) {
      const declaration = identifiers.find((identifier) => {
        const parent = parentOf(identifier);
        return (
          identifier.name === unwrapped.name &&
          parent?.type === "VariableDeclarator" &&
          parent.id === identifier
        );
      });
      if (declaration && !isWithin(declaration, fn)) assigns = true;
    }
  });
  return assigns;
}
