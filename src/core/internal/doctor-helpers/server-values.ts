// What a value holds during server rendering: empty, defined, or written only on the client.
import {
  type FunctionNode,
  isFunctionNode,
  type Node,
  type NodeOf,
  parentOf,
  TYPE_AND_PARENS,
  unwrapExpression,
  walk,
} from "../../ast.js";
import {
  type CallExpression,
  constDeclarator,
  constInitializer,
  getNodeName,
  hasLocalBinding,
  type Identifier,
  isDescendantOf,
  type MaybeNode,
} from "./scope.js";
import {
  getDoctorParents,
  getRuntimeFlagName,
  type GuardContext,
  guardSfc,
  isAfterServerExit,
  isTruthyOnServer,
} from "./guard-context.js";
import { isVueCall, isVueCompositionCall, namedImportSource } from "./framework-calls.js";
import { isProvenDeferredWatch, isWatchedValueEmptyOnServer } from "./watchers.js";
import { isValueReference } from "./client-context.js";

/** Whether a literal is falsy: `false`, `0`, `""`, `null`, or `0n`. A regular expression never is. */
function isFalsyLiteralValue(node: NodeOf<"Literal">): boolean {
  // Only a RegExpLiteral has `regex`, and its `value` is null when the host cannot build it.
  const { regex, value }: { regex?: unknown; value: unknown } = node;
  return !regex && !value;
}

// Only `const` and getter-only `computed()` bindings count, so no later write can fill them on the server.
export function isEmptyOnServer(
  node: MaybeNode,
  context: GuardContext,
  seen = new Set<Node>(),
): boolean {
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

export function guardAvailabilityCheck(node: NodeOf<"BinaryExpression">, context: GuardContext) {
  return (
    typeofBrowserGlobalCheck(node, context.availabilityGlobal) ??
    (context.provenClientFlag
      ? (typeofBrowserGlobalCheck(node, "localStorage") ??
        typeofBrowserGlobalCheck(node, "sessionStorage"))
      : null)
  );
}

export function verifiedCallSource(node: MaybeNode, api: string, context: GuardContext) {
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

export function isVueUseCall(node: MaybeNode, api: string, context: GuardContext): boolean {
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
export function literalKeyValue(key: Node): unknown {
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

export function isProvenClientWrite(node: Node, context: GuardContext): boolean {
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

export function functionResultIsEmptyOnServer(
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
