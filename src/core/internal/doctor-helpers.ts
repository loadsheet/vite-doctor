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
import {
  type FunctionNode,
  isFunctionNode,
  isNode,
  isNodeOf,
  type Node,
  type NodeOf,
  parentOf,
  patternNames,
  hasNode,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
} from "../ast.js";

type MaybeNode = Node | null | undefined;
type Identifier = NodeOf<"Identifier">;
type CallExpression = NodeOf<"CallExpression">;

export function createHelpers(): DoctorHelpers {
  return {
    rangeFromOffsets(file, source, start, end = start) {
      return { start, end, ...lineColumnAt(source, start) };
    },
    isInSetupLikeContext() {
      return false;
    },
    isClientOnlyExecutionContext(node, source, options) {
      return (
        isNode(node) &&
        isClientOnlyExecutionContext(node, {
          source,
          ...(options && "autoImports" in options ? { nuxt: options } : options),
        })
      );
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
      return isNodeOf(node, "CallExpression") && (!name || getCalleeName(node) === name);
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
      return /function\s+on[A-Z]\w+|const\s+on[A-Z]\w+\s*=|@click|v-on:click|addEventListener/.test(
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

type GuardContext = {
  source: string;
  nuxt?: NuxtProjectInfo;
  vueSfc?: boolean;
  initialRender?: boolean;
  availabilityGlobal?: string;
  provenClientFlag?: (test: Node) => boolean;
  /** Project evidence that a `.value` read is falsy during SSR, such as an unset `useState()`. */
  emptyOnServer?: (node: unknown, initialRender?: boolean) => boolean;
};

const sfcGuardFacts = new WeakMap<
  object,
  ReturnType<ReturnType<typeof loadVueCompilerSfc>["parse"]>
>();

function guardSfc(program: Node | undefined, context: GuardContext) {
  if (!program || !context.vueSfc) return;
  let facts = sfcGuardFacts.get(program);
  if (!facts) {
    facts = loadVueCompilerSfc().parse(context.source, { sourceMap: false });
    sfcGuardFacts.set(program, facts);
  }
  return facts;
}

function isClientOnlyExecutionContext(
  node: Node,
  context: GuardContext,
  seenCallChain = new Set<string>(),
): boolean {
  const { source } = context;
  const parents = getDoctorParents(node);
  if (hasClientGuard(node, context)) return true;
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

  const functionAncestors = parents.filter(isFunctionNode);
  if (!functionAncestors.length) return false;

  return functionAncestors.some((functionAncestor) => {
    if (isClientOnlyNuxtHookCallback(functionAncestor, context.nuxt)) return true;
    if (isClientOnlyCallback(functionAncestor, source)) return true;
    if (isClientOnlyComponentOption(functionAncestor, source, context.nuxt)) return true;
    if (isDeferredCallback(functionAncestor, context)) return true;
    const setter = computedSetterInvocations(functionAncestor, context);
    if (setter)
      return (
        !setter.mayEscape && setter.writes.every((write) => isProvenClientWrite(write, context))
      );
    const propertyName = propertyKeyName(parentOf(functionAncestor));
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
          context,
          seenCallChain,
        ))
    );
  });
}

export function isClientGuardedExecution(
  node: Node,
  context: Pick<GuardContext, "source" | "nuxt" | "vueSfc" | "emptyOnServer">,
  provenClientFlag: NonNullable<GuardContext["provenClientFlag"]>,
): boolean {
  return hasClientGuard(node, { ...context, provenClientFlag });
}

function hasClientGuard(node: Node, context: GuardContext): boolean {
  return (
    getDoctorParents(node).some(
      (parent) =>
        isClientGuardAncestor(parent, node, context) ||
        isShortCircuitedByClientGuard(parent, node, context),
    ) || isAfterServerExit(node, context)
  );
}

function getDoctorParents(node: unknown): Node[] {
  if (!isNode(node)) return [];
  const parent = parentOf(node);
  const cached = doctorParentChains.get(node);
  if (cached && cached.parent === parent) return cached.parents;

  const parents: Node[] = [];
  const seen = new Set<Node>();
  for (let current = parent; current && !seen.has(current); current = parentOf(current)) {
    seen.add(current);
    parents.push(current);
  }
  doctorParentChains.set(node, { parent, parents });
  return parents;
}

const doctorParentChains = new WeakMap<Node, { parent: Node | undefined; parents: Node[] }>();

function isClientGuardAncestor(parent: Node, node: Node, context: GuardContext): boolean {
  if (parent.type !== "IfStatement" && parent.type !== "ConditionalExpression") return false;
  if (isDescendantOf(node, parent.consequent)) return isClientGuardTest(parent.test, context);
  return (
    !!parent.alternate &&
    isDescendantOf(node, parent.alternate) &&
    isTruthyOnServer(parent.test, context)
  );
}

function isShortCircuitedByClientGuard(parent: Node, node: Node, context: GuardContext): boolean {
  if (parent.type !== "LogicalExpression") return false;
  if (node !== parent.right && !isDescendantOf(parentOf(node), parent.right)) return false;
  // `import.meta.client && x` and `import.meta.server || x` both evaluate x only on the client.
  if (parent.operator === "||") return isTruthyOnServer(parent.left, context);
  return parent.operator === "&&" && isClientGuardTest(parent.left, context);
}

/** Whether a literal is falsy: `false`, `0`, `""`, `null`, or `0n`. A regular expression never is. */
function isFalsyLiteralValue(node: NodeOf<"Literal">): boolean {
  // Only a RegExpLiteral has `regex`, and its `value` is null when the host cannot build it.
  const { regex, value }: { regex?: unknown; value: unknown } = node;
  return !regex && !value;
}

// Only `const` and getter-only `computed()` bindings count, so no later write can fill them on the server.
function isEmptyOnServer(node: MaybeNode, context: GuardContext, seen = new Set<Node>()): boolean {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (!value || seen.has(value)) return false;
  if (context.provenClientFlag?.(value)) return true;
  seen = new Set(seen);
  seen.add(value);
  switch (value.type) {
    case "Literal":
      return isFalsyLiteralValue(value);
    case "Identifier":
      if (value.name === "undefined") return !hasLocalBinding(value);
      return (
        isWatchedValueEmptyOnServer(value, context, seen) ||
        isEmptyOnServer(constInitializer(value), context, seen)
      );
    case "UnaryExpression":
      return value.operator === "void";
    case "BinaryExpression":
      return !context.initialRender && guardAvailabilityCheck(value, context) === "defined";
    case "LogicalExpression":
      return value.operator === "&&"
        ? isEmptyOnServer(value.left, context, seen) || isEmptyOnServer(value.right, context, seen)
        : ["||", "??"].includes(value.operator) &&
            isEmptyOnServer(value.left, context, seen) &&
            isEmptyOnServer(value.right, context, seen);
    case "ConditionalExpression":
      return (
        isEmptyOnServer(value.alternate, context, seen) &&
        (isEmptyOnServer(value.test, context, seen) ||
          isEmptyOnServer(value.consequent, context, seen))
      );
    case "MemberExpression": {
      const name = getRuntimeFlagName(value);
      if (
        name === "import.meta.client" ||
        name === "import.meta.browser" ||
        name === "process.client"
      )
        return true;
      if (context.emptyOnServer?.(value, context.initialRender)) return true;
      if (value.computed || getNodeName(value.property) !== "value") return false;
      const object = unwrapExpression(value.object, TYPE_AND_PARENS);
      if (object.type !== "Identifier") return false;
      const init = unwrapExpression(constInitializer(object), TYPE_AND_PARENS);
      if (init?.type !== "CallExpression") return false;
      if (isVueCall(init, "useTemplateRef")) return true;
      if (!context.initialRender && isRefFilledOnlyOnClient(object, init, context)) return true;
      if (!isVueCall(init, "computed") || init.arguments.length !== 1) return false;
      return functionResultIsEmptyOnServer(init.arguments[0], context, seen);
    }
    default:
      return false;
  }
}

const BROWSER_GLOBAL_NAMES = new Set(["window", "document"]);

function isTypeofUnary(node: Node): node is NodeOf<"UnaryExpression"> {
  return node.type === "UnaryExpression" && node.operator === "typeof";
}

/** `typeof window !== 'undefined'` is "defined", `typeof window === 'undefined'` is "undefined". */
function typeofBrowserGlobalCheck(
  node: NodeOf<"BinaryExpression">,
  availabilityGlobal?: string,
): "defined" | "undefined" | null {
  if (!["===", "!==", "==", "!="].includes(node.operator)) return null;
  const left = unwrapExpression(node.left, TYPE_AND_PARENS);
  const right = unwrapExpression(node.right, TYPE_AND_PARENS);
  const typeofNode = isTypeofUnary(left) ? left : isTypeofUnary(right) ? right : null;
  const other = typeofNode === left ? right : left;
  if (!typeofNode || other.type !== "Literal" || other.value !== "undefined") return null;
  const argument = typeofNode.argument;
  if (
    argument.type !== "Identifier" ||
    !(BROWSER_GLOBAL_NAMES.has(argument.name) || argument.name === availabilityGlobal) ||
    hasLocalBinding(argument)
  )
    return null;
  return node.operator.startsWith("!") ? "defined" : "undefined";
}

function guardAvailabilityCheck(node: NodeOf<"BinaryExpression">, context: GuardContext) {
  return (
    typeofBrowserGlobalCheck(node, context.availabilityGlobal) ??
    (context.provenClientFlag
      ? (typeofBrowserGlobalCheck(node, "localStorage") ??
        typeofBrowserGlobalCheck(node, "sessionStorage"))
      : null)
  );
}

function verifiedCallSource(node: MaybeNode, api: string, context: GuardContext) {
  if (node?.type !== "CallExpression") return undefined;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.name === api)
    return namedImportSource(callee.object, api, true);
  if (callee.type !== "Identifier") return undefined;
  const source = namedImportSource(callee, api);
  if (source && source !== "#imports") return source;
  const nuxt = context.nuxt;
  if (!nuxt?.autoImportsAuthoritative) return undefined;
  if (source !== "#imports" && (!nuxt.autoImportEnabled || hasLocalBinding(callee)))
    return undefined;
  const entry = nuxt.autoImports.get(source === "#imports" ? api : callee.name);
  return entry?.name === api && !entry.type ? entry.from : undefined;
}

function isVueUseCall(node: MaybeNode, api: string, context: GuardContext): boolean {
  const source = verifiedCallSource(node, api, context)?.replace(/\\/g, "/") ?? "";
  return /^@vueuse\/(?:core|shared)$|(?:^|\/)node_modules\/@vueuse\/(?:core|shared)(?:\/(?:dist\/)?index\.[cm]?[jt]s)?$/.test(
    source,
  );
}

function isRefFilledOnlyOnClient(
  identifier: Identifier,
  init: CallExpression,
  context: GuardContext,
): boolean {
  if (context.vueSfc === undefined) return false;
  const mounted = isVueUseCall(init, "useMounted", context) && !init.arguments.length;
  if (!mounted) {
    if (!["ref", "shallowRef"].some((api) => verifiedCallSource(init, api, context) === "vue"))
      return false;
    const arg = unwrapExpression(init.arguments.at(0), TYPE_AND_PARENS);
    if (
      arg &&
      !(
        (arg.type === "Literal" && isFalsyLiteralValue(arg)) ||
        (arg.type === "UnaryExpression" && arg.operator === "void") ||
        (arg.type === "Identifier" && arg.name === "undefined" && !hasLocalBinding(arg))
      )
    )
      return false;
  }
  const declarator = parentOf(init);
  if (
    declarator?.type !== "VariableDeclarator" ||
    parentOf(parentOf(declarator))?.type === "ExportNamedDeclaration"
  )
    return false;
  const program = getDoctorParents(identifier).at(-1);
  if (mayReferenceFromSfc(identifier.name, program, context)) return false;
  let filledOnServer = false;
  let filledOnClient = mounted;
  if (program)
    walk(program, (reference) => {
      if (
        filledOnServer ||
        reference.type !== "Identifier" ||
        reference.name !== identifier.name ||
        reference === declarator.id
      )
        return;
      const parent = parentOf(reference);
      if (parent?.type === "MemberExpression" && parent.property === reference && !parent.computed)
        return;
      if (parent?.type === "Property" && parent.key === reference && !parent.shorthand) return;
      if (unwrapExpression(constInitializer(reference), TYPE_AND_PARENS) !== init) return;
      if (
        parent?.type !== "MemberExpression" ||
        parent.object !== reference ||
        parent.computed ||
        getNodeName(parent.property) !== "value"
      ) {
        filledOnServer = true;
        return;
      }
      if (!isWriteTarget(parent)) return;
      if (isProvenClientWrite(parent, context)) filledOnClient = true;
      else filledOnServer = true;
    });
  return filledOnClient && !filledOnServer;
}

function mayReferenceFromSfc(name: string, program: Node | undefined, context: GuardContext) {
  if (!context.vueSfc) return false;
  const facts = guardSfc(program, context);
  if (!facts || facts.errors.length) return true;
  const { script, scriptSetup, template, cssVars } = facts.descriptor;
  const boundary = "[$\\p{ID_Continue}\\u200c\\u200d]";
  const identifier = new RegExp(
    `(?<!${boundary})${name.replace(/\$/g, "\\$")}(?!${boundary})`,
    "u",
  );
  const mayReference = (text: string) => identifier.test(text) || /\\u|&(?:#|\w+;)/.test(text);
  return (
    Boolean(
      (script && scriptSetup) || template?.src || (template?.lang && template.lang !== "html"),
    ) ||
    mayReference(template?.content ?? "") ||
    cssVars.some(mayReference)
  );
}

/**
 * The name or literal value a property key spells as written: `a`, `#a`, `"a"` or `1`. Unlike
 * `propertyKey` in core/ast.ts it keeps number and boolean values and reads computed identifiers.
 */
function literalKeyValue(key: Node): unknown {
  if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
  return key.type === "Literal" ? key.value : undefined;
}

export function computedSetterInvocations(
  functionNode: Node,
  context: Pick<GuardContext, "source" | "nuxt" | "vueSfc">,
): { writes: Node[]; mayEscape: boolean } | undefined {
  const property = parentOf(functionNode);
  if (
    property?.type !== "Property" ||
    property.kind !== "init" ||
    property.value !== functionNode ||
    (property.computed
      ? property.key.type === "Literal" && property.key.value
      : literalKeyValue(property.key)) !== "set"
  )
    return;
  const options = parentOf(property);
  const call = parentOf(options);
  if (
    options?.type !== "ObjectExpression" ||
    call?.type !== "CallExpression" ||
    call.arguments[0] !== options ||
    !isVueCompositionCall(call, "computed", context.nuxt)
  )
    return;
  const binding = parentOf(call);
  const declaration = parentOf(binding);
  if (
    binding?.type !== "VariableDeclarator" ||
    binding.init !== call ||
    binding.id.type !== "Identifier" ||
    declaration?.type !== "VariableDeclaration" ||
    declaration.kind !== "const" ||
    constDeclarator(binding.id) !== binding
  )
    return { writes: [], mayEscape: true };
  const program = getDoctorParents(binding).at(-1);
  if (program?.type !== "Program") return { writes: [], mayEscape: true };

  const references = new Map<string, Identifier[]>();
  walk(program, (ref) => {
    if (ref.type !== "Identifier") return;
    const sameName = references.get(ref.name);
    if (sameName) sameName.push(ref);
    else references.set(ref.name, [ref]);
  });
  const writes: Node[] = [];
  let mayEscape = false;
  // Each const declarator that aliases the computed ref, with the name it binds.
  const aliases = new Map([[binding, binding.id.name]]);
  for (const [alias, name] of aliases) {
    mayEscape ||=
      parentOf(parentOf(alias))?.type === "ExportNamedDeclaration" ||
      mayReferenceFromSfc(name, program, context);
    for (const ref of references.get(name) ?? []) {
      const owner = parentOf(ref);
      if (!isValueReference(ref) && !(owner?.type === "ExportSpecifier" && owner.local === ref))
        continue;
      if (constDeclarator(ref) !== alias) continue;

      let value: Node = ref;
      for (
        let wrapper = parentOf(value);
        wrapper && unwrapExpression(wrapper, TYPE_AND_PARENS) === ref;
        wrapper = parentOf(value)
      )
        value = wrapper;
      const parent = parentOf(value);
      if (
        parent?.type === "VariableDeclarator" &&
        parent.init === value &&
        parent.id.type === "Identifier" &&
        constDeclarator(parent.id) === parent
      ) {
        aliases.set(parent, parent.id.name);
      } else if (
        parent?.type === "MemberExpression" &&
        parent.object === value &&
        (parent.computed
          ? parent.property.type === "Literal" && parent.property.value
          : parent.property.name) === "value"
      ) {
        if (isWriteTarget(parent)) writes.push(parent);
      } else {
        mayEscape = true;
      }
    }
  }
  return { writes, mayEscape };
}

function isWriteTarget(node: Node): boolean {
  let child = node;
  for (const parent of getDoctorParents(node)) {
    switch (parent.type) {
      case "AssignmentExpression":
      case "ForInStatement":
      case "ForOfStatement":
        return parent.left === child;
      case "UpdateExpression":
        return true;
      case "AssignmentPattern":
        if (parent.left !== child) return false;
        break;
      case "Property":
        if (parent.value !== child || parentOf(parent)?.type !== "ObjectPattern") return false;
        break;
      case "ObjectPattern":
      case "ArrayPattern":
      case "RestElement":
        break;
      default:
        if (unwrapExpression(parent, TYPE_AND_PARENS) === parent) return false;
    }
    child = parent;
  }
  return false;
}

function isProvenClientWrite(node: Node, context: GuardContext): boolean {
  return getDoctorParents(node).some((ancestor) => {
    if (isFunctionNode(ancestor) && isDescendantOf(node, ancestor.body)) {
      const call = parentOf(ancestor);
      if (isProvenDeferredWatch(ancestor, context, true)) return true;
      return (
        call?.type === "CallExpression" &&
        call.arguments[0] === ancestor &&
        ["onMounted", "onBeforeMount", "onUnmounted", "onBeforeUnmount"].some(
          (api) => verifiedCallSource(call, api, context) === "vue",
        )
      );
    }
    if (ancestor.type !== "IfStatement" && ancestor.type !== "ConditionalExpression") return false;
    const test = unwrapExpression(ancestor.test, TYPE_AND_PARENS);
    return (
      (["import.meta.client", "import.meta.browser", "process.client"].includes(
        getRuntimeFlagName(test) ?? "",
      ) ||
        (test.type === "BinaryExpression" && typeofBrowserGlobalCheck(test) === "defined")) &&
      isDescendantOf(node, ancestor.consequent)
    );
  });
}

function isTruthyOnServer(node: MaybeNode, context: GuardContext): boolean {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  if (
    !context.initialRender &&
    value?.type === "BinaryExpression" &&
    guardAvailabilityCheck(value, context) === "undefined"
  )
    return true;
  if (value?.type === "UnaryExpression" && value.operator === "!")
    return isEmptyOnServer(value.argument, context);
  if (value?.type === "LogicalExpression" && value.operator === "||")
    return isTruthyOnServer(value.left, context) || isTruthyOnServer(value.right, context);
  const name = getRuntimeFlagName(value);
  return name === "import.meta.server" || name === "process.server";
}

function getRuntimeFlagName(node: MaybeNode): string | null {
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const object = node.object;
  if (object.type === "MetaProperty")
    return `${object.meta.name}.${object.property.name}.${node.property.name}`;
  if (object.type === "Identifier" && object.name === "process" && hasLocalBinding(object))
    return null;
  return getNodeName(node);
}

export function isBrowserGlobalAvailabilityGuarded(node: Identifier, source: string): boolean {
  const context = { source, availabilityGlobal: node.name };
  return (
    getDoctorParents(node).some(
      (parent) =>
        isClientGuardAncestor(parent, node, context) ||
        isShortCircuitedByClientGuard(parent, node, context),
    ) || isAfterServerExit(node, context)
  );
}

export function returnsDefinedOnServer(initializer: FunctionNode, source: string): boolean {
  const context = { source };
  function defined(node: MaybeNode, seen = new Set<Node>()): boolean {
    const value = unwrapExpression(node, TYPE_AND_PARENS);
    if (!value || seen.has(value)) return false;
    const next = new Set(seen).add(value);
    switch (value.type) {
      case "Literal":
      case "TemplateLiteral":
      case "BinaryExpression":
        return true;
      case "UnaryExpression":
        return value.operator !== "void";
      case "Identifier":
        return defined(constInitializer(value), next);
      case "ConditionalExpression":
        return isEmptyOnServer(value.test, context)
          ? defined(value.alternate, next)
          : isTruthyOnServer(value.test, context)
            ? defined(value.consequent, next)
            : defined(value.consequent, next) && defined(value.alternate, next);
      case "LogicalExpression":
        if (value.operator === "??") return defined(value.right, next);
        if (!defined(value.left, next)) return false;
        return (
          (value.operator === "&&" && isEmptyOnServer(value.left, context)) ||
          (value.operator === "||" && isTruthyOnServer(value.left, context)) ||
          defined(value.right, next)
        );
      default:
        return false;
    }
  }
  function blockReturnsDefined(block: { body: readonly Node[] } | null | undefined): boolean {
    if (block?.body.length !== 1) return false;
    const statement = block.body[0];
    if (statement.type === "ReturnStatement") return defined(statement.argument);
    return (
      statement.type === "TryStatement" &&
      !statement.finalizer &&
      blockReturnsDefined(statement.block) &&
      blockReturnsDefined(statement.handler?.body)
    );
  }
  const body = initializer.body;
  return body?.type === "BlockStatement" ? blockReturnsDefined(body) : defined(body);
}

function isVueCall(node: MaybeNode, api: string): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  const member =
    callee.type === "MemberExpression" && !callee.computed && getNodeName(callee.property) === api
      ? callee
      : undefined;
  const identifier = member ? member.object : callee;
  if (identifier.type !== "Identifier") return false;
  if (!hasLocalBinding(identifier)) return !member && identifier.name === api;
  return namedImportSource(identifier, api, !!member) === "vue";
}

export function namedImportSource(
  identifier: MaybeNode,
  api: string,
  namespace = false,
): string | undefined {
  if (identifier?.type !== "Identifier") return;
  for (const scope of getDoctorParents(identifier)) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    if (scope.type !== "Program") return;
    const declaration = scope.body.find(
      (statement): statement is NodeOf<"ImportDeclaration"> =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        statement.specifiers.some(
          (specifier) =>
            specifier.local.name === identifier.name &&
            (namespace
              ? specifier.type === "ImportNamespaceSpecifier"
              : specifier.type === "ImportSpecifier" &&
                specifier.importKind !== "type" &&
                getNodeName(specifier.imported) === api),
        ),
    );
    return declaration?.source.value;
  }
}

function functionResultIsEmptyOnServer(
  fn: MaybeNode,
  context: GuardContext,
  seen: Set<Node>,
): boolean {
  if (!isFunctionNode(fn) || fn.async || fn.generator) return false;
  if (fn.body?.type !== "BlockStatement") return isEmptyOnServer(fn.body, context, seen);
  const returns: NodeOf<"ReturnStatement">[] = [];
  walk(fn.body, (node) => {
    if (node.type === "ReturnStatement" && getDoctorParents(node).find(isFunctionNode) === fn)
      returns.push(node);
  });
  return returns.every(
    (statement) =>
      !statement.argument ||
      isEmptyOnServer(statement.argument, context, seen) ||
      isAfterServerExit(statement, context) ||
      getDoctorParents(statement).some(
        (parent) =>
          parent.type === "IfStatement" &&
          isDescendantOf(statement, parent.consequent) &&
          isEmptyOnServer(parent.test, context, seen),
      ),
  );
}

/** The statements a Program or block-like node holds in its `body` array. */
function bodyStatements(node: Node): readonly Node[] | undefined {
  return "body" in node && Array.isArray(node.body) ? node.body : undefined;
}

function isAfterServerExit(node: Node, context: GuardContext): boolean {
  let child = node;
  for (const parent of getDoctorParents(node)) {
    if (isFunctionNode(parent)) return false;
    const body = bodyStatements(parent);
    if (body) {
      const index = body.indexOf(child);
      for (const statement of body.slice(0, Math.max(0, index))) {
        if (
          statement.type === "IfStatement" &&
          alwaysExits(statement.consequent) &&
          isTruthyOnServer(statement.test, context)
        )
          return true;
      }
    }
    child = parent;
  }
  return false;
}

function alwaysExits(statement: Node): boolean {
  if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement") return true;
  return statement.type === "BlockStatement" && statement.body.some(alwaysExits);
}

function constInitializer(identifier: Identifier) {
  const declarator = constDeclarator(identifier);
  return declarator?.id.type === "Identifier" ? declarator.init : null;
}

function constDeclarator(identifier: Identifier): NodeOf<"VariableDeclarator"> | null {
  for (let scope = parentOf(identifier); scope; scope = parentOf(scope)) {
    if (!scopeBindings(scope).has(identifier.name)) continue;
    const body = bodyStatements(scope);
    if (!body) return null;
    for (const item of body) {
      const statement = item.type === "ExportNamedDeclaration" ? item.declaration : item;
      if (statement?.type !== "VariableDeclaration") continue;
      const declarator = statement.declarations.find((declared) =>
        patternNames(declared.id).includes(identifier.name),
      );
      if (declarator) return statement.kind === "const" ? declarator : null;
    }
    return null;
  }
  return null;
}

function isDescendantOf(node: MaybeNode, ancestor: MaybeNode): boolean {
  for (let current = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

function isClientGuardTest(node: MaybeNode, context: GuardContext): boolean {
  const test = unwrapExpression(node, TYPE_AND_PARENS);
  if (isEmptyOnServer(test, context)) return true;
  if (context.provenClientFlag) return false;
  if (test?.type === "LogicalExpression") {
    const left = isClientGuardTest(test.left, context);
    const right = isClientGuardTest(test.right, context);
    return test.operator === "&&" ? left || right : test.operator === "||" && left && right;
  }
  const text = context.source.slice(test?.start ?? 0, test?.end ?? 0);
  return /^(?:isBrowser|isClient)(?:\(\))?$/.test(text);
}

function isClientOnlyCallback(functionNode: FunctionNode, source: string): boolean {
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

const CLIENT_LIFECYCLE_OPTIONS = new Set(["beforeMount", "mounted", "beforeUnmount", "unmounted"]);

function isClientOnlyComponentOption(
  functionNode: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const path = componentOptionPath(functionNode, source, nuxt);
  return path?.length === 1 && CLIENT_LIFECYCLE_OPTIONS.has(path[0]);
}

/** The keys a function sits under in a component's options object, such as `["methods", "load"]`. */
function componentOptionPath(
  functionNode: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): string[] | null {
  const path: string[] = [];
  let value = functionNode;
  for (let depth = 0; depth < 2; depth++) {
    const property = parentOf(value);
    if (
      property?.type !== "Property" ||
      property.kind !== "init" ||
      property.value !== value ||
      property.computed
    )
      return null;
    const key = literalKeyValue(property.key);
    if (typeof key !== "string") return null;
    path.unshift(key);
    const object = parentOf(property);
    if (object?.type !== "ObjectExpression") return null;
    if (isComponentOptionsObject(object, source, nuxt)) return path;
    value = object;
  }
  return null;
}

function isComponentOptionsObject(
  object: NodeOf<"ObjectExpression">,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const parent = parentOf(object);
  if (parent?.type === "ExportDefaultDeclaration")
    return [...source.matchAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        match.index + match[0].indexOf(">") < parent.start &&
        parent.end <= match.index + match[0].lastIndexOf("</"),
    );
  if (parent?.type !== "CallExpression" || parent.arguments[0] !== object) return false;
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
  node: MaybeNode,
  api: string,
  origins: RegExp,
  nuxt?: NuxtProjectInfo,
): boolean {
  const callee = unwrapExpression(node, TYPE_AND_PARENS);
  const member = callee?.type === "MemberExpression" && !callee.computed ? callee : undefined;
  const reference = member ? member.object : callee;
  if (reference?.type !== "Identifier") return false;
  if (member && getNodeName(member.property) !== api) return false;
  if (origins.test(namedImportSource(reference, api, !!member) ?? "")) return true;
  if (member || !nuxt || (nuxt.manifestPath && !nuxt.autoImportsAuthoritative)) return false;
  for (const [name, entry] of nuxt.autoImports) {
    if (entry.type || entry.name !== api || !origins.test(entry.from)) continue;
    if (namedImportSource(reference, name) === "#imports") return true;
    if (nuxt.autoImportEnabled && reference.name === name && !hasLocalBinding(reference))
      return true;
  }
  return false;
}

function isDeferredCallback(functionNode: Node, context: GuardContext): boolean {
  return (
    (!context.initialRender && isProvenDeferredWatch(functionNode, context)) ||
    isDeferredVueWatcherCallback(functionNode, context.source, context.nuxt)
  );
}

export function isDeferredVueUseWatcherCallback(
  argument: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  return isProvenDeferredWatch(argument, { source, nuxt, vueSfc: true });
}

/**
 * During SSR component setup, Vue skips a watcher's getter and callback unless it runs
 * immediately (`immediate: true`, or a `watchEffect()` not flushed `post`) or flushes `sync`.
 * The argument must already be known to be a function; evaluating a value argument is eager.
 */
function isProvenDeferredWatch(
  functionNode: Node,
  context: GuardContext,
  includeVueWatch = false,
): boolean {
  const call = parentOf(functionNode);
  if (
    call?.type !== "CallExpression" ||
    call.arguments[1] !== functionNode ||
    call.arguments.at(0)?.type === "SpreadElement" ||
    !(
      isVueUseCall(call, "whenever", context) ||
      (includeVueWatch && verifiedCallSource(call, "watch", context) === "vue")
    ) ||
    !hasLazyWatchOptions(call.arguments.at(2), true)
  )
    return false;
  const parents = getDoctorParents(call);
  if (parents.some(isFunctionNode)) return false;
  const program = parents.at(-1);
  if (!program) return false;
  const facts = guardSfc(program, context);
  const setup = facts?.descriptor.scriptSetup;
  if (
    !facts ||
    !setup ||
    facts.errors.length ||
    call.start < setup.loc.start.offset ||
    call.end > setup.loc.end.offset
  )
    return false;
  return !hasNode(
    program,
    (node) =>
      (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) &&
      node.start >= setup.loc.start.offset &&
      node.start < call.start &&
      !getDoctorParents(node).some(isFunctionNode),
  );
}

export function isDeferredVueWatcherCallback(
  argument: Node,
  source: string,
  nuxt?: NuxtProjectInfo,
): boolean {
  const call = parentOf(argument);
  if (call?.type !== "CallExpression") return false;
  const index = call.arguments.findIndex((item) => item === argument);
  if (index !== 0 && index !== 1) return false;
  const callee = WATCH_CALLEES.find((api) => isVueCompositionCall(call, api, nuxt));
  if (!callee || (callee !== "watch" && index !== 0)) return false;
  if (call.arguments.slice(0, index).some((item) => item.type === "SpreadElement")) return false;
  if (!isSsrComponentSetup(call, source)) return false;
  if (callee === "watchPostEffect") return true;
  const watch = callee === "watch";
  return hasLazyWatchOptions(call.arguments.at(watch ? 2 : 1), watch);
}

function hasLazyWatchOptions(node: MaybeNode, watch: boolean): boolean {
  const options = unwrapExpression(node, TYPE_AND_PARENS);
  if (!options) return watch;
  if (options.type !== "ObjectExpression") return false;
  let flush: unknown = watch ? "pre" : undefined;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed) return false;
    const key = literalKeyValue(property.key);
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    if (key === "flush") flush = value.type === "Literal" ? value.value : null;
    if (key === "immediate" && !(value.type === "Literal" && value.value === false)) return false;
  }
  return watch ? flush === "pre" || flush === "post" : flush === "post";
}

function isVueCompositionCall(call: CallExpression, api: string, nuxt?: NuxtProjectInfo): boolean {
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  const member = callee.type === "MemberExpression" && !callee.computed ? callee : undefined;
  const reference = member ? member.object : callee;
  if (reference.type !== "Identifier") return false;
  if (member && getNodeName(member.property) !== api) return false;
  const vueSource = /^(?:vue|@vue\/(?:runtime-core|runtime-dom))$/;
  if (hasLocalBinding(reference)) {
    const source = namedImportSource(reference, api, !!member);
    if (source && vueSource.test(source)) return true;
    if (member || !nuxt) return false;
    return [...nuxt.autoImports].some(
      ([name, entry]) =>
        !entry.type &&
        entry.name === api &&
        vueSource.test(entry.from) &&
        namedImportSource(reference, name) === "#imports",
    );
  }
  if (member || !nuxt?.autoImportEnabled) return false;
  const entry = nuxt.autoImports.get(reference.name);
  return entry
    ? !entry.type && entry.name === api && vueSource.test(entry.from)
    : !nuxt.autoImportsAuthoritative && reference.name === api;
}

function isSsrComponentSetup(call: CallExpression, source: string): boolean {
  const owner = getDoctorParents(call).find(isFunctionNode);
  if (!owner) {
    return [...source.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi)].some(
      (match) =>
        /(?:^|\s)setup(?:\s|=|$)/.test(match[1]) &&
        match.index + match[0].indexOf(">") < call.start &&
        call.end <= match.index + match[0].lastIndexOf("</"),
    );
  }
  const property = parentOf(owner);
  return (
    source.includes("<script") &&
    property?.type === "Property" &&
    property.value === owner &&
    !property.computed &&
    getNodeName(property.key) === "setup" &&
    parentOf(parentOf(property))?.type === "ExportDefaultDeclaration"
  );
}

/**
 * The value an immediate `watch(source, (value) => ...)` callback receives on its SSR run is the
 * source's value, so a source that is empty on the server makes that parameter empty too.
 */
function isWatchedValueEmptyOnServer(
  identifier: Identifier,
  context: GuardContext,
  seen: Set<Node>,
): boolean {
  const name = identifier.name;
  for (const scope of getDoctorParents(identifier)) {
    if (!scopeBindings(scope).has(name)) continue;
    const call = parentOf(scope);
    const firstParam = isFunctionNode(scope) ? scope.params.at(0) : undefined;
    if (
      !isFunctionNode(scope) ||
      firstParam?.type !== "Identifier" ||
      firstParam.name !== name ||
      call?.type !== "CallExpression" ||
      !isVueCall(call, "watch") ||
      call.arguments[1] !== scope
    )
      return false;
    if (
      scope.body &&
      hasNode(
        scope.body,
        (node) =>
          (node.type === "AssignmentExpression" && getNodeName(node.left) === name) ||
          (node.type === "UpdateExpression" && getNodeName(node.argument) === name),
      )
    )
      return false;
    const source = unwrapExpression(call.arguments[0], TYPE_AND_PARENS);
    if (isFunctionNode(source)) return functionResultIsEmptyOnServer(source, context, seen);
    if (source.type !== "Identifier") return false;
    const init = unwrapExpression(constInitializer(source), TYPE_AND_PARENS);
    if (isVueCall(init, "useTemplateRef")) return true;
    return (
      init?.type === "CallExpression" &&
      isVueCall(init, "computed") &&
      init.arguments.length === 1 &&
      functionResultIsEmptyOnServer(init.arguments[0], context, seen)
    );
  }
  return false;
}

function isReturnedComposableFunction(functionNode: FunctionNode): boolean {
  const name = getFunctionLikeName(functionNode);
  if (!name) return false;
  const outer = getDoctorParents(functionNode).find(isFunctionNode);
  if (!outer || !getFunctionLikeName(outer)?.startsWith("use")) return false;
  if (
    getDoctorParents(functionNode).some(
      (parent) =>
        parent.type === "ReturnStatement" ||
        (parent.type === "Property" &&
          (literalKeyValue(parent.key) === name || parent.value === functionNode)),
    )
  )
    return true;

  return hasNode(
    outer,
    (node) =>
      node.type === "ReturnStatement" &&
      node.argument?.type === "ObjectExpression" &&
      node.argument.properties.some(
        (property) =>
          property.type === "Property" &&
          (literalKeyValue(property.key) === name ||
            (property.value.type === "Identifier" && property.value.name === name)),
      ),
  );
}

function isOnlyCalledFromClientOnlyContext(
  name: string,
  declaration: Node,
  root: MaybeNode,
  context: GuardContext,
  seen: Set<string>,
): boolean {
  if (!root || seen.has(name)) return false;
  const chain = new Set(seen).add(name);
  const isMethod =
    componentOptionPath(declaration, context.source, context.nuxt)?.[0] === "methods";
  // A template expression that renders it runs during SSR, and a method named in a string, such as
  // a `watch` handler, runs wherever Vue looks it up.
  if ((isMethod || context.vueSfc) && isTemplateRenderReference(context.source, name)) return false;
  if (
    isMethod &&
    hasNode(
      root,
      (node) =>
        node.type === "Literal" && node.value === name && parentOf(node)?.type === "Property",
    )
  )
    return false;
  const calls: Node[] = [];
  walk(root, (node) => {
    if (node.type === "CallExpression" && getCalleeName(node) === name) calls.push(node);
    else if (node.type === "Identifier" && node.name === name && isValueReference(node))
      calls.push(node);
    else if (isThisMemberReference(node, name)) calls.push(node);
  });
  // Calls the declaration makes itself, recursion included, say nothing about its callers.
  const externalCalls = calls.filter(
    (call) => call.start < declaration.start || call.start > declaration.end,
  );
  if (!externalCalls.length) return false;
  return externalCalls.every((call) => {
    if (call.type === "Identifier" && isDeferredCallback(call, context)) return true;
    if (isClientOnlyExecutionContext(call, context, chain)) return true;
    const parent = parentOf(call);
    if (parent?.type === "CallExpression") {
      const callee = getCalleeName(parent);
      if (
        callee &&
        TIMER_CALLBACK_CALLEES.has(callee) &&
        isClientOnlyExecutionContext(parent, context, chain)
      )
        return true;
    }
    const caller = getDoctorParents(call).find(isFunctionNode);
    const callerName = getFunctionLikeName(caller);
    return (
      !!caller &&
      !!callerName &&
      isOnlyCalledFromClientOnlyContext(callerName, caller, root, context, chain)
    );
  });
}

/**
 * A bare use of a function, such as `onMounted(load)` or `{ load }`, that hands it to code which
 * may call it. Calls, declarations, property names, module specifiers, and types are not.
 */
function isValueReference(node: Node): boolean {
  const parent = parentOf(node);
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
      return !(isFunctionNode(parent) && parent.params.some((param) => param === node));
  }
}

function getDeclaredName(node: Node): string | null {
  if (node.type === "FunctionDeclaration") return node.id?.name ?? null;
  if (node.type === "VariableDeclarator" && node.id.type === "Identifier") return node.id.name;
  if (node.type === "Identifier") {
    const parent = parentOf(node);
    if (parent?.type === "FunctionDeclaration" && parent.id === node) return node.name;
    if (parent?.type === "VariableDeclarator" && parent.id === node) return node.name;
  }
  return null;
}

function getFunctionLikeName(functionNode: MaybeNode): string | null {
  if (!functionNode) return null;
  if (functionNode.type === "FunctionDeclaration" && functionNode.id) return functionNode.id.name;
  const parent = parentOf(functionNode);
  if (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier")
    return parent.id.name;
  return propertyKeyName(parent);
}

/** The key of a property spelled as an identifier or literal, such as `load` or `'load'`. */
function propertyKeyName(property: MaybeNode): string | null {
  if (
    property?.type === "Property" &&
    (property.key.type === "Identifier" || property.key.type === "Literal")
  )
    return String(literalKeyValue(property.key));
  return null;
}

/** `this.load` handed on as a value, such as `addEventListener('scroll', this.load)`. */
function isThisMemberReference(node: Node, name: string): boolean {
  if (node.type !== "MemberExpression" || node.object.type !== "ThisExpression") return false;
  const key = unwrapExpression(node.property, TYPE_AND_PARENS);
  if (node.computed && key.type !== "Literal") return true;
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

const TYPE_EXPRESSIONS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

function isTypeOnlyContext(node: unknown): boolean {
  return getDoctorParents(node).some((parent) => {
    // Template expressions are linked too, so the chain can hold Babel node types.
    const type: string = parent.type;
    const importKind = "importKind" in parent ? parent.importKind : undefined;
    if (
      (type === "ImportSpecifier" ||
        type === "ImportDefaultSpecifier" ||
        type === "ImportNamespaceSpecifier" ||
        type === "ImportDeclaration") &&
      importKind === "type"
    )
      return true;
    return (
      (type.startsWith("TS") && !TYPE_EXPRESSIONS.has(type)) ||
      type === "TypeAnnotation" ||
      type === "TypeAlias" ||
      type === "InterfaceDeclaration"
    );
  });
}

function hasLocalBinding(node: unknown): boolean {
  if (!isNodeOf(node, "Identifier")) return false;
  const parent = parentOf(node);
  // In an object expression shorthand (`({ document })`) the identifier is
  // shared by the key and value, but it is a reference to the global. Treat
  // the key as a binding only when the property belongs to an object pattern.
  if (
    parent?.type === "Property" &&
    parent.key === node &&
    !parent.computed &&
    (parent.parent ?? parentOf(parent))?.type === "ObjectPattern"
  )
    return true;
  let child: Node = node;
  for (let scope = parent; scope; scope = parentOf(scope)) {
    if (scopeBindings(moduleScopeOf(scope, child)).has(node.name)) return true;
    child = scope;
  }
  return false;
}

/** A Vue SFC program holds two module scopes; `statement`'s script block decides which one. */
function moduleScopeOf(scope: Node, statement: Node): Node {
  if (scope.type !== "Program") return scope;
  const block = vueModuleScopeForStatement(statement);
  // Boundary: sfc.ts types a script block's scope as `{ type: "Program"; body: unknown[] }`; its
  // body holds the oxc statements of that block.
  return block ? (block as NodeOf<"Program">) : scope;
}

const scopeBindingCache = new WeakMap<object, Set<string>>();

function addNames(names: Set<string>, pattern: MaybeNode) {
  for (const name of patternNames(pattern)) names.add(name);
}

// Names a node declares into its own scope. Declarations anywhere in a scope shadow the global
// for every reference in it, before or after the declaration, so position does not matter here.
function scopeBindings(scope: Node): Set<string> {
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
      if (scope.type === "FunctionExpression") addNames(names, scope.id);
      for (const param of scope.params) addNames(names, param);
      if (scope.body?.type === "BlockStatement") addHoistedVars(scope.body.body, names);
      break;
    case "ClassExpression":
    case "ClassDeclaration":
      addNames(names, scope.id);
      break;
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      addStatementBindings(scope.body, names, false);
      break;
    case "SwitchStatement":
      for (const switchCase of scope.cases)
        addStatementBindings(switchCase.consequent, names, false);
      break;
    case "ForStatement":
      addDeclarationNames(scope.init, names, false);
      break;
    case "ForInStatement":
    case "ForOfStatement":
      addDeclarationNames(scope.left, names, false);
      break;
    case "CatchClause":
      addNames(names, scope.param);
      break;
  }
  scopeBindingCache.set(scope, names);
  return names;
}

function addStatementBindings(
  statements: readonly Node[],
  names: Set<string>,
  moduleScope: boolean,
) {
  for (const item of statements) {
    const statement =
      (item.type === "ExportNamedDeclaration" || item.type === "ExportDefaultDeclaration") &&
      item.declaration
        ? item.declaration
        : item;
    if (moduleScope && statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier" || specifier.importKind !== "type")
          addNames(names, specifier.local);
      }
      continue;
    }
    if (statement.type === "TSImportEqualsDeclaration") {
      if (statement.importKind !== "type") addNames(names, statement.id);
      continue;
    }
    if (statement.type === "VariableDeclaration") {
      addDeclarationNames(statement, names, false);
      continue;
    }
    if (
      statement.type === "FunctionDeclaration" ||
      statement.type === "ClassDeclaration" ||
      statement.type === "TSEnumDeclaration" ||
      (statement.type === "TSModuleDeclaration" && !statement.declare)
    )
      addNames(names, statement.id);
  }
}

// `var` hoists to the enclosing function or module through blocks, loops, and catch clauses.
function addHoistedVars(statements: readonly Node[], names: Set<string>) {
  const visit = (node: Node): boolean => {
    if (isFunctionNode(node) || node.type === "ClassDeclaration" || node.type === "ClassExpression")
      return false;
    if (node.type !== "VariableDeclaration") return true;
    addDeclarationNames(node, names, true);
    for (const declarator of node.declarations) if (declarator.init) walk(declarator.init, visit);
    return false;
  };
  for (const statement of statements) walk(statement, visit);
}

/** Adds the names a `var` declaration (`hoisted`) or a `let`/`const`/`using` one declares. */
function addDeclarationNames(declaration: MaybeNode, names: Set<string>, hoisted: boolean) {
  if (declaration?.type !== "VariableDeclaration" || (declaration.kind === "var") !== hoisted)
    return;
  for (const declarator of declaration.declarations) addNames(names, declarator.id);
}

function isTypeofOperand(node: unknown): boolean {
  const parent = isNode(node) ? parentOf(node) : undefined;
  return parent?.type === "UnaryExpression" && parent.operator === "typeof";
}

/** The dotted name an identifier, literal or member chain spells: `a`, `"a"`, `a.b.c`. */
function getNodeName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal") return String(node.value);
  if (node.type === "MemberExpression") {
    const object = getNodeName(node.object);
    const property = getNodeName(node.property);
    return object && property ? `${object}.${property}` : (object ?? property);
  }
  return null;
}

/**
 * The dotted name of a call's callee: `a.b` for `a.b()`. `calleeName` in core/ast.ts gives `b`.
 * Packs also pass a bare `{ callee }` to name an expression.
 */
function getCalleeName(node: unknown): string | null {
  return typeof node === "object" && node !== null && "callee" in node
    ? getNodeName(node.callee)
    : null;
}
