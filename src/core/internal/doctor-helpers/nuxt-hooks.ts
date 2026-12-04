// Nuxt app hooks: which hooks only run on the client, and how `nuxtApp` reaches them.
import type { NuxtProjectInfo } from "../../primitives.js";
import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
  parentOf,
  patternNames,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
} from "../../ast.js";
import {
  type CallExpression,
  constDeclarator,
  constInitializer,
  getCalleeName,
  getNodeName,
  hasLocalBinding,
  type MaybeNode,
  scopeBindings,
} from "./scope.js";
import {
  CLIENT_EVENT_CALLEES,
  CLIENT_LIFECYCLE_CALLEES,
  namedImportSource,
} from "./framework-calls.js";
import {
  getDoctorParents,
  type GuardContext,
  isAfterServerExit,
  isClientGuardAncestor,
  isShortCircuitedByClientGuard,
} from "./guard-context.js";
import { literalKeyValue } from "./server-values.js";
import { isValueReference } from "./client-context.js";

export function isClientOnlyCallback(functionNode: FunctionNode, source: string): boolean {
  const parent = parentOf(functionNode);
  if (parent?.type !== "CallExpression") return false;
  const callee = getCalleeName(parent);
  if (!callee) return false;
  if (CLIENT_LIFECYCLE_CALLEES.has(callee) || CLIENT_EVENT_CALLEES.has(callee)) return true;
  if (callee.endsWith(".addEventListener")) return true;
  const before = source.slice(Math.max(0, parent.start - 80), parent.start);
  return /@[\w:-]+\s*=|v-on:[\w:-]+\s*=/.test(before);
}

export function isClientOnlyNuxtHookCallback(value: Node, nuxt?: NuxtProjectInfo): boolean {
  return (
    isNuxtClientHookProperty(value, nuxt) || isNuxtClientHookCallback(value, parentOf(value), nuxt)
  );
}

function isNuxtClientHookCallback(value: Node, call: MaybeNode, nuxt?: NuxtProjectInfo): boolean {
  if (call?.type !== "CallExpression") return false;
  const member = call.callee;
  const hook = call.arguments.at(0);
  if (
    member.type !== "MemberExpression" ||
    member.computed ||
    !["hook", "hookOnce"].includes(member.property.name) ||
    call.arguments[1] !== value ||
    hook?.type !== "Literal" ||
    typeof hook.value !== "string" ||
    !CLIENT_HOOK.test(hook.value)
  )
    return false;
  return (
    isNuxtAppValue(member.object, nuxt, 0, true) && !mayRunHookOnServer(call, hook.value, nuxt)
  );
}

interface HookDispatchEvidence {
  unknown: boolean;
  events: Set<string>;
  remappedEvents: Set<string>;
}

const hookDispatchCache = new WeakMap<
  object,
  Map<NuxtProjectInfo | undefined, HookDispatchEvidence>
>();
const hookDispatchMethods = new Set(["callHook", "callHookWith", "callHookParallel"]);
const hookRemapMethods = new Set(["deprecateHook", "deprecateHooks"]);
const hookMembers = new Set([
  "hooks",
  "hook",
  "hookOnce",
  ...hookDispatchMethods,
  ...hookRemapMethods,
]);

function mayRunHookOnServer(call: Node, event: string, nuxt?: NuxtProjectInfo): boolean {
  const program = getDoctorParents(call).find((parent) => parent.type === "Program");
  if (!program) return true;
  let byProject = hookDispatchCache.get(program);
  if (!byProject) hookDispatchCache.set(program, (byProject = new Map()));
  let evidence = byProject.get(nuxt);
  if (!evidence) {
    evidence = collectHookDispatchEvidence(program, nuxt);
    byProject.set(nuxt, evidence);
  }
  return evidence.unknown || evidence.events.has(event) || evidence.remappedEvents.has(event);
}

function collectHookDispatchEvidence(program: Node, nuxt?: NuxtProjectInfo): HookDispatchEvidence {
  const evidence: HookDispatchEvidence = {
    unknown: false,
    events: new Set(),
    remappedEvents: new Set(),
  };
  const context: GuardContext = { source: "", nuxt };
  const isReceiver = (value: MaybeNode) => isNuxtAppValue(value, nuxt, 0, true);
  const writesMember = (target: MaybeNode): boolean => {
    const node = unwrapExpression(target, TYPE_AND_PARENS);
    switch (node?.type) {
      case "MemberExpression": {
        const name = hookMemberName(node);
        return (name === undefined || hookMembers.has(name)) && isReceiver(node.object);
      }
      case "ObjectPattern":
        return node.properties.some((prop) =>
          writesMember(prop.type === "Property" ? prop.value : prop),
        );
      case "ArrayPattern":
        return node.elements.some(writesMember);
      case "RestElement":
        return writesMember(node.argument);
      case "AssignmentPattern":
        return writesMember(node.left);
      default:
        return false;
    }
  };
  walk(program, (node) => {
    if (evidence.unknown) return;
    let unknown = false;
    if (node.type === "AssignmentExpression") unknown = writesMember(node.left);
    if (
      node.type === "UpdateExpression" ||
      (node.type === "UnaryExpression" && node.operator === "delete")
    )
      unknown = writesMember(node.argument);
    if (node.type === "ForInStatement" || node.type === "ForOfStatement")
      unknown = writesMember(node.left);
    let event: string | undefined;
    let remappedEvents: string[] | undefined;
    if (node.type === "MemberExpression" && isReceiver(node.object)) {
      const name = hookMemberName(node);
      if (name === undefined) {
        unknown = true;
      } else if (hookRemapMethods.has(name)) {
        remappedEvents = remappedHookNames(node, name);
        unknown = remappedEvents === undefined;
      } else if (hookDispatchMethods.has(name)) {
        event = dispatchedHookName(node, name);
        unknown = event === undefined;
      }
    }
    if (
      (node.type === "CallExpression" ||
        node.type === "MemberExpression" ||
        (node.type === "Identifier" && isValueReference(node))) &&
      isReceiver(node)
    )
      unknown ||= hookReceiverEscapes(node);
    if (!unknown && event === undefined && remappedEvents === undefined) return;
    const parents = getDoctorParents(node);
    if (
      parents.some(
        (parent) =>
          isClientGuardAncestor(parent, node, context) ||
          isShortCircuitedByClientGuard(parent, node, context),
      ) ||
      isAfterServerExit(node, context)
    )
      return;
    if (unknown) evidence.unknown = true;
    if (event !== undefined) evidence.events.add(event);
    for (const name of remappedEvents ?? []) evidence.remappedEvents.add(name);
  });
  return evidence;
}

function directHookCall(member: Node): CallExpression | undefined {
  let call = parentOf(member);
  while (call && unwrapExpression(call, TYPE_AND_PARENS) === member) call = parentOf(call);
  return call?.type === "CallExpression" &&
    unwrapExpression(call.callee, TYPE_AND_PARENS) === member
    ? call
    : undefined;
}

function dispatchedHookName(member: Node, method: string): string | undefined {
  const call = directHookCall(member);
  if (!call) return;
  const index = method === "callHookWith" ? 1 : 0;
  if (index && call.arguments.at(0)?.type === "SpreadElement") return;
  return staticHookName(call.arguments.at(index));
}

function staticHookName(node: MaybeNode): string | undefined {
  let value = unwrapExpression(node, TYPE_AND_PARENS);
  if (value?.type === "Identifier")
    value = unwrapExpression(constInitializer(value), TYPE_AND_PARENS);
  return value?.type === "Literal" && typeof value.value === "string" ? value.value : undefined;
}

function remappedHookNames(member: Node, method: string): string[] | undefined {
  const input = unwrapExpression(directHookCall(member)?.arguments.at(0), TYPE_AND_PARENS);
  if (method === "deprecateHook") {
    const name = staticHookName(input);
    return name === undefined || name === "__proto__" ? undefined : [name];
  }
  if (input?.type !== "ObjectExpression") return;
  const names: string[] = [];
  for (const property of input.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init") return;
    const name = getNodeName(property.key);
    if (name === null || name === "__proto__") return;
    names.push(name);
  }
  return names;
}

function hookMemberName(node: NodeOf<"MemberExpression">): string | undefined {
  if (!node.computed) return node.property.name;
  let key: MaybeNode = unwrapExpression(node.property, TYPE_AND_PARENS);
  if (key.type === "Identifier") key = unwrapExpression(constInitializer(key), TYPE_AND_PARENS);
  return key?.type === "Literal" ? String(key.value) : undefined;
}

function hookReceiverEscapes(node: Node): boolean {
  let value = node;
  let parent = parentOf(value);
  while (parent && unwrapExpression(parent, TYPE_AND_PARENS) === node) {
    value = parent;
    parent = parentOf(value);
  }
  if (parent?.type === "MemberExpression" && parent.object === value) return false;
  if (parent?.type === "VariableDeclarator" && parent.init === value) {
    const declaration = parentOf(parent);
    if (
      declaration?.type !== "VariableDeclaration" ||
      declaration.kind !== "const" ||
      parentOf(declaration)?.type === "ExportNamedDeclaration"
    )
      return true;
    return (
      parent.id.type !== "Identifier" &&
      (parent.id.type !== "ObjectPattern" ||
        parent.id.properties.some(
          (prop) =>
            prop.type !== "Property" ||
            prop.computed ||
            prop.value.type !== "Identifier" ||
            (hookMembers.has(getNodeName(prop.key) ?? "") && getNodeName(prop.key) !== "hooks"),
        ))
    );
  }
  if (parent?.type === "Property" && parentOf(parent)?.type === "ObjectPattern") return false;
  return true;
}

function isNuxtAppValue(
  value: MaybeNode,
  nuxt?: NuxtProjectInfo,
  depth = 0,
  allowHooks = false,
): boolean {
  if (depth > 4) return false;
  const node = unwrapExpression(value, TYPE_AND_PARENS);
  if (isNuxtAppCall(node, "useNuxtApp", nuxt)) return true;
  if (
    allowHooks &&
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property.name === "hooks"
  )
    return isNuxtAppValue(node.object, nuxt, depth + 1);
  if (node?.type !== "Identifier") return false;
  const name = node.name;

  const scope = getDoctorParents(node).find((parent) => scopeBindings(parent).has(name));
  if (!scope) return false;
  const firstParam = isFunctionNode(scope) ? scope.params.at(0) : undefined;
  if (isFunctionNode(scope) && firstParam?.type === "Identifier" && firstParam.name === name) {
    if (isParameterReassigned(scope, name)) return false;
    const parent = parentOf(scope);
    if (
      parent?.type === "CallExpression" &&
      isNuxtAppCall(parent, "defineNuxtPlugin", nuxt) &&
      parent.arguments[0] === scope
    )
      return true;
    const options = parentOf(parent);
    const call = parentOf(options);
    return (
      parent?.type === "Property" &&
      parent.kind === "init" &&
      !parent.computed &&
      parent.value === scope &&
      getNodeName(parent.key) === "setup" &&
      options?.type === "ObjectExpression" &&
      call?.type === "CallExpression" &&
      isNuxtAppCall(call, "defineNuxtPlugin", nuxt) &&
      call.arguments[0] === options
    );
  }
  const declarator = constDeclarator(node);
  if (declarator?.id.type === "Identifier")
    return isNuxtAppValue(declarator.init, nuxt, depth + 1, allowHooks);
  return (
    allowHooks &&
    declarator?.id.type === "ObjectPattern" &&
    declarator.id.properties.some(
      (prop) =>
        prop.type === "Property" &&
        !prop.computed &&
        getNodeName(prop.key) === "hooks" &&
        prop.value.type === "Identifier" &&
        prop.value.name === name,
    ) &&
    isNuxtAppValue(declarator.init, nuxt, depth + 1)
  );
}

const reassignedParameterCache = new WeakMap<object, boolean>();

function isParameterReassigned(scope: FunctionNode, name: string): boolean {
  const cached = reassignedParameterCache.get(scope);
  if (cached !== undefined) return cached;
  let reassigned = false;
  const checkWrite = (pattern: Node) => {
    if (!patternNames(unwrapExpression(pattern, TYPE_AND_PARENS)).includes(name)) return;
    reassigned =
      getDoctorParents(pattern).find((parent) => scopeBindings(parent).has(name)) === scope;
  };
  walk(scope, (node) => {
    if (reassigned) return;
    if (node.type === "AssignmentExpression") checkWrite(node.left);
    if (node.type === "UpdateExpression") checkWrite(node.argument);
    if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
      if (node.left.type !== "VariableDeclaration") checkWrite(node.left);
      else if (node.left.kind === "var") {
        for (const declarator of node.left.declarations) checkWrite(declarator.id);
      }
    }
    if (node.type === "VariableDeclarator" && node.init) {
      const declaration = parentOf(node);
      if (declaration?.type === "VariableDeclaration" && declaration.kind === "var")
        checkWrite(node.id);
    }
  });
  reassignedParameterCache.set(scope, reassigned);
  return reassigned;
}

export function isNuxtAppCall(node: MaybeNode, api: string, nuxt?: NuxtProjectInfo): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  const appSource =
    /^(?:#app|nuxt\/app|(?:.*\/)?nuxt\/dist\/app)(?:\/(?:index|nuxt|composables\/router)(?:\.[cm]?[jt]s)?)?$/;
  if (callee.type === "MemberExpression" && !callee.computed) {
    return (
      getNodeName(callee.property) === api &&
      appSource.test(namedImportSource(callee.object, api, true) ?? "")
    );
  }
  if (callee.type !== "Identifier") return false;
  const runtime = nuxt?.runtimeAutoImportEntries;
  const isNuxtEntry = (entry: NonNullable<NuxtProjectInfo["autoImportEntries"]>[number]) =>
    !entry.type &&
    entry.name === api &&
    (appSource.test(entry.from) || (entry.from === "#imports" && entry.kind === "nuxt"));
  const isNuxtImport = (name: string) => {
    if (nuxt?.autoImportHasResolver) return false;
    const entry = runtime
      ? runtime.find((entry) => (entry.as ?? entry.name) === name)
      : nuxt?.autoImports.get(name);
    return entry
      ? isNuxtEntry(entry)
      : !runtime && !!nuxt && !nuxt.autoImportsAuthoritative && name === api;
  };
  if (hasLocalBinding(callee)) {
    const source = namedImportSource(callee, api);
    if (appSource.test(source ?? "") || (source === "#imports" && isNuxtImport(api))) return true;
    if (nuxt?.autoImportHasResolver) return false;
    for (const entry of runtime ?? nuxt?.autoImports.values() ?? []) {
      const name = entry.as ?? entry.name;
      if (isNuxtEntry(entry) && namedImportSource(callee, name) === "#imports") return true;
    }
    return false;
  }
  return !!nuxt?.autoImportEnabled && isNuxtImport(callee.name);
}

const CLIENT_HOOK =
  /^(app:beforeMount|app:mounted|page:loading:end|page:finish|page:transition:finish)$/;

// `defineNuxtPlugin({ hooks: { 'app:mounted'() {} } })`
function isNuxtClientHookProperty(functionNode: Node, nuxt?: NuxtProjectInfo): boolean {
  const property = parentOf(functionNode);
  if (
    property?.type !== "Property" ||
    property.kind !== "init" ||
    property.value !== functionNode ||
    property.computed
  )
    return false;
  const hooks = parentOf(parentOf(property));
  const options = parentOf(hooks);
  const call = parentOf(options);
  const event = String(literalKeyValue(property.key));
  return (
    hooks?.type === "Property" &&
    hooks.kind === "init" &&
    !hooks.computed &&
    getNodeName(hooks.key) === "hooks" &&
    call?.type === "CallExpression" &&
    isNuxtAppCall(call, "defineNuxtPlugin", nuxt) &&
    call.arguments[0] === options &&
    CLIENT_HOOK.test(event) &&
    !mayRunHookOnServer(call, event, nuxt)
  );
}
