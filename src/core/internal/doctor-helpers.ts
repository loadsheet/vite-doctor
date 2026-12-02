import type { DoctorHelpers, NuxtProjectInfo } from "../primitives.js";
import { loadVueCompilerSfc } from "./lazy-parsers.js";
import { lineColumnAt } from "./line-index.js";
import { vueModuleScopeForStatement } from "./sfc.js";
import {
  findTemplateAttribute,
  findTemplateDirective,
  parseTemplateExpression,
  templateAstFromDescriptor,
  templateExpressionReferences,
  TemplateNodeType,
  walkTemplate,
} from "./template.js";
import { getNodeVisitorKeys } from "./visitor-keys.js";

export function createHelpers(): DoctorHelpers {
  return {
    rangeFromOffsets(file, source, start, end = start) {
      return { start, end, ...lineColumnAt(source, start) };
    },
    isInSetupLikeContext() {
      return false;
    },
    isClientOnlyExecutionContext(node, source, nuxt) {
      return isClientOnlyExecutionContext(node, source, nuxt);
    },
    isTypeOnlyContext(node) {
      return isTypeOnlyContext(node);
    },
    hasLocalBinding(node) {
      return hasLocalBinding(node);
    },
    isTypeofOperand(node) {
      return isTypeofOperand(node);
    },
    getNodeName(node) {
      return getNodeName(node);
    },
    getCalleeName(node) {
      return getCalleeName(node);
    },
    isCall(node, name) {
      return (node as any)?.type === "CallExpression" && (!name || getCalleeName(node) === name);
    },
    report(ctx, node, diagnostic, metadata) {
      ctx.report(diagnostic, {
        ...metadata,
        file: metadata.file ?? ctx.file.path,
        range: metadata.range ?? (node ? ctx.range(node) : undefined),
      });
    },
    hasVueDirective(element, name, argument) {
      return findTemplateDirective(element, name, argument) !== undefined;
    },
    hasVueAttribute(element, name) {
      return findTemplateAttribute(element, name) !== undefined;
    },
    getStaticVueAttributeValue(element, name) {
      return findTemplateAttribute(element, name)?.value?.content ?? null;
    },
    parseTemplateExpression,
    isNuxtServerFile(relativePath) {
      return relativePath.startsWith("server/") || relativePath.startsWith("app/server/");
    },
    isLikelyEventHandler(text, offset) {
      const before = text.slice(Math.max(0, offset - 180), offset);
      return /function\s+on[A-Z]\w+|const\s+on[A-Z]\w+\s*=|@click|v-on:click|addEventListener|onMounted\s*\(/.test(
        before,
      );
    },
  };
}

const CLIENT_LIFECYCLE_CALLEES = new Set([
  "onMounted",
  "onBeforeMount",
  "onUnmounted",
  "onBeforeUnmount",
  "onNuxtReady",
  "onPrehydrate",
]);

const CLIENT_EVENT_CALLEES = new Set([
  "addEventListener",
  "window.addEventListener",
  "document.addEventListener",
  "useEventListener",
  "onKeyDown",
  "onKeyUp",
  "onKeyStroke",
  "onClickOutside",
  "onLongPress",
  "usePointerSwipe",
  "useSwipe",
  "useIntersectionObserver",
  "useResizeObserver",
]);

const WATCH_CALLEES = ["watch", "watchEffect", "watchPostEffect"];
// ofetch runs these around every request, including the ones useFetch() makes during SSR.
const FETCH_INTERCEPTORS = new Set([
  "onRequest",
  "onRequestError",
  "onResponse",
  "onResponseError",
]);
const TIMER_CALLBACK_CALLEES = new Set([
  "setTimeout",
  "setInterval",
  "requestAnimationFrame",
  "requestIdleCallback",
]);

function isClientOnlyExecutionContext(
  node: unknown,
  source: string,
  nuxt?: NuxtProjectInfo,
  seenCallChain = new Set<string>(),
): boolean {
  const parents = getDoctorParents(node);
  if (hasClientGuard(node, (test) => isClientGuardTest(test, source))) return true;
  if (
    parents.some((parent) => {
      const callee = getCalleeName(parent);
      return (
        !!callee &&
        (CLIENT_LIFECYCLE_CALLEES.has(callee) ||
          CLIENT_EVENT_CALLEES.has(callee) ||
          callee.endsWith(".addEventListener"))
      );
    })
  )
    return true;

  const functionAncestors = parents.filter((parent) => isFunctionLike(parent));
  if (!functionAncestors.length) return false;

  return functionAncestors.some((functionAncestor) => {
    if (isClientOnlyNuxtHookCallback(functionAncestor, nuxt)) return true;
    if (isClientOnlyCallback(functionAncestor, source)) return true;
    if (isClientOnlyComponentOption(functionAncestor, source, nuxt)) return true;
    if (isDeferredVueWatcherCallback(functionAncestor, source, nuxt)) return true;
    if (isComputedSetter(functionAncestor)) return true;
    const propertyName = getObjectPropertyKeyName(functionAncestor);
    if (propertyName && /^on[A-Z]/.test(propertyName) && !FETCH_INTERCEPTORS.has(propertyName))
      return true;
    const name = getFunctionLikeName(functionAncestor);
    return (
      !!name &&
      (isTemplateEventHandlerReference(source, name) ||
        isReturnedComposableFunction(functionAncestor) ||
        isOnlyCalledFromClientOnlyContext(
          name,
          functionAncestor,
          parents.at(-1),
          source,
          nuxt,
          seenCallChain,
        ))
    );
  });
}

export function isClientGuardedExecution(
  node: unknown,
  isClientFlag: (test: any) => boolean,
): boolean {
  const serverTruthy = (test: unknown) => {
    const value = unwrapTsExpression(test);
    return (
      isTruthyOnServer(value) ||
      (value?.type === "UnaryExpression" &&
        value.operator === "!" &&
        isClientFlag(unwrapTsExpression(value.argument)))
    );
  };
  return hasClientGuard(node, (test) => isProvenClientGuard(test, isClientFlag), serverTruthy);
}

function hasClientGuard(
  node: unknown,
  guard: (test: unknown) => boolean,
  serverTruthy = isTruthyOnServer,
): boolean {
  return (
    getDoctorParents(node).some(
      (parent) =>
        isClientGuardAncestor(parent, node, guard, serverTruthy) ||
        isShortCircuitedByClientGuard(parent, node, guard, serverTruthy),
    ) || isAfterServerExit(node, serverTruthy)
  );
}

function getDoctorParents(node: unknown): DoctorParent[] {
  if (!node || typeof node !== "object") return [];
  const object = node as { __doctorParent?: unknown };
  const parent = object.__doctorParent;
  const cached = doctorParentChains.get(object);
  if (cached && cached.parent === parent) return cached.parents;

  const parents: DoctorParent[] = [];
  const seen = new Set<unknown>();
  let current = parent;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const typed = current as DoctorParent;
    parents.push(typed);
    current = typed.__doctorParent;
  }
  doctorParentChains.set(object, { parent, parents });
  return parents;
}

type DoctorParent = { type?: string; __doctorParent?: unknown };

const doctorParentChains = new WeakMap<object, { parent: unknown; parents: DoctorParent[] }>();

function isClientGuardAncestor(
  parent: unknown,
  node: unknown,
  guard: (test: unknown) => boolean = isClientGuardTest,
  serverTruthy = isTruthyOnServer,
): boolean {
  const value = parent as any;
  if (value?.type !== "IfStatement" && value?.type !== "ConditionalExpression") return false;
  if (value.consequent && isDescendantOf(node, value.consequent)) return guard(value.test);
  return !!value.alternate && isDescendantOf(node, value.alternate) && serverTruthy(value.test);
}

function isShortCircuitedByClientGuard(
  parent: unknown,
  node: unknown,
  guard: (test: unknown) => boolean = isClientGuardTest,
  serverTruthy = isTruthyOnServer,
): boolean {
  const value = parent as any;
  if (value?.type !== "LogicalExpression") return false;
  if (node !== value.right && !isDescendantOf((node as any)?.__doctorParent, value.right))
    return false;
  // `import.meta.client && x` and `import.meta.server || x` both evaluate x only on the client.
  if (value.operator === "||") return serverTruthy(value.left);
  return value.operator === "&&" && guard(value.left);
}

// Only `const` and getter-only `computed()` bindings count, so no later write can fill them on the server.
function isEmptyOnServer(node: unknown, seen = new Set<unknown>()): boolean {
  const value = unwrapTsExpression(node);
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen = new Set(seen);
  seen.add(value);
  switch (value.type) {
    case "Literal":
      return !value.regex && !value.value;
    case "Identifier":
      if (value.name === "undefined") return !hasLocalBinding(value);
      return (
        isWatchedValueEmptyOnServer(value, seen) || isEmptyOnServer(constInitializer(value), seen)
      );
    case "UnaryExpression":
      return value.operator === "void";
    case "LogicalExpression":
      return value.operator === "&&"
        ? isEmptyOnServer(value.left, seen) || isEmptyOnServer(value.right, seen)
        : isEmptyOnServer(value.left, seen) && isEmptyOnServer(value.right, seen);
    case "ConditionalExpression":
      return (
        isEmptyOnServer(value.alternate, seen) &&
        (isEmptyOnServer(value.test, seen) || isEmptyOnServer(value.consequent, seen))
      );
    case "MemberExpression":
    case "StaticMemberExpression": {
      const name = getRuntimeFlagName(value);
      if (
        name === "import.meta.client" ||
        name === "import.meta.browser" ||
        name === "process.client"
      )
        return true;
      if (value.computed || getNodeName(value.property) !== "value") return false;
      const object = unwrapTsExpression(value.object);
      if (object?.type !== "Identifier") return false;
      const init = unwrapTsExpression(constInitializer(object));
      if (isVueCall(init, "useTemplateRef")) return true;
      if (!isVueCall(init, "computed") || init.arguments?.length !== 1) return false;
      return functionResultIsEmptyOnServer(init.arguments[0], seen);
    }
    default:
      return false;
  }
}

function isTruthyOnServer(node: unknown): boolean {
  const value = unwrapTsExpression(node);
  if (value?.type === "UnaryExpression" && value.operator === "!")
    return isEmptyOnServer(value.argument);
  if (value?.type === "LogicalExpression" && value.operator === "||")
    return isTruthyOnServer(value.left) || isTruthyOnServer(value.right);
  const name = getRuntimeFlagName(value);
  return name === "import.meta.server" || name === "process.server";
}

function getRuntimeFlagName(node: any): string | null {
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const object = node.object;
  if (object?.type === "MetaProperty")
    return `${object.meta?.name}.${object.property?.name}.${node.property?.name}`;
  if (object?.type === "Identifier" && object.name === "process" && hasLocalBinding(object))
    return null;
  return getNodeName(node);
}

function isVueCall(node: any, api: string): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapTsExpression(node.callee);
  const namespace =
    callee?.type === "MemberExpression" && !callee.computed && getNodeName(callee.property) === api;
  const identifier = namespace ? callee.object : callee;
  if (identifier?.type !== "Identifier") return false;
  if (!hasLocalBinding(identifier)) return !namespace && identifier.name === api;
  return namedImportSource(identifier, api, namespace) === "vue";
}

export function namedImportSource(
  identifier: any,
  api: string,
  namespace = false,
): string | undefined {
  if (identifier?.type !== "Identifier") return;
  for (const scope of getDoctorParents(identifier) as any[]) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    if (scope.type !== "Program") return;
    return scope.body.find(
      (statement: any) =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.specifiers.some(
          (specifier: any) =>
            specifier.local?.name === identifier.name &&
            specifier.importKind !== "type" &&
            (namespace
              ? specifier.type === "ImportNamespaceSpecifier"
              : specifier.type === "ImportSpecifier" && getNodeName(specifier.imported) === api),
        ),
    )?.source?.value;
  }
}

function functionResultIsEmptyOnServer(fn: unknown, seen: Set<unknown>): boolean {
  const value = fn as any;
  if (!isFunctionLike(value) || value.async || value.generator) return false;
  if (value.body?.type !== "BlockStatement") return isEmptyOnServer(value.body, seen);
  const returns: any[] = [];
  walkAst(value.body, (node) => {
    const current = node as any;
    if (
      current.type === "ReturnStatement" &&
      getDoctorParents(current).find((parent) => isFunctionLike(parent)) === value
    )
      returns.push(current);
  });
  return returns.every(
    (statement) =>
      !statement.argument ||
      isEmptyOnServer(statement.argument, new Set(seen)) ||
      isAfterServerExit(statement) ||
      getDoctorParents(statement).some(
        (parent) =>
          (parent as any).type === "IfStatement" &&
          isDescendantOf(statement, (parent as any).consequent) &&
          isEmptyOnServer((parent as any).test, new Set(seen)),
      ),
  );
}

function isAfterServerExit(node: unknown, serverTruthy = isTruthyOnServer): boolean {
  let child = node as any;
  for (const parent of getDoctorParents(node) as any[]) {
    if (isFunctionLike(parent)) return false;
    if (Array.isArray(parent.body)) {
      const index = parent.body.indexOf(child);
      for (const statement of parent.body.slice(0, Math.max(0, index))) {
        if (
          statement.type === "IfStatement" &&
          alwaysExits(statement.consequent) &&
          serverTruthy(statement.test)
        )
          return true;
      }
    }
    child = parent;
  }
  return false;
}

function alwaysExits(statement: any): boolean {
  if (statement?.type === "ReturnStatement" || statement?.type === "ThrowStatement") return true;
  return statement?.type === "BlockStatement" && statement.body.some(alwaysExits);
}

function constInitializer(identifier: any): any {
  const declarator = constDeclarator(identifier);
  return declarator?.id.type === "Identifier" ? declarator.init : null;
}

function constDeclarator(identifier: any): any {
  for (let scope = identifier.__doctorParent; scope; scope = scope.__doctorParent) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    if (!Array.isArray(scope.body)) return null;
    for (let statement of scope.body) {
      if (statement?.type === "ExportNamedDeclaration") statement = statement.declaration;
      if (statement?.type !== "VariableDeclaration") continue;
      const declarator = statement.declarations.find((item: any) => {
        if (item.id?.type === "Identifier") return item.id.name === identifier.name;
        const names = new Set<string>();
        addPatternNames(item.id, names);
        return names.has(identifier.name);
      });
      if (declarator) return statement.kind === "const" ? declarator : null;
    }
    return null;
  }
  return null;
}

function unwrapTsExpression(node: unknown): any {
  let value = node as any;
  while (
    [
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      "TSTypeAssertion",
    ].includes(value?.type)
  )
    value = value.expression;
  return value;
}

function isDescendantOf(node: unknown, ancestor: unknown): boolean {
  let current = node as any;
  while (current && typeof current === "object") {
    if (current === ancestor) return true;
    current = current.__doctorParent;
  }
  return false;
}

function isClientGuardTest(node: unknown, source?: string): boolean {
  const test = unwrapTsExpression(node);
  if (isEmptyOnServer(test)) return true;
  if (test?.type === "LogicalExpression") {
    const left = isClientGuardTest(test.left, source);
    const right = isClientGuardTest(test.right, source);
    return test.operator === "&&" ? left || right : test.operator === "||" && left && right;
  }
  if (!source) return false;
  const text = source.slice(test?.start ?? 0, test?.end ?? 0);
  return (
    /^(?:isBrowser|isClient)(?:\(\))?$/.test(text) ||
    /^typeof\s+(window|document|localStorage|sessionStorage|navigator)\s*!==?\s*["']undefined["']$/.test(
      text,
    )
  );
}

function isProvenClientGuard(node: unknown, isClientFlag: (test: any) => boolean): boolean {
  const test = unwrapTsExpression(node);
  if (isEmptyOnServer(test) || isClientFlag(test)) return true;
  if (test?.type === "LogicalExpression") {
    if (test.operator === "&&")
      return (
        isProvenClientGuard(test.left, isClientFlag) ||
        isProvenClientGuard(test.right, isClientFlag)
      );
    if (test.operator === "||")
      return (
        isProvenClientGuard(test.left, isClientFlag) &&
        isProvenClientGuard(test.right, isClientFlag)
      );
  }
  return (
    test?.type === "BinaryExpression" &&
    (test.operator === "!==" || test.operator === "!=") &&
    test.right?.type === "Literal" &&
    test.right.value === "undefined" &&
    test.left?.type === "UnaryExpression" &&
    test.left.operator === "typeof" &&
    test.left.argument?.type === "Identifier" &&
    /^(window|document|localStorage|sessionStorage)$/.test(test.left.argument.name) &&
    !hasLocalBinding(test.left.argument)
  );
}

function isFunctionLike(node: unknown): boolean {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
    (node as any)?.type,
  );
}

function isClientOnlyCallback(functionNode: unknown, source: string): boolean {
  const parent = (functionNode as any)?.__doctorParent;
  if (!parent || parent.type !== "CallExpression") return false;
  const callee = getCalleeName(parent);
  if (!callee) return false;
  if (CLIENT_LIFECYCLE_CALLEES.has(callee) || CLIENT_EVENT_CALLEES.has(callee)) return true;
  if (callee.endsWith(".addEventListener")) return true;
  const before = source.slice(Math.max(0, parent.start - 80), parent.start);
  return /@[\w:-]+\s*=|v-on:[\w:-]+\s*=/.test(before);
}

export function isClientOnlyNuxtHookCallback(value: unknown, nuxt?: NuxtProjectInfo): boolean {
  return (
    isNuxtClientHookProperty(value, nuxt) ||
    isNuxtClientHookCallback(value, (value as any)?.__doctorParent, nuxt)
  );
}

function isNuxtClientHookCallback(value: unknown, call: any, nuxt?: NuxtProjectInfo): boolean {
  const member = call?.callee;
  const hook = call?.arguments?.[0];
  if (
    call?.type !== "CallExpression" ||
    member?.type !== "MemberExpression" ||
    member.computed ||
    !["hook", "hookOnce"].includes(member.property?.name) ||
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

function mayRunHookOnServer(call: any, event: string, nuxt?: NuxtProjectInfo): boolean {
  const program = (getDoctorParents(call) as any[]).find((parent) => parent.type === "Program");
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

function collectHookDispatchEvidence(program: any, nuxt?: NuxtProjectInfo): HookDispatchEvidence {
  const evidence: HookDispatchEvidence = {
    unknown: false,
    events: new Set(),
    remappedEvents: new Set(),
  };
  const isReceiver = (value: any) => isNuxtAppValue(value, nuxt, 0, true);
  const writesMember = (target: any): boolean => {
    const node = unwrapTsExpression(target);
    switch (node?.type) {
      case "MemberExpression": {
        const name = hookMemberName(node);
        return (name === undefined || hookMembers.has(name)) && isReceiver(node.object);
      }
      case "ObjectPattern":
        return node.properties.some((prop: any) =>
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
  walkAst(program, (node: any) => {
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
          isClientGuardAncestor(parent, node) || isShortCircuitedByClientGuard(parent, node),
      ) ||
      isAfterServerExit(node)
    )
      return;
    if (unknown) evidence.unknown = true;
    if (event !== undefined) evidence.events.add(event);
    for (const name of remappedEvents ?? []) evidence.remappedEvents.add(name);
  });
  return evidence;
}

function directHookCall(member: any) {
  let call = member.__doctorParent;
  while (call && unwrapTsExpression(call) === member) call = call.__doctorParent;
  if (call?.type === "CallExpression" && unwrapTsExpression(call.callee) === member) return call;
}

function dispatchedHookName(member: any, method: string): string | undefined {
  const call = directHookCall(member);
  if (!call) return;
  const index = method === "callHookWith" ? 1 : 0;
  if (index && call.arguments[0]?.type === "SpreadElement") return;
  return staticHookName(call.arguments[index]);
}

function staticHookName(node: any): string | undefined {
  let value = unwrapTsExpression(node);
  if (value?.type === "Identifier") value = unwrapTsExpression(constInitializer(value));
  if (value?.type === "Literal" && typeof value.value === "string") return value.value;
}

function remappedHookNames(member: any, method: string): string[] | undefined {
  const input = unwrapTsExpression(directHookCall(member)?.arguments[0]);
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

function hookMemberName(node: any): string | undefined {
  if (!node.computed) return node.property?.name;
  let key = unwrapTsExpression(node.property);
  if (key?.type === "Identifier") key = unwrapTsExpression(constInitializer(key));
  return key?.type === "Literal" ? String(key.value) : undefined;
}

function hookReceiverEscapes(node: any): boolean {
  let value = node;
  let parent = value.__doctorParent;
  while (parent && unwrapTsExpression(parent) === node) {
    value = parent;
    parent = value.__doctorParent;
  }
  if (parent?.type === "MemberExpression" && parent.object === value) return false;
  if (parent?.type === "VariableDeclarator" && parent.init === value) {
    const declaration = parent.__doctorParent;
    if (
      declaration?.kind !== "const" ||
      declaration.__doctorParent?.type === "ExportNamedDeclaration"
    )
      return true;
    return (
      parent.id.type !== "Identifier" &&
      (parent.id.type !== "ObjectPattern" ||
        parent.id.properties.some(
          (prop: any) =>
            prop.type !== "Property" ||
            prop.computed ||
            prop.value?.type !== "Identifier" ||
            (hookMembers.has(getNodeName(prop.key) ?? "") && getNodeName(prop.key) !== "hooks"),
        ))
    );
  }
  if (parent?.type === "Property" && parent.__doctorParent?.type === "ObjectPattern") return false;
  return true;
}

function isNuxtAppValue(
  value: unknown,
  nuxt?: NuxtProjectInfo,
  depth = 0,
  allowHooks = false,
): boolean {
  if (depth > 4) return false;
  const node = unwrapTsExpression(value);
  if (isNuxtAppCall(node, "useNuxtApp", nuxt)) return true;
  if (
    allowHooks &&
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property?.name === "hooks"
  )
    return isNuxtAppValue(node.object, nuxt, depth + 1);
  if (node?.type !== "Identifier") return false;

  const scope = (getDoctorParents(node) as any[]).find((parent) =>
    scopeBindings(parent).has(node.name),
  );
  if (!scope) return false;
  if (
    isFunctionLike(scope) &&
    scope.params?.[0]?.type === "Identifier" &&
    scope.params[0].name === node.name
  ) {
    if (isParameterReassigned(scope, node.name)) return false;
    const parent = scope.__doctorParent;
    if (isNuxtAppCall(parent, "defineNuxtPlugin", nuxt) && parent.arguments[0] === scope)
      return true;
    const options = parent?.__doctorParent;
    const call = options?.__doctorParent;
    return (
      parent?.type === "Property" &&
      parent.kind === "init" &&
      !parent.computed &&
      parent.value === scope &&
      getNodeName(parent.key) === "setup" &&
      options?.type === "ObjectExpression" &&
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
      (prop: any) =>
        prop.type === "Property" &&
        !prop.computed &&
        getNodeName(prop.key) === "hooks" &&
        prop.value?.type === "Identifier" &&
        prop.value.name === node.name,
    ) &&
    isNuxtAppValue(declarator.init, nuxt, depth + 1)
  );
}

const reassignedParameterCache = new WeakMap<object, boolean>();

function isParameterReassigned(scope: any, name: string): boolean {
  const cached = reassignedParameterCache.get(scope);
  if (cached !== undefined) return cached;
  let reassigned = false;
  const checkWrite = (pattern: any) => {
    const names = new Set<string>();
    addPatternNames(unwrapTsExpression(pattern), names);
    if (!names.has(name)) return;
    reassigned =
      (getDoctorParents(pattern) as any[]).find((parent) => scopeBindings(parent).has(name)) ===
      scope;
  };
  walkAst(scope, (node: any) => {
    if (reassigned) return;
    if (node.type === "AssignmentExpression") checkWrite(node.left);
    if (node.type === "UpdateExpression") checkWrite(node.argument);
    if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
      if (node.left.type !== "VariableDeclaration") checkWrite(node.left);
      else if (node.left.kind === "var") {
        for (const declarator of node.left.declarations) checkWrite(declarator.id);
      }
    }
    if (node.type === "VariableDeclarator" && node.init && node.__doctorParent?.kind === "var")
      checkWrite(node.id);
  });
  reassignedParameterCache.set(scope, reassigned);
  return reassigned;
}

function isNuxtAppCall(node: any, api: string, nuxt?: NuxtProjectInfo): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapTsExpression(node.callee);
  const appSource =
    /^(?:#app|nuxt\/app|(?:.*\/)?nuxt\/dist\/app)(?:\/(?:index|nuxt)(?:\.[cm]?[jt]s)?)?$/;
  if (callee?.type === "MemberExpression" && !callee.computed) {
    return (
      getNodeName(callee.property) === api &&
      appSource.test(namedImportSource(callee.object, api, true) ?? "")
    );
  }
  if (callee?.type !== "Identifier") return false;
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
function isNuxtClientHookProperty(functionNode: unknown, nuxt?: NuxtProjectInfo): boolean {
  const property = (functionNode as any)?.__doctorParent;
  if (
    property?.type !== "Property" ||
    property.kind !== "init" ||
    property.value !== functionNode ||
    property.computed
  )
    return false;
  const hooks = property.__doctorParent?.__doctorParent;
  const options = hooks?.__doctorParent;
  const call = options?.__doctorParent;
  const event = String(property.key?.name ?? property.key?.value);
  return (
    hooks?.type === "Property" &&
    hooks.kind === "init" &&
    !hooks.computed &&
    getNodeName(hooks.key) === "hooks" &&
    isNuxtAppCall(call, "defineNuxtPlugin", nuxt) &&
    call.arguments?.[0] === options &&
    CLIENT_HOOK.test(event) &&
    !mayRunHookOnServer(call, event, nuxt)
  );
}

const CLIENT_LIFECYCLE_OPTIONS = new Set(["beforeMount", "mounted", "beforeUnmount", "unmounted"]);

function isClientOnlyComponentOption(
  functionNode: unknown,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const path = componentOptionPath(functionNode, source, nuxt);
  return path?.length === 1 && CLIENT_LIFECYCLE_OPTIONS.has(path[0]!);
}

/** The keys a function sits under in a component's options object, such as `["methods", "load"]`. */
function componentOptionPath(
  functionNode: unknown,
  source: string,
  nuxt?: NuxtProjectInfo,
): string[] | null {
  const path: string[] = [];
  let value = functionNode as any;
  for (let depth = 0; depth < 2; depth++) {
    const property = value?.__doctorParent;
    if (
      property?.type !== "Property" ||
      property.kind !== "init" ||
      property.value !== value ||
      property.computed
    )
      return null;
    const key = property.key?.name ?? property.key?.value;
    if (typeof key !== "string") return null;
    path.unshift(key);
    const object = property.__doctorParent;
    if (object?.type !== "ObjectExpression") return null;
    if (isComponentOptionsObject(object, source, nuxt)) return path;
    value = object;
  }
  return null;
}

function isComponentOptionsObject(object: any, source: string, nuxt?: NuxtProjectInfo): boolean {
  const parent = object.__doctorParent;
  if (parent?.type === "ExportDefaultDeclaration")
    return [...source.matchAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        match.index + match[0].indexOf(">") < parent.start &&
        parent.end <= match.index + match[0].lastIndexOf("</"),
    );
  if (parent?.type !== "CallExpression" || parent.arguments?.[0] !== object) return false;
  return (
    isFrameworkApiReference(
      parent.callee,
      "defineComponent",
      /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/,
      nuxt,
    ) ||
    isFrameworkApiReference(
      parent.callee,
      "defineNuxtComponent",
      /^(?:#app(?:\/composables\/component)?|nuxt\/app)$/,
      nuxt,
    )
  );
}

export function isFrameworkApiReference(
  node: unknown,
  api: string,
  origins: RegExp,
  nuxt?: NuxtProjectInfo,
): boolean {
  const callee = unwrapTsExpression(node);
  const namespace = callee?.type === "MemberExpression" && !callee.computed;
  const reference = namespace ? callee.object : callee;
  if (reference?.type !== "Identifier") return false;
  if (namespace && getNodeName(callee.property) !== api) return false;
  if (origins.test(namedImportSource(reference, api, namespace) ?? "")) return true;
  if (namespace || !nuxt || (nuxt.manifestPath && !nuxt.autoImportsAuthoritative)) return false;
  for (const [name, entry] of nuxt.autoImports) {
    if (entry.type || entry.name !== api || !origins.test(entry.from)) continue;
    if (namedImportSource(reference, name) === "#imports") return true;
    if (nuxt.autoImportEnabled && reference.name === name && !hasLocalBinding(reference))
      return true;
  }
  return false;
}

function isComputedSetter(functionNode: unknown): boolean {
  const property = (functionNode as any)?.__doctorParent;
  if (property?.type !== "Property") return false;
  if ((property.key?.name ?? property.key?.value) !== "set") return false;
  const objectExpression = property.__doctorParent;
  const call = objectExpression?.__doctorParent;
  return objectExpression?.type === "ObjectExpression" && getCalleeName(call) === "computed";
}

/**
 * During SSR component setup, Vue skips a watcher's getter and callback unless it runs
 * immediately (`immediate: true`, or a `watchEffect()` not flushed `post`) or flushes `sync`.
 * The argument must already be known to be a function; evaluating a value argument is eager.
 */
export function isDeferredVueWatcherCallback(
  argument: unknown,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const call = (argument as any)?.__doctorParent;
  if (call?.type !== "CallExpression") return false;
  const index = call.arguments?.indexOf(argument);
  if (index !== 0 && index !== 1) return false;
  const callee = WATCH_CALLEES.find((api) => isVueWatcherCall(call, api, nuxt));
  if (!callee || (callee !== "watch" && index !== 0)) return false;
  if (call.arguments.slice(0, index).some((item: any) => item?.type === "SpreadElement"))
    return false;
  if (!isSsrComponentSetup(call, source)) return false;
  if (callee === "watchPostEffect") return true;
  const options = unwrapTsExpression(call.arguments[callee === "watch" ? 2 : 1]);
  if (!options) return callee === "watch";
  if (options.type !== "ObjectExpression") return false;
  let flush: unknown = callee === "watch" ? "pre" : undefined;
  for (const property of options.properties ?? []) {
    if (property?.type !== "Property" || property.computed) return false;
    const key = property.key?.name ?? property.key?.value;
    const value = unwrapTsExpression(property.value);
    if (key === "flush") flush = value?.type === "Literal" ? value.value : null;
    if (key === "immediate" && !(value?.type === "Literal" && value.value === false)) return false;
  }
  return callee === "watch" ? flush === "pre" || flush === "post" : flush === "post";
}

function isVueWatcherCall(call: any, api: string, nuxt?: NuxtProjectInfo): boolean {
  const callee = unwrapTsExpression(call.callee);
  const namespace = callee?.type === "MemberExpression" && !callee.computed;
  const reference = namespace ? callee.object : callee;
  if (reference?.type !== "Identifier") return false;
  if (namespace && getNodeName(callee.property) !== api) return false;
  const vueSource = /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/;
  if (hasLocalBinding(reference)) {
    const source = namedImportSource(reference, api, namespace);
    if (source && vueSource.test(source)) return true;
    if (namespace || !nuxt) return false;
    return [...nuxt.autoImports].some(
      ([name, entry]) =>
        !entry.type &&
        entry.name === api &&
        vueSource.test(entry.from) &&
        namedImportSource(reference, name) === "#imports",
    );
  }
  if (namespace || !nuxt?.autoImportEnabled) return false;
  const entry = nuxt.autoImports.get(reference.name);
  return entry
    ? !entry.type && entry.name === api && vueSource.test(entry.from)
    : !nuxt.autoImportsAuthoritative && reference.name === api;
}

function isSsrComponentSetup(call: any, source: string): boolean {
  const owner = getDoctorParents(call).find(isFunctionLike) as any;
  if (!owner) {
    return [...source.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        /(?:^|\s)setup(?:\s|=|$)/.test(match[1]!) &&
        match.index + match[0].indexOf(">") < call.start &&
        call.end <= match.index + match[0].lastIndexOf("</"),
    );
  }
  const property = owner.__doctorParent;
  return (
    source.includes("<script") &&
    property?.type === "Property" &&
    property.value === owner &&
    !property.computed &&
    getNodeName(property.key) === "setup" &&
    property.__doctorParent?.__doctorParent?.type === "ExportDefaultDeclaration"
  );
}

/**
 * The value an immediate `watch(source, (value) => ...)` callback receives on its SSR run is the
 * source's value, so a source that is empty on the server makes that parameter empty too.
 */
function isWatchedValueEmptyOnServer(identifier: any, seen: Set<unknown>): boolean {
  for (const scope of getDoctorParents(identifier) as any[]) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    const call = scope.__doctorParent;
    if (
      !isFunctionLike(scope) ||
      scope.params?.[0]?.type !== "Identifier" ||
      scope.params[0].name !== identifier.name ||
      !isVueCall(call, "watch") ||
      call.arguments?.[1] !== scope
    )
      return false;
    let reassigned = false;
    walkAst(scope.body, (node) => {
      const value = node as any;
      reassigned ||=
        (value.type === "AssignmentExpression" || value.type === "UpdateExpression") &&
        getNodeName(value.left ?? value.argument) === identifier.name;
    });
    if (reassigned) return false;
    const source = unwrapTsExpression(call.arguments[0]);
    if (isFunctionLike(source)) return functionResultIsEmptyOnServer(source, seen);
    if (source?.type !== "Identifier") return false;
    const init = unwrapTsExpression(constInitializer(source));
    if (isVueCall(init, "useTemplateRef")) return true;
    return (
      isVueCall(init, "computed") &&
      init.arguments?.length === 1 &&
      functionResultIsEmptyOnServer(init.arguments[0], seen)
    );
  }
  return false;
}

function isReturnedComposableFunction(functionNode: unknown): boolean {
  const name = getFunctionLikeName(functionNode);
  if (!name) return false;
  const outer = getDoctorParents(functionNode).find((parent) => isFunctionLike(parent));
  const outerName = getFunctionLikeName(outer);
  if (!outerName?.startsWith("use")) return false;
  if (
    getDoctorParents(functionNode).some((parent) => {
      const value = parent as any;
      return (
        value?.type === "ReturnStatement" ||
        (value?.type === "Property" &&
          ((value.key?.name ?? value.key?.value) === name || value.value === functionNode))
      );
    })
  )
    return true;

  let returned = false;
  walkAst(outer, (node) => {
    const value = node as any;
    if (value?.type !== "ReturnStatement" || value.argument?.type !== "ObjectExpression") return;
    returned ||= value.argument.properties?.some((property: any) => {
      return (
        property?.type === "Property" &&
        ((property.key?.name ?? property.key?.value) === name ||
          (property.value?.type === "Identifier" && property.value.name === name))
      );
    });
  });
  return returned;
}

function isOnlyCalledFromClientOnlyContext(
  name: string,
  declaration: unknown,
  root: unknown,
  source: string,
  nuxt: NuxtProjectInfo | undefined,
  seen = new Set<string>(),
): boolean {
  return isOnlyCalledFromClientOnlyContextInner(name, declaration, root, source, nuxt, seen);
}

function isOnlyCalledFromClientOnlyContextInner(
  name: string,
  declaration: unknown,
  root: unknown,
  source: string,
  nuxt: NuxtProjectInfo | undefined,
  seen: Set<string>,
): boolean {
  if (!root || typeof root !== "object") return false;
  if (seen.has(name)) return false;
  const chain = new Set(seen).add(name);
  const declarationRange = getFunctionDeclarationRange(declaration);
  const isMethod = componentOptionPath(declaration, source, nuxt)?.[0] === "methods";
  // A template expression that renders it runs during SSR, and a method named in a string, such as
  // a `watch` handler, runs wherever Vue looks it up.
  if (isMethod && isTemplateRenderReference(source, name)) return false;
  const calls: any[] = [];
  let namedInString = false;
  walkAst(root, (node) => {
    const value = node as any;
    if (value?.type === "CallExpression" && getCalleeName(node) === name) calls.push(node);
    else if (value?.type === "Identifier" && value.name === name && isValueReference(value))
      calls.push(value);
    else if (isThisMemberReference(value, name)) calls.push(value);
    else if (isMethod && value?.type === "Literal" && value.value === name)
      namedInString ||= value.__doctorParent?.type === "Property";
  });
  if (namedInString) return false;
  const externalCalls = calls.filter(
    (call) => !isInsideDeclaration(call, declaration) && !isInsideRange(call, declarationRange),
  );
  if (!externalCalls.length) return false;
  return externalCalls.every((call) => {
    if (isClientOnlyExecutionContext(call, source, nuxt, chain)) return true;
    const parent = (call as any).__doctorParent;
    const callee = parent?.type === "CallExpression" ? getCalleeName(parent) : null;
    if (
      callee &&
      TIMER_CALLBACK_CALLEES.has(callee) &&
      isClientOnlyExecutionContext(parent, source, nuxt, chain)
    )
      return true;
    const caller = getDoctorParents(call).find((parent) => isFunctionLike(parent));
    const callerName = getFunctionLikeName(caller);
    return (
      !!callerName &&
      isOnlyCalledFromClientOnlyContextInner(callerName, caller, root, source, nuxt, chain)
    );
  });
}

/**
 * A bare use of a function, such as `onMounted(load)` or `{ load }`, that hands it to code which
 * may call it. Calls, declarations, property names, module specifiers, and types are not.
 */
function isValueReference(node: any): boolean {
  const parent = node.__doctorParent;
  if (!parent || getDeclaredName(node) || isTypeOnlyContext(node)) return false;
  switch (parent.type) {
    case "CallExpression":
    case "NewExpression":
      return parent.callee !== node;
    case "MemberExpression":
      return parent.computed || parent.object === node;
    case "Property":
      return parent.value === node || (parent.computed && parent.key === node);
    case "MethodDefinition":
    case "PropertyDefinition":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
      return false;
    default:
      return !(isFunctionLike(parent) && parent.params?.includes(node));
  }
}

function getDeclaredName(node: unknown): string | null {
  const value = node as any;
  if (value?.type === "FunctionDeclaration") return value.id?.name ?? null;
  if (value?.type === "VariableDeclarator" && value.id?.type === "Identifier") return value.id.name;
  if (value?.type === "Identifier") {
    const parent = value.__doctorParent;
    if (parent?.type === "FunctionDeclaration" && parent.id === value) return value.name;
    if (parent?.type === "VariableDeclarator" && parent.id === value) return value.name;
  }
  return null;
}

function isInsideDeclaration(node: unknown, declaration: unknown): boolean {
  let current = node as any;
  while (current && typeof current === "object") {
    if (current === declaration) return true;
    if (current.__doctorParent === declaration) return true;
    current = current.__doctorParent;
  }
  return false;
}

function getFunctionDeclarationRange(declaration: unknown): { start: number; end: number } | null {
  const node = declaration as any;
  if (typeof node?.start === "number" && typeof node?.end === "number")
    return { start: node.start, end: node.end };
  const parent = node?.__doctorParent;
  if (parent?.type === "VariableDeclarator") {
    const statement = parent.__doctorParent;
    if (typeof statement?.start === "number" && typeof statement?.end === "number")
      return { start: statement.start, end: statement.end };
  }
  return null;
}

function isInsideRange(node: unknown, range: { start: number; end: number } | null): boolean {
  const value = node as any;
  return (
    !!range &&
    typeof value?.start === "number" &&
    value.start >= range.start &&
    value.start <= range.end
  );
}

function walkAst(node: unknown, visit: (node: unknown) => void) {
  const stack = [node];
  const seen = new WeakSet<object>();
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const typed = current as any;
    if (!typed.type) continue;
    visit(typed);
    const keys = getNodeVisitorKeys(typed);
    for (let keyIndex = keys.length - 1; keyIndex >= 0; keyIndex--) {
      const value = typed[keys[keyIndex]];
      if (Array.isArray(value)) {
        for (let childIndex = value.length - 1; childIndex >= 0; childIndex--) {
          stack.push(value[childIndex]);
        }
      } else if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }
}

function getFunctionLikeName(functionNode: unknown): string | null {
  const node = functionNode as any;
  if (!node || typeof node !== "object") return null;
  if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") return node.id.name;
  const parent = node.__doctorParent;
  if (parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier")
    return parent.id.name;
  if (
    parent?.type === "Property" &&
    (parent.key?.type === "Identifier" || parent.key?.type === "Literal")
  )
    return String(parent.key.name ?? parent.key.value);
  return null;
}

function getObjectPropertyKeyName(functionNode: unknown): string | null {
  const parent = (functionNode as any).__doctorParent;
  if (
    parent?.type === "Property" &&
    (parent.key?.type === "Identifier" || parent.key?.type === "Literal")
  )
    return String(parent.key.name ?? parent.key.value);
  return null;
}

/** `this.load` handed on as a value, such as `addEventListener('scroll', this.load)`. */
function isThisMemberReference(node: any, name: string): boolean {
  if (node?.type !== "MemberExpression" || node.object?.type !== "ThisExpression") return false;
  const key = unwrapTsExpression(node.property);
  if (node.computed && key?.type !== "Literal") return true;
  return getNodeName(key) === name;
}

function isTemplateEventHandlerReference(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?:@|v-on:)[\\w:-]+\\s*=\\s*["'][^"']*\\b${escaped}\\b`).test(source))
    return false;
  // A render expression that also uses it runs during SSR, whatever the event handlers do.
  return !isTemplateRenderReference(source, name);
}

function isTemplateRenderReference(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (
    new RegExp(
      `\\{\\{[^}]*\\b${escaped}\\b|\\s(?::|#|v-(?!on\\b)[\\w-]+)[\\w:.\\[\\]-]*\\s*=\\s*("[^"]*\\b${escaped}\\b[^"]*"|'[^']*\\b${escaped}\\b[^']*')`,
    ).test(source)
  )
    return true;
  if (!/(?:[:@#]|v-[\w-]+:)\[/.test(source) || !/<template\b/.test(source)) return false;
  const { descriptor } = loadVueCompilerSfc().parse(source);
  const template = templateAstFromDescriptor(descriptor);
  if (!template) return true;
  let referenced = false;
  walkTemplate(template, (node) => {
    if (node.type !== TemplateNodeType.DIRECTIVE || !node.arg || node.arg.isStatic) return;
    const expression = parseTemplateExpression(node.arg);
    referenced ||=
      !expression || templateExpressionReferences(expression).some(({ id }) => id.name === name);
  });
  return referenced;
}

function isTypeOnlyContext(node: unknown): boolean {
  return getDoctorParents(node).some((parent) => {
    const type = parent?.type;
    if (
      (type === "ImportSpecifier" ||
        type === "ImportDefaultSpecifier" ||
        type === "ImportNamespaceSpecifier") &&
      (parent as any).importKind === "type"
    )
      return true;
    if (type === "ImportDeclaration" && (parent as any).importKind === "type") return true;
    return (
      typeof type === "string" &&
      ((type.startsWith("TS") &&
        ![
          "TSAsExpression",
          "TSSatisfiesExpression",
          "TSNonNullExpression",
          "TSTypeAssertion",
          "TSInstantiationExpression",
        ].includes(type)) ||
        type === "TypeAnnotation" ||
        type === "TypeAlias" ||
        type === "InterfaceDeclaration")
    );
  });
}

function hasLocalBinding(node: unknown): boolean {
  const value = node as any;
  if (value?.type !== "Identifier" || typeof value.name !== "string") return false;
  const parent = value.__doctorParent;
  // In an object expression shorthand (`({ document })`) the identifier is
  // shared by the key and value, but it is a reference to the global. Treat
  // the key as a binding only when the property belongs to an object pattern.
  if (
    parent?.type === "Property" &&
    parent.key === value &&
    !parent.computed &&
    (parent.parent ?? parent.__doctorParent)?.type === "ObjectPattern"
  )
    return true;
  let child = value;
  for (let scope = parent; scope; scope = scope.__doctorParent) {
    const bindingScope =
      scope.type === "Program" ? (vueModuleScopeForStatement(child) ?? scope) : scope;
    if (scopeBindings(bindingScope).has(value.name)) return true;
    child = scope;
  }
  return false;
}

const scopeBindingCache = new WeakMap<object, Set<string>>();

// Names a node declares into its own scope. Declarations anywhere in a scope shadow the global
// for every reference in it, before or after the declaration, so position does not matter here.
function scopeBindings(scope: any): Set<string> {
  if (!scope || typeof scope !== "object") return new Set();
  const cached = scopeBindingCache.get(scope);
  if (cached) return cached;
  const names = new Set<string>();
  switch (scope.type) {
    case "Program":
      addStatementBindings(scope.body, names, true);
      addHoistedVars(scope.body, names);
      break;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      if (scope.type === "FunctionExpression" && scope.id) addPatternNames(scope.id, names);
      for (const param of scope.params ?? []) addPatternNames(param, names);
      if (scope.body?.type === "BlockStatement") addHoistedVars(scope.body.body, names);
      break;
    case "ClassExpression":
    case "ClassDeclaration":
      if (scope.id) addPatternNames(scope.id, names);
      break;
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      addStatementBindings(scope.body, names, false);
      break;
    case "SwitchStatement":
      for (const switchCase of scope.cases ?? [])
        addStatementBindings(switchCase.consequent, names, false);
      break;
    case "ForStatement":
      if (scope.init?.kind !== "var") addDeclarationNames(scope.init, names);
      break;
    case "ForInStatement":
    case "ForOfStatement":
      if (scope.left?.kind !== "var") addDeclarationNames(scope.left, names);
      break;
    case "CatchClause":
      if (scope.param) addPatternNames(scope.param, names);
      break;
  }
  scopeBindingCache.set(scope, names);
  return names;
}

function addStatementBindings(statements: unknown, names: Set<string>, moduleScope: boolean) {
  if (!Array.isArray(statements)) return;
  for (let statement of statements) {
    if (
      (statement?.type === "ExportNamedDeclaration" ||
        statement?.type === "ExportDefaultDeclaration") &&
      statement.declaration
    )
      statement = statement.declaration;
    if (!statement) continue;
    if (moduleScope && statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.importKind !== "type") addPatternNames(specifier.local, names);
      }
      continue;
    }
    if (statement.type === "TSImportEqualsDeclaration") {
      if (statement.importKind !== "type") addPatternNames(statement.id, names);
      continue;
    }
    if (statement.type === "VariableDeclaration") {
      if (statement.kind !== "var") addDeclarationNames(statement, names);
      continue;
    }
    if (
      (statement.type === "FunctionDeclaration" ||
        statement.type === "ClassDeclaration" ||
        statement.type === "TSEnumDeclaration" ||
        (statement.type === "TSModuleDeclaration" && !statement.declare)) &&
      statement.id
    )
      addPatternNames(statement.id, names);
  }
}

// `var` hoists to the enclosing function or module through blocks, loops, and catch clauses.
function addHoistedVars(statements: unknown, names: Set<string>) {
  const visit = (node: any) => {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ClassDeclaration" ||
      node.type === "ClassExpression"
    )
      return;
    if (node.type === "VariableDeclaration") {
      if (node.kind === "var") addDeclarationNames(node, names);
      for (const declarator of node.declarations ?? []) visit(declarator.init);
      return;
    }
    for (const key of getNodeVisitorKeys(node)) {
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) visit(item);
      else visit(child);
    }
  };
  if (Array.isArray(statements)) for (const statement of statements) visit(statement);
}

function addDeclarationNames(declaration: any, names: Set<string>) {
  if (declaration?.type !== "VariableDeclaration") return;
  for (const declarator of declaration.declarations ?? []) addPatternNames(declarator.id, names);
}

function addPatternNames(pattern: any, names: Set<string>) {
  if (!pattern || typeof pattern !== "object") return;
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties ?? [])
        addPatternNames(property.type === "RestElement" ? property : property.value, names);
      return;
    case "ArrayPattern":
      for (const element of pattern.elements ?? []) addPatternNames(element, names);
      return;
    case "AssignmentPattern":
      addPatternNames(pattern.left, names);
      return;
    case "RestElement":
      addPatternNames(pattern.argument, names);
      return;
    case "TSParameterProperty":
      addPatternNames(pattern.parameter, names);
  }
}

function isTypeofOperand(node: unknown): boolean {
  const parent = (node as any)?.__doctorParent;
  return parent?.type === "UnaryExpression" && parent.operator === "typeof";
}

function getNodeName(node: unknown): string | null {
  const value = node as any;
  if (!value) return null;
  if (value.type === "Identifier") return value.name;
  if (value.type === "Literal") return String(value.value);
  if (value.type === "StaticMemberExpression" || value.type === "MemberExpression") {
    const object = getNodeName(value.object);
    const property = getNodeName(value.property);
    return object && property ? `${object}.${property}` : (object ?? property);
  }
  return null;
}

function getCalleeName(node: unknown): string | null {
  return getNodeName((node as any)?.callee);
}
