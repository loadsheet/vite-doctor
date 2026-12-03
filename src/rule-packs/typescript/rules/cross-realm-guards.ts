import { isFunctionNode } from "./shared.js";
import { expression, type LocalEvidence } from "./local-evidence.js";
import { isNode, parentOf, type Node, type NodeOf } from "../../../core/ast.js";
import { GUARD_ALIASES, TYPED_ARRAYS, WEB_PLATFORM_CLASSES } from "./cross-realm-classes.js";

type MaybeNode = Node | null | undefined;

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

export function isBrandCheck(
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

export function isVerifiedGuardCall(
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
