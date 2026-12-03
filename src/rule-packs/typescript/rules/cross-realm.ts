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
import { REALM_CLASSES, WEB_PLATFORM_CLASSES, type RealmSafeCheck } from "./cross-realm-classes.js";
import {
  hasRealmSafeAlternative,
  isBrandCheck,
  isVerifiedGuardCall,
} from "./cross-realm-guards.js";

type MaybeNode = Node | null | undefined;
export type Origin = "unknown parameter" | "callback result" | "loaded module";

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
