import type { RuleContext } from "../../../core/index.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import { type FunctionNode, isFunctionNode, report } from "./shared.js";
import {
  createLocalEvidence,
  expression,
  type Binding,
  type LocalEvidence,
} from "./local-evidence.js";
import {
  isLibrary,
  isPackageRuntimeSource,
  owningPackage,
} from "../../nitro/rules/nitro-package.js";
import { isNode, parentOf, type Node, type NodeOf } from "../../../core/ast.js";

export type { LocalEvidence };
type MaybeNode = Node | null | undefined;
export type Origin = "unknown parameter" | "callback result" | "loaded module";

type RealmSafeCheck =
  | { guard: string; check: string }
  | { replacement: string }
  | { capability: string };

const brand = (name: string) =>
  `that returns Object.prototype.toString.call(value) === '[object ${name}]'`;
const view = (name: string) =>
  `that returns ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object ${name}]'`;
const errorName = (name: string) => `that checks isError(value) and value.name === '${name}'`;
// Object.prototype.toString reads Symbol.toStringTag, so a tag proves no internal slot. A method
// that needs the slot throws for anything but a real instance, from any realm.
const slot = (name: string, call: string) =>
  `that returns true when ${call} does not throw. Unlike an Object.prototype.toString brand, which any object can fake with Symbol.toStringTag, only a real ${name} from any realm passes`;

const TYPED_ARRAYS = [
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
];
const ERROR_SUBCLASSES = [
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
];

// Web platform classes also differ inside one realm: a second undici copy, such as Miniflare's, or
// the Blob and URL of a Vitest DOM environment each bring their own constructor.
export const WEB_PLATFORM_CLASSES: Record<string, RealmSafeCheck> = {
  Response: {
    capability: "status, headers and body",
  },
  Request: {
    capability: "url, method and headers",
  },
  Headers: { capability: "the get() and forEach() methods" },
  Blob: {
    capability: "arrayBuffer(), size and type",
  },
  File: { capability: "arrayBuffer(), size and name" },
  FormData: {
    capability: "get() or entries() if you only need to read entries",
  },
  URL: { guard: "isURL", check: brand("URL") },
  URLSearchParams: { guard: "isURLSearchParams", check: brand("URLSearchParams") },
  ReadableStream: { capability: "the getReader() method" },
  ArrayBuffer: { guard: "isArrayBuffer", check: brand("ArrayBuffer") },
  SharedArrayBuffer: { guard: "isSharedArrayBuffer", check: brand("SharedArrayBuffer") },
  ...Object.fromEntries(
    TYPED_ARRAYS.map((name) => [name, { guard: `is${name}`, check: view(name) }]),
  ),
  DOMException: {
    capability: "string-valued name and message fields",
  },
};

// JavaScript built-ins only differ across a real realm boundary, such as node:vm or an iframe.
export const BUILTIN_CLASSES: Record<string, RealmSafeCheck> = {
  Date: { guard: "isDate", check: slot("Date", "Date.prototype.getTime.call(value)") },
  Map: { guard: "isMap", check: slot("Map", "Map.prototype.has.call(value, undefined)") },
  Set: { guard: "isSet", check: slot("Set", "Set.prototype.has.call(value, undefined)") },
  WeakMap: { guard: "isWeakMap", check: slot("WeakMap", "WeakMap.prototype.has.call(value, {})") },
  WeakSet: { guard: "isWeakSet", check: slot("WeakSet", "WeakSet.prototype.has.call(value, {})") },
  RegExp: {
    guard: "isRegExp",
    check:
      "that returns typeof Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')!.get!.call(value) === 'boolean' and returns false if the getter throws. The getter returns undefined for RegExp.prototype itself",
  },
  Promise: { guard: "isPromiseLike", check: "that checks typeof value.then === 'function'" },
  Error: {
    guard: "isError",
    check:
      "that returns Error.isError(value) where the runtime has it, or Object.prototype.toString.call(value) === '[object Error]'",
  },
  ...Object.fromEntries(
    ERROR_SUBCLASSES.map((name) => [name, { guard: `is${name}`, check: errorName(name) }]),
  ),
  Array: { replacement: "Array.isArray(value), which is true for arrays from any realm" },
  Function: {
    replacement: "typeof value === 'function', which is true for functions from any realm",
  },
  Object: { replacement: "Object(value) === value, which is true for objects from any realm" },
};

export const REALM_CLASSES: Record<string, RealmSafeCheck> = {
  ...WEB_PLATFORM_CLASSES,
  ...BUILTIN_CLASSES,
};

// Realm-safe checks that also accept the class, such as isAsyncIterable() for streams in server
// runtimes or ArrayBuffer.isView() for typed arrays.
const GUARD_ALIASES: Record<string, string[]> = {
  ReadableStream: ["AsyncIterable"],
  Promise: ["Thenable"],
  Object: ["Record"],
  ...Object.fromEntries(TYPED_ARRAYS.map((name) => [name, ["View"]])),
  ...Object.fromEntries(ERROR_SUBCLASSES.map((name) => [name, ["Error"]])),
};

/** Reports `value instanceof <class>` for the given classes when the value crossed a boundary. */
export function crossRealmInstanceofVisitor(
  ctx: RuleContext,
  ruleId: string,
  classes: Record<string, RealmSafeCheck>,
  sources: string,
) {
  let evidence: LocalEvidence;
  let reachable = false;
  return {
    Program(node: NodeOf<"Program">) {
      evidence = createLocalEvidence(node);
      const reach = foreignRealmReach(ctx, node, evidence);
      reachable = reach === "realm" || (reach === "web-copy" && classes === WEB_PLATFORM_CLASSES);
    },
    BinaryExpression(node: NodeOf<"BinaryExpression">) {
      if (!reachable) return;
      if (node.operator !== "instanceof" || node.right.type !== "Identifier") return;
      const name = node.right.name;
      if (!Object.hasOwn(classes, name) || evidence.binding(node.right)) return;
      const subject = expression(node.left, true);
      if (
        subject.type === "Identifier" &&
        (hasRealmSafeAlternative(node, name, subject.name, evidence) ||
          hasGuardDisjunct(node, name, subject.name, evidence))
      )
        return;
      if (/Error$|^DOMException$/.test(name) && hasStringFallback(node, subject)) return;
      const origin = crossRealmOrigin(evidence, node.left);
      if (!origin) return;
      report(
        ctx,
        node,
        ruleId,
        `This ${origin} can hold ${/^[AEIO]/.test(name) ? "an" : "a"} ${name} created ${sources}, where instanceof ${name} is false.`,
        `Replace instanceof ${name} with ${realmSafeFix(name)}`,
      );
    },
  };
}

// `value instanceof Uint8Array || ArrayBuffer.isView(value)`: the guard alone already makes the
// whole condition true for a value from another realm.
function hasGuardDisjunct(
  node: NodeOf<"BinaryExpression">,
  className: string,
  subject: string,
  evidence: LocalEvidence,
): boolean {
  let top: Node = node;
  let parent = parentOf(top);
  while (
    parent?.type === "ParenthesizedExpression" ||
    (parent?.type === "LogicalExpression" && parent.operator === "||")
  ) {
    top = parent;
    parent = parentOf(top);
  }
  const disjuncts: Node[] = [];
  const collect = (current: Node) => {
    const value = expression(current, true);
    if (value.type === "LogicalExpression" && value.operator === "||") {
      collect(value.left);
      collect(value.right);
    } else disjuncts.push(value);
  };
  collect(top);
  return disjuncts.some(
    (disjunct) =>
      isVerifiedGuardCall(disjunct, className, subject, evidence) ||
      (disjunct.type === "BinaryExpression" &&
        ["===", "=="].includes(disjunct.operator) &&
        isBrandCheck(disjunct, className, subject, evidence)),
  );
}

// `error instanceof Error ? error.message : String(error)` still reports the message of an error
// from another realm, only with an "Error: " prefix, so the check costs nothing worth reporting.
function hasStringFallback(node: NodeOf<"BinaryExpression">, subject: Node): boolean {
  let test: Node = node;
  let conditional = parentOf(test);
  while (conditional?.type === "ParenthesizedExpression") {
    test = conditional;
    conditional = parentOf(test);
  }
  if (conditional?.type !== "ConditionalExpression" || conditional.test !== test) return false;
  const message = expression(conditional.consequent, true);
  const fallback = expression(conditional.alternate, true);
  if (fallback.type !== "CallExpression") return false;
  const callee = expression(fallback.callee, true);
  const argument = expression(fallback.arguments.at(0), true);
  return (
    message.type === "MemberExpression" &&
    !message.computed &&
    message.property.name === "message" &&
    message.object.type === "Identifier" &&
    subject.type === "Identifier" &&
    message.object.name === subject.name &&
    callee.type === "Identifier" &&
    callee.name === "String" &&
    argument?.type === "Identifier" &&
    argument.name === subject.name
  );
}

const REALM_MODULES = new Set(["vm", "node:vm"]);
// A second fetch implementation brings its own Response, Request, Headers and Blob.
const WEB_COPY_MODULES = new Set(["miniflare", "wrangler", "undici"]);
type RealmReach = "realm" | "web-copy" | undefined;

// App code runs in one realm, so its unknown parameters hold that realm's values. A foreign value
// arrives only through code another realm can call, the shipped source of a published library, or
// through a file that opens another realm itself: node:vm, another window, a ShadowRealm, or for
// web classes, a second fetch implementation.
export function foreignRealmReach(
  ctx: RuleContext,
  program: Node,
  evidence: LocalEvidence,
): RealmReach {
  const owner = owningPackage(ctx);
  if (
    owner &&
    !owner.manifest.private &&
    isLibrary(owner.manifest) &&
    isPackageRuntimeSource(owner)
  )
    return "realm";
  const global = (node: MaybeNode, ...names: string[]) =>
    node?.type === "Identifier" && names.includes(node.name) && !evidence.binding(node);
  const hasType = (annotation: MaybeNode, names: string[]): boolean => {
    if (annotation?.type === "TSUnionType")
      return annotation.types.some((item) => hasType(item, names));
    return names.some((name) => evidence.globalType(annotation, name));
  };
  function isBrowserReceiver(receiver: MaybeNode, kind: "window" | "frame"): boolean {
    const value = expression(receiver);
    if (!value) return false;
    const names =
      kind === "window" ? ["Window", "WindowProxy"] : ["HTMLIFrameElement", "HTMLFrameElement"];
    if (kind === "window" && global(value, "window", "self", "globalThis")) return true;
    if (value.type === "TSAsExpression" || value.type === "TSTypeAssertion")
      return hasType(value.typeAnnotation, names);
    const binding = evidence.binding(value);
    if (hasType(binding?.annotation, names)) return true;
    if (binding?.kind === "const" && !binding.written && binding.node.start < value.start)
      return isBrowserReceiver(binding.init, kind);
    if (kind !== "frame" || value.type !== "CallExpression") return false;
    const callee = expression(value.callee);
    const first = value.arguments.at(0);
    return (
      callee.type === "MemberExpression" &&
      !callee.computed &&
      global(callee.object, "document") &&
      ((callee.property.name === "createElement" &&
        first?.type === "Literal" &&
        (first.value === "iframe" || first.value === "frame")) ||
        (["querySelector", "getElementById"].includes(callee.property.name) &&
          hasType(value.typeArguments?.params.at(0), names)))
    );
  }
  // Not staticString: a template literal has no `.value`, so it names no module here.
  const literalString = (node: MaybeNode) =>
    node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
  function runtimeModule(node: Node) {
    if (node.type === "ImportDeclaration") {
      if (node.importKind === "type") return;
      if (
        !node.specifiers.length ||
        node.specifiers.some(
          (item) => item.type !== "ImportSpecifier" || item.importKind !== "type",
        )
      )
        return node.source.value;
    }
    if (node.type === "ImportExpression") return literalString(node.source);
    if (node.type === "CallExpression" && global(expression(node.callee), "require"))
      return literalString(node.arguments.at(0));
    if (
      node.type === "TSImportEqualsDeclaration" &&
      node.importKind !== "type" &&
      node.moduleReference.type === "TSExternalModuleReference"
    )
      return node.moduleReference.expression.value;
  }
  const webCopy = { found: false };
  const opens = (node: Node): boolean => {
    const source = runtimeModule(node);
    if (source !== undefined) {
      if (REALM_MODULES.has(source)) return true;
      if (WEB_COPY_MODULES.has(source)) webCopy.found = true;
    }
    if (node.type === "NewExpression" && global(expression(node.callee), "ShadowRealm"))
      return true;
    if (node.type === "MemberExpression" && !node.computed) {
      const name = node.property.name;
      if (
        ["contentWindow", "contentDocument"].includes(name) &&
        isBrowserReceiver(node.object, "frame") &&
        !onlyMessagesWindow(node)
      )
        return true;
      if (["opener", "frames", "open"].includes(name) && isBrowserReceiver(node.object, "window")) {
        if (name !== "open" && !onlyMessagesWindow(node)) return true;
        const parent = parentOf(node);
        if (name === "open" && parent?.type === "CallExpression" && parent.callee === node)
          return true;
      }
    }
    return getNodeVisitorKeys(node).some((key) => {
      const child: unknown = Reflect.get(node, key);
      return Array.isArray(child)
        ? child.some((item) => isNode(item) && opens(item))
        : isNode(child) && opens(child);
    });
  };
  return opens(program) ? "realm" : webCopy.found ? "web-copy" : undefined;
}

// postMessage() clones its data into the receiving realm, and comparing a window with
// event.source reads nothing from it, so neither hands this file a value from that window.
function onlyMessagesWindow(member: NodeOf<"MemberExpression">): boolean {
  let current: Node = member;
  let parent = parentOf(current);
  while (parent?.type === "ChainExpression") {
    current = parent;
    parent = parentOf(current);
  }
  if (parent?.type === "BinaryExpression")
    return ["===", "!==", "==", "!="].includes(parent.operator);
  if (parent?.type !== "MemberExpression") return false;
  const call = parentOf(parent);
  return (
    parent.object === current &&
    !parent.computed &&
    parent.property.name === "postMessage" &&
    call?.type === "CallExpression" &&
    call.callee === parent
  );
}

/** The fix sentence after "Replace <what> with". */
export function realmSafeFix(className: string): string {
  const check = REALM_CLASSES[className];
  if ("replacement" in check) return `${check.replacement}.`;
  if ("capability" in check) {
    return `a capability check (for example, ${check.capability}) and narrow only to the members you check. If you need full ${className} semantics, validate or normalize the value at the integration boundary.`;
  }
  return `a guard helper, ${check.guard}(value): value is ${className}, ${check.check}.`;
}

export function crossRealmOrigin(
  evidence: LocalEvidence,
  node: Node,
  depth = 0,
  seen = new Set<Node>(),
): Origin | undefined {
  const value = expression(node, true);
  const direct = valueOrigin(evidence, value);
  if (direct) return direct;
  if (value.type !== "Identifier") {
    const root = memberRoot(awaited(value));
    return root && root !== value && moduleOrigin(evidence, root) ? "loaded module" : undefined;
  }
  const binding = evidence.binding(value);
  if (!binding || binding.written) return undefined;
  if (binding.kind === "parameter")
    return isUnknownOrAny(binding.annotation)
      ? callerOrigin(evidence, binding, depth, seen)
      : undefined;
  if (binding.kind !== "const" || binding.node.start >= value.start) return undefined;
  const init = binding.init ?? destructuredInit(binding.node);
  if (!init) return undefined;
  if (binding.init) {
    const origin = valueOrigin(evidence, expression(init, true));
    if (origin) return origin;
    // `const alias = value` keeps the origin of the value it copies.
    if (expression(init, true).type === "Identifier" && depth < 4)
      return crossRealmOrigin(evidence, init, depth + 1, seen);
  }
  // The module namespace itself is never a web value; only its exports are.
  if (binding.init && awaited(init)?.type !== "MemberExpression") return undefined;
  const root = memberRoot(init);
  return root && moduleOrigin(evidence, root) ? "loaded module" : undefined;
}

// A function that this file never exports or hands out only receives what its calls here pass.
// When every call passes a value built in this realm, the check never sees a foreign value.
function callerOrigin(
  evidence: LocalEvidence,
  binding: Binding,
  depth: number,
  seen: Set<Node>,
): Origin | undefined {
  const boundary = "unknown parameter";
  if (seen.has(binding.node)) return undefined;
  const fn = binding.owner;
  // The owner of a parameter binding is its function; the type only says Node.
  if (!isFunctionNode(fn)) return boundary;
  const index = fn.params.findIndex(
    (parameter) =>
      parameter === binding.node ||
      (parameter.type === "AssignmentPattern" && parameter.left === binding.node),
  );
  const name = functionName(evidence, fn);
  if (index < 0 || !name || depth >= 4) return boundary;
  const references = evidence.references(name);
  if (!references.length) return boundary;
  const parameter = fn.params[index];
  const initializer = parameter.type === "AssignmentPattern" ? parameter.right : undefined;
  const next = new Set(seen).add(binding.node);
  for (const reference of references) {
    const call = evidence.parent(reference);
    if (call?.type !== "CallExpression" || call.callee !== reference) return boundary;
    const args = call.arguments;
    if (args.slice(0, index + 1).some((arg) => arg.type === "SpreadElement")) return boundary;
    const argument = args.at(index);
    for (const value of [
      argument,
      initializer && !isLocalValue(evidence, argument, depth + 1, next, false)
        ? initializer
        : undefined,
    ]) {
      if (!value) continue;
      const origin = crossRealmOrigin(evidence, value, depth + 1, next);
      if (origin) return origin;
      if (!isLocalValue(evidence, value, depth + 1, next)) return boundary;
    }
  }
  return undefined;
}

function isLocalValue(
  evidence: LocalEvidence,
  node: MaybeNode,
  depth: number,
  seen: Set<Node>,
  allowUndefined = true,
): boolean {
  const value = expression(node, true);
  if (value?.type === "NewExpression") {
    const callee = expression(value.callee, true);
    return (
      callee.type === "Identifier" &&
      Object.hasOwn(REALM_CLASSES, callee.name) &&
      !evidence.binding(callee) &&
      (callee.name !== "Object" || value.arguments.length === 0)
    );
  }
  if (
    value &&
    [
      "Literal",
      "TemplateLiteral",
      "ObjectExpression",
      "ArrayExpression",
      "ArrowFunctionExpression",
      "FunctionExpression",
    ].includes(value.type)
  )
    return true;
  if (value?.type === "UnaryExpression" && value.operator === "void") return allowUndefined;
  if (value?.type !== "Identifier") return false;
  if (value.name === "undefined" && !evidence.binding(value)) return allowUndefined;
  const binding = evidence.binding(value);
  if (!binding || binding.written) return false;
  // An unknown parameter of a module-private caller is local when its own callers are.
  if (binding.kind === "parameter")
    return (
      allowUndefined &&
      isUnknownOrAny(binding.annotation) &&
      !callerOrigin(evidence, binding, depth, seen)
    );
  return (
    binding.kind === "const" &&
    binding.init !== undefined &&
    binding.node.start < value.start &&
    !seen.has(binding.node) &&
    isLocalValue(evidence, binding.init, depth, new Set(seen).add(binding.node), allowUndefined)
  );
}

// The binding of a module-private named function: `function f() {}` or `const f = () => {}`.
function functionName(evidence: LocalEvidence, fn: FunctionNode) {
  if (fn.type === "FunctionDeclaration")
    return parentOf(fn)?.type.startsWith("Export") ? undefined : fn.id;
  if (fn.type === "FunctionExpression" && fn.id) return undefined;
  let value: Node = fn;
  let declarator = evidence.parent(value);
  while (declarator && expression(declarator, true) === value) {
    value = declarator;
    declarator = evidence.parent(value);
  }
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== value) return undefined;
  if (declarator.id.type !== "Identifier") return undefined;
  const declaration = evidence.parent(declarator);
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return undefined;
  if (parentOf(declaration)?.type.startsWith("Export")) return undefined;
  return declarator.id;
}

// A guard on the same value next to the check already accepts other realms:
// `value instanceof Response || isResponseLike(value)`, `isBlobLike(body) && !(body instanceof Blob)`,
// or `if (isResponseLike(value))` in the statement before or after the check.
export function hasRealmSafeAlternative(
  node: NodeOf<"BinaryExpression">,
  className: string,
  subject: string,
  evidence?: LocalEvidence,
): boolean {
  const isBrand = (candidate: Node) => isBrandCheck(candidate, className, subject, evidence);
  const isGuard = (candidate: Node) =>
    isGuardCall(candidate, className, subject, evidence) || isBrand(candidate);
  let chain: Node = node;
  let chainParent = parentOf(chain);
  while (
    chainParent?.type === "LogicalExpression" ||
    chainParent?.type === "ParenthesizedExpression" ||
    (chainParent?.type === "UnaryExpression" && chainParent.operator === "!")
  ) {
    chain = chainParent;
    chainParent = parentOf(chain);
  }
  const foreignResult = (candidate: Node, guard = true): boolean | undefined => {
    const value = expression(candidate, true);
    if (value === node) return ["!==", "!="].includes(node.operator);
    if (isGuard(value))
      return value.type === "BinaryExpression" && ["!==", "!="].includes(value.operator)
        ? !guard
        : guard;
    // A foreign built-in object survives the usual null/type rejection before a brand fallback.
    if (value.type === "BinaryExpression" && ["===", "==", "!==", "!="].includes(value.operator)) {
      for (const [left, right] of [
        [value.left, value.right],
        [value.right, value.left],
      ]) {
        const operand = expression(left, true);
        const literal = expression(right, true);
        if (literal.type !== "Literal") continue;
        const equality =
          operand.type === "Identifier" && operand.name === subject && literal.value === null
            ? false
            : operand.type === "UnaryExpression" &&
                operand.operator === "typeof" &&
                operand.argument.type === "Identifier" &&
                operand.argument.name === subject &&
                literal.value === "object" &&
                className !== "Function"
              ? true
              : undefined;
        if (equality !== undefined)
          return ["!==", "!="].includes(value.operator) ? !equality : equality;
      }
    }
    if (value.type === "UnaryExpression" && value.operator === "!") {
      const result = foreignResult(value.argument, guard);
      return result === undefined ? undefined : !result;
    }
    if (value.type !== "LogicalExpression") return undefined;
    const left = foreignResult(value.left, guard);
    const right = foreignResult(value.right, guard);
    if (value.operator === "||")
      return left === true || right === true
        ? true
        : left === false && right === false
          ? false
          : undefined;
    if (value.operator === "&&")
      return left === false || right === false
        ? false
        : left === true && right === true
          ? true
          : undefined;
    return undefined;
  };
  for (let alternative: Node | undefined = node; alternative; alternative = parentOf(alternative)) {
    if (
      containsCall(alternative, isGuard) &&
      (foreignResult(alternative) === true ||
        (["!==", "!="].includes(node.operator) && foreignResult(alternative) === false)) &&
      foreignResult(alternative, false) !== undefined &&
      foreignResult(alternative) !== foreignResult(alternative, false)
    )
      return true;
    if (alternative === chain) break;
  }
  const statement = enclosingStatement(chain);
  const siblings = statementList(statement);
  if (!siblings) return false;
  const index = siblings.indexOf(statement);
  const handlesGuard = (sibling: MaybeNode) => {
    if (
      sibling?.type !== "IfStatement" ||
      !isGuard(expression(sibling.test, true)) ||
      foreignResult(sibling.test) !== true
    )
      return false;
    const branch = sibling.consequent;
    const last = branch.type === "BlockStatement" ? branch.body.at(-1) : branch;
    if (last?.type !== "ReturnStatement") return false;
    const test = expression(sibling.test, true);
    if (!isBrand(test) && !(evidence && isVerifiedGuardCall(test, className, subject, evidence)))
      return true;
    const result = expression(last.argument, true);
    return (
      (result?.type === "Literal" && result.value === true) ||
      (result?.type === "Identifier" && result.name === subject)
    );
  };
  if (handlesGuard(siblings[index - 1])) return true;
  if (statement.type !== "IfStatement" || foreignResult(statement.test) !== false) return false;
  if (handlesGuard(siblings[index + 1])) return true;
  for (const sibling of siblings.slice(index + 1)) {
    if (sibling.type === "IfStatement" && foreignResult(sibling.test) === false) continue;
    const candidate =
      evidence &&
      sibling.type === "TryStatement" &&
      !sibling.finalizer &&
      sibling.block.body.length === 1
        ? sibling.block.body[0]
        : sibling;
    return (
      candidate.type === "ReturnStatement" &&
      candidate.argument !== null &&
      containsCall(candidate.argument, isGuard) &&
      foreignResult(candidate.argument) === true &&
      foreignResult(candidate.argument, false) === false
    );
  }
  return false;
}

const COMPARABLE_WEB_TAGS = new Set([
  "Response",
  "Request",
  "URL",
  "URLSearchParams",
  "ReadableStream",
  "ArrayBuffer",
  "SharedArrayBuffer",
  ...TYPED_ARRAYS,
]);

function isBrandCheck(
  node: Node,
  className: string,
  subject: string,
  evidence?: LocalEvidence,
): boolean {
  if (node.type !== "BinaryExpression" || !["===", "!==", "==", "!="].includes(node.operator))
    return false;
  if (Object.hasOwn(WEB_PLATFORM_CLASSES, className) && !COMPARABLE_WEB_TAGS.has(className))
    return false;
  const tags = [className, ...(className.endsWith("Error") ? ["Error"] : [])];
  return [
    [node.left, node.right],
    [node.right, node.left],
  ].some(([call, tag]) => {
    const literal = expression(tag, true);
    return (
      literal.type === "Literal" &&
      tags.some((name) => literal.value === `[object ${name}]`) &&
      isBrandCall(expression(call, true), subject, evidence)
    );
  });
}

function isBrandCall(node: Node, subject: string, evidence?: LocalEvidence): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = expression(node.callee, true);
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.name !== "call")
    return false;
  const method = expression(callee.object, true);
  if (method.type !== "MemberExpression" || method.computed) return false;
  if (method.property.name !== "toString") return false;
  if (evidence) {
    const prototype = expression(method.object, true);
    if (
      prototype.type !== "MemberExpression" ||
      prototype.computed ||
      prototype.property.name !== "prototype" ||
      prototype.object.type !== "Identifier" ||
      prototype.object.name !== "Object" ||
      evidence.binding(prototype.object)
    )
      return false;
  }
  const argument = expression(node.arguments.at(0), true);
  return argument?.type === "Identifier" && argument.name === subject;
}

function isGuardCall(
  node: Node,
  className: string,
  subject: string,
  evidence?: LocalEvidence,
): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = expression(node.callee, true);
  if (evidence) {
    if (isVerifiedGuardCall(node, className, subject, evidence)) return true;
    if (callee.type !== "Identifier" || evidence.binding(callee)) return false;
  }
  const name =
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression" && !callee.computed
        ? callee.property.name
        : undefined;
  return (
    typeof name === "string" &&
    guardPattern(className).test(name) &&
    node.arguments.some((argument) => {
      const value = expression(argument, true);
      return value.type === "Identifier" && value.name === subject;
    })
  );
}

function isVerifiedGuardCall(
  node: Node,
  className: string,
  subject: string,
  evidence: LocalEvidence,
): boolean {
  if (node.type !== "CallExpression" || node.optional) return false;
  const callee = expression(node.callee, true);
  const argument = expression(node.arguments.at(0), true);
  if (argument?.type !== "Identifier" || argument.name !== subject) return false;
  if (callee.type === "Identifier") return isLocalBrandGuard(callee, className, evidence);
  if (callee.type !== "MemberExpression" || callee.computed || callee.optional) return false;
  const receiver = expression(callee.object, true);
  const method = callee.property.name;
  if (isNodeTypesGuard(receiver, method, className, evidence)) return true;
  if (
    receiver.type !== "Identifier" ||
    evidence.binding(receiver) ||
    evidence.propertyWritten(receiver.name, method)
  )
    return false;
  return (
    (receiver.name === "ArrayBuffer" && method === "isView" && TYPED_ARRAYS.includes(className)) ||
    (receiver.name === "Array" && method === "isArray" && className === "Array") ||
    (receiver.name === "Error" && method === "isError" && className === "Error")
  );
}

const NODE_TYPES_CLASSES = new Set([
  ...TYPED_ARRAYS,
  "ArrayBuffer",
  "SharedArrayBuffer",
  "Date",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Promise",
  "RegExp",
]);

function isNodeTypesGuard(
  receiver: Node,
  method: string,
  className: string,
  evidence: LocalEvidence,
): boolean {
  if (
    !(NODE_TYPES_CLASSES.has(className) && method === `is${className}`) &&
    !(TYPED_ARRAYS.includes(className) && method === "isArrayBufferView") &&
    !(["ArrayBuffer", "SharedArrayBuffer"].includes(className) && method === "isAnyArrayBuffer") &&
    !(className === "Error" && method === "isNativeError")
  )
    return false;
  const qualified = receiver.type === "MemberExpression";
  if (qualified && (receiver.optional || receiver.computed || receiver.property.name !== "types"))
    return false;
  const identifier = qualified ? expression(receiver.object, true) : receiver;
  // The binding of anything else is null, so only an identifier gets past the checks below.
  if (identifier.type !== "Identifier") return false;
  const binding = evidence.binding(identifier);
  const specifier = binding && evidence.parent(binding.node);
  const declaration = specifier && evidence.parent(specifier);
  if (
    !specifier ||
    declaration?.type !== "ImportDeclaration" ||
    !["node:util", "util"].includes(declaration.source.value)
  )
    return false;
  if (!qualified)
    return (
      specifier.type === "ImportSpecifier" &&
      specifier.imported.type === "Identifier" &&
      specifier.imported.name === "types" &&
      !evidence.propertyWritten(identifier.name, method)
    );
  return (
    (specifier.type === "ImportDefaultSpecifier" ||
      specifier.type === "ImportNamespaceSpecifier" ||
      (specifier.type === "ImportSpecifier" &&
        specifier.imported.type === "Identifier" &&
        specifier.imported.name === "default")) &&
    !evidence.propertyWritten(identifier.name, "types")
  );
}

function isLocalBrandGuard(
  callee: NodeOf<"Identifier">,
  className: string,
  evidence: LocalEvidence,
): boolean {
  const binding = evidence.binding(callee);
  if (!binding || binding.written) return false;
  const declaration = evidence.parent(binding.node);
  const fn =
    binding.kind === "const" &&
    declaration?.type === "VariableDeclarator" &&
    declaration.id === binding.node
      ? expression(binding.init, true)
      : declaration?.type === "FunctionDeclaration" &&
          !evidence.references(binding.node).some(evidence.written)
        ? declaration
        : undefined;
  if (!isFunctionNode(fn) || fn.async || fn.generator || fn.params.length !== 1) return false;
  const parameter = fn.params[0];
  if (parameter.type !== "Identifier") return false;
  const body = fn.body;
  const result = expression(
    body?.type === "BlockStatement"
      ? body.body.length === 1 && body.body[0]?.type === "ReturnStatement"
        ? body.body[0].argument
        : undefined
      : body,
    true,
  );
  return (
    result?.type === "BinaryExpression" &&
    ["===", "=="].includes(result.operator) &&
    isBrandCheck(result, className, parameter.name, evidence)
  );
}

function enclosingStatement(node: Node): Node {
  let current = node;
  let parent = parentOf(current);
  while (parent && !statementList(current)) {
    current = parent;
    parent = parentOf(current);
  }
  return current;
}

function statementList(statement: Node): Node[] | undefined {
  const parent = parentOf(statement);
  if (parent?.type === "BlockStatement" || parent?.type === "Program") return parent.body;
  if (parent?.type === "SwitchCase") return parent.consequent;
  return undefined;
}

// Not walk: this visits every own property, not only child nodes, and skips nested functions.
// Guards inside nested functions run at another time, so they do not count.
function containsCall(node: unknown, matches: (call: Node) => boolean): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => containsCall(child, matches));
  if (!isNode(node)) return false;
  if (matches(node)) return true;
  if (/Function/.test(node.type)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "__doctorParent" || key === "parent" || !value || typeof value !== "object")
      continue;
    if (containsCall(value, matches)) return true;
  }
  return false;
}

function guardPattern(className: string) {
  const names = [className, ...(GUARD_ALIASES[className] ?? [])].join("|");
  return new RegExp(`^is(?!Not[A-Z])(?:[A-Z]\\w*)?(?:${names})(?:Like)?$`);
}

// `const { handler } = await import(id)` binds `handler` without an initializer of its own.
function destructuredInit(identifier: Node) {
  let current = identifier;
  let parent = parentOf(current);
  while (parent?.type === "Property" || parent?.type === "ObjectPattern") {
    current = parent;
    parent = parentOf(current);
  }
  return current.type === "ObjectPattern" &&
    parent?.type === "VariableDeclarator" &&
    parent.id === current
    ? parent.init
    : undefined;
}

function valueOrigin(evidence: LocalEvidence, node: MaybeNode): Origin | undefined {
  const call = awaited(node);
  if (call?.type !== "CallExpression") return undefined;
  const callee = expression(call.callee, true);
  if (callee.type === "Identifier") {
    const binding = evidence.binding(callee);
    return binding?.kind === "parameter" && !binding.written ? "callback result" : undefined;
  }
  if (callee.type !== "MemberExpression") return undefined;
  const root = memberRoot(callee);
  const binding = root?.type === "Identifier" ? evidence.binding(root) : null;
  return binding?.kind === "parameter" && !binding.written && !isRealmClassTyped(binding.annotation)
    ? "callback result"
    : undefined;
}

function moduleOrigin(evidence: LocalEvidence, node: Node): boolean {
  const value = expression(node, true);
  if (isModuleLoad(awaited(value))) return true;
  if (value.type !== "Identifier") return false;
  const binding = evidence.binding(value);
  return Boolean(
    binding &&
    !binding.written &&
    binding.kind === "const" &&
    isModuleLoad(awaited(expression(binding.init, true))),
  );
}

function isModuleLoad(node: MaybeNode): boolean {
  if (node?.type === "ImportExpression") return true;
  if (node?.type !== "CallExpression") return false;
  const callee = expression(node.callee, true);
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  if (callee.property.name === "ssrLoadModule") return true;
  // Vite's ModuleRunner loads modules with runner.import(); other import() methods are unrelated.
  if (callee.property.name !== "import") return false;
  const receiver = expression(callee.object, true);
  const receiverName =
    receiver.type === "Identifier"
      ? receiver.name
      : receiver.type === "MemberExpression" && !receiver.computed
        ? receiver.property.name
        : undefined;
  return typeof receiverName === "string" && /runner$/i.test(receiverName);
}

function awaited(node: MaybeNode): MaybeNode {
  let current = expression(node, true);
  while (current?.type === "AwaitExpression") current = expression(current.argument, true);
  return current;
}

function memberRoot(node: MaybeNode): MaybeNode {
  let current = awaited(node);
  while (current?.type === "MemberExpression") current = awaited(current.object);
  return current;
}

function isUnknownOrAny(annotation: MaybeNode): boolean {
  if (annotation?.type === "TSUnionType") return annotation.types.some(isUnknownOrAny);
  if (annotation?.type === "TSParenthesizedType") return isUnknownOrAny(annotation.typeAnnotation);
  return annotation?.type === "TSUnknownKeyword" || annotation?.type === "TSAnyKeyword";
}

// Methods on a typed built-in value (`request.clone()`, `date.getTime()`, `map.get(key)`) return
// values from the value's own realm, not from a caller-supplied callback.
function isRealmClassTyped(annotation: MaybeNode): boolean {
  if (annotation?.type === "TSParenthesizedType")
    return isRealmClassTyped(annotation.typeAnnotation);
  if (annotation?.type === "TSUnionType") {
    const types = annotation.types.filter(
      (type) => type.type !== "TSUndefinedKeyword" && type.type !== "TSNullKeyword",
    );
    return types.length > 0 && types.every(isRealmClassTyped);
  }
  return (
    annotation?.type === "TSTypeReference" &&
    annotation.typeName.type === "Identifier" &&
    Object.hasOwn(REALM_CLASSES, annotation.typeName.name)
  );
}
