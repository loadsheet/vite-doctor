import {
  isFunctionNode,
  isNode,
  isNodeOf,
  propertyName,
  type FunctionNode,
  type Node,
} from "../../../../../core/ast.js";
import { bindsName, staticPropertyName } from "./modules.js";

export const CALLER_READER = /session|cookie|token|bearer|authoriz|auth|currentUser/i;

export const CALLER_HEADER = /^(?:authorization|cookie|x-api-key)$/i;

const CREDENTIAL_NAME = /authorization|cookie|token|credential|apikey|api_key|bearer/i;

export const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

export function throwsAuthError(statements: Node[]): boolean {
  for (const [index, statement] of statements.entries()) {
    if (statement.type === "ThrowStatement" && isAuthHttpError(statement.argument)) return true;
    if (statement.type === "BlockStatement" && throwsAuthError(statement.body)) return true;
    if (statement.type !== "IfStatement") continue;
    if (isMissingIdentityCondition(statement.test)) {
      if (throwsAuthError([statement.consequent])) return true;
      continue;
    }
    // Common proven-identity shape: `if (who) return who; throw 401`.
    // The return establishes identity on the truthy branch, while the following
    // auth throw rejects the only path that can continue without it.
    if (
      containsIdentityReturn(statement.consequent) &&
      throwsAuthError(statements.slice(index + 1))
    )
      return true;
  }
  return false;
}

// An early return only proves authentication when it returns the identity being
// checked. Arbitrary truthy values (for example `{ public: true }`) must not
// suppress the route diagnostic.
function containsIdentityReturn(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (isNode(node)) {
    if (node.type === "ReturnStatement") return mentionsIdentity(node.argument);
    if (FUNCTION_TYPES.has(node.type)) return false;
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && containsIdentityReturn(value),
  );
}

export const SESSION_USER_FIELD = /^(?:user|userId|identity)$/;

export interface SessionIdentity {
  /** Bindings that hold the session's user, such as `user` in `const { user } = await getUserSession(event)`. */
  users: Set<string>;
  /** Bindings that hold the whole session, such as `session` in `const session = await getUserSession(event)`. */
  sessions: Set<string>;
}

// `!user`, `user == null`, or a disjunction whose operands all read only the session's user, such
// as `!user || user.role !== "admin"`. Each form is true whenever the session has no user; a strict
// `user === null` is not, because a session without a user leaves it undefined.
export function isMissingSessionUser(node: Node, identity: SessionIdentity): boolean {
  if (node.type === "LogicalExpression" && node.operator === "||") {
    const operands = disjuncts(node);
    return (
      operands.some((operand) => isMissingSessionUser(operand, identity)) &&
      operands.every((operand) => readsOnlySessionUser(operand, identity))
    );
  }
  if (node.type === "UnaryExpression" && node.operator === "!")
    return isSessionUser(node.argument, identity);
  if (node.type !== "BinaryExpression" || node.operator !== "==") return false;
  return (
    (isNullish(node.right) && isSessionUser(node.left, identity)) ||
    (isNullish(node.left) && isSessionUser(node.right, identity))
  );
}

// `null` or `undefined`, read literally.
function isNullish(value: Node): boolean {
  return (
    (value.type === "Literal" && value.value === null) ||
    (value.type === "Identifier" && value.name === "undefined")
  );
}

function disjuncts(node: Node): Node[] {
  return node.type === "LogicalExpression" && node.operator === "||"
    ? [...disjuncts(node.left), ...disjuncts(node.right)]
    : [node];
}

function isSessionUser(node: Node, identity: SessionIdentity): boolean {
  if (node.type === "ChainExpression") return isSessionUser(node.expression, identity);
  if (node.type === "Identifier") return identity.users.has(node.name);
  return (
    node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    identity.sessions.has(node.object.name) &&
    SESSION_USER_FIELD.test(staticPropertyName(node))
  );
}

function readsOnlySessionUser(node: Node, identity: SessionIdentity): boolean {
  if (isSessionUser(node, identity)) return true;
  switch (node.type) {
    case "Literal":
      return true;
    case "ChainExpression":
      return readsOnlySessionUser(node.expression, identity);
    case "MemberExpression":
      return (
        readsOnlySessionUser(node.object, identity) &&
        (!node.computed || readsOnlySessionUser(node.property, identity))
      );
    case "UnaryExpression":
      return node.operator !== "delete" && readsOnlySessionUser(node.argument, identity);
    case "BinaryExpression":
    case "LogicalExpression":
      return [node.left, node.right].every((part) => readsOnlySessionUser(part, identity));
    default:
      return false;
  }
}

export function isPureBinding(node: Node): boolean {
  switch (node.type) {
    case "Identifier":
      return true;
    case "ObjectPattern":
      return node.properties.every((property) =>
        property.type === "RestElement"
          ? isPureBinding(property.argument)
          : (!property.computed || isPure(property.key)) && isPureBinding(property.value),
      );
    case "ArrayPattern":
      return node.elements.every((element) => !element || isPureBinding(element));
    case "RestElement":
      return isPureBinding(node.argument);
    case "AssignmentPattern":
      return isPureBinding(node.left) && isPure(node.right);
    default:
      return false;
  }
}

export function readsConfigFlag(node: Node): boolean {
  if (node.type === "UnaryExpression" && node.operator === "!") node = node.argument;
  if (node.type !== "MemberExpression" || node.computed) return false;
  const call = node.object;
  return (
    call.type === "CallExpression" &&
    call.arguments.length === 0 &&
    call.callee.type === "MemberExpression" &&
    !call.callee.computed &&
    call.callee.object.type === "Identifier" &&
    call.callee.property.name === "config"
  );
}

// Values whose evaluation cannot write anything, so a declaration of one is not an earlier effect.
export function isPure(node: Node | null | undefined): boolean {
  switch (node?.type) {
    case undefined:
    case "Literal":
    case "Identifier":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    case "TemplateLiteral":
      return node.expressions.every(isPure);
    case "ArrayExpression":
      return node.elements.every(isPure);
    case "ObjectExpression":
      return node.properties.every(
        (property) =>
          property.type === "Property" &&
          (!property.computed || isPure(property.key)) &&
          isPure(property.value),
      );
    case "MemberExpression":
      return isPure(node.object) && (!node.computed || isPure(node.property));
    case "ChainExpression":
      return isPure(node.expression);
    case "UnaryExpression":
      return node.operator !== "delete" && isPure(node.argument);
    case "BinaryExpression":
    case "LogicalExpression":
      return isPure(node.left) && isPure(node.right);
    case "ConditionalExpression":
      return isPure(node.test) && isPure(node.consequent) && isPure(node.alternate);
    default:
      return false;
  }
}

function isMissingIdentityCondition(node: Node): boolean {
  // `!user || user.role !== "admin"` still fails whenever the identity is missing.
  if (node.type === "LogicalExpression")
    return (
      node.operator === "||" &&
      (isMissingIdentityCondition(node.left) || isMissingIdentityCondition(node.right))
    );
  if (node.type === "UnaryExpression" && node.operator === "!")
    return isIdentityRead(node.argument);
  if (node.type === "BinaryExpression") {
    const left = node.left;
    const right = node.right;
    if (isNullish(left) || isNullish(right))
      return (
        ["===", "=="].includes(node.operator) && isIdentityRead(isNullish(left) ? right : left)
      );
    const isExpectedSecret = (value: Node) =>
      value.type === "Literal" && typeof value.value === "string" && value.value.length > 0;
    return (
      (node.operator === "!==" || node.operator === "!=") &&
      ((isCredentialRead(left) && isExpectedSecret(right)) ||
        (isCredentialRead(right) && isExpectedSecret(left)))
    );
  }
  return false;
}

function isIdentityRead(node: Node): boolean {
  if (isCredentialRead(node)) return true;
  const identity = /^(?:user|users|identity|who|session|auth)$/i;
  if (node.type === "ChainExpression") return isIdentityRead(node.expression);
  if (node.type === "Identifier") return identity.test(node.name);
  if (node.type === "MemberExpression")
    return identity.test(staticPropertyName(node)) || isIdentityRead(node.object);
  return false;
}

function mentionsIdentity(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (isNodeOf(node, "Identifier"))
    return /^(?:user|users|identity|who|session|auth)$/i.test(node.name);
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && value && typeof value === "object" && mentionsIdentity(value),
  );
}

export function isCredentialRead(node: Node): boolean {
  if (node.type === "ChainExpression") return isCredentialRead(node.expression);
  if (node.type === "Identifier") return CREDENTIAL_NAME.test(node.name);
  if (node.type === "MemberExpression") return CREDENTIAL_NAME.test(staticPropertyName(node));
  if (node.type !== "CallExpression") return false;
  const { callee, arguments: args } = node;
  if (callee.type === "Identifier") {
    const header = args.at(1);
    return (
      /^(?:getCookie|getToken)$/i.test(callee.name) ||
      (/^(?:getHeader|getRequestHeader)$/i.test(callee.name) &&
        header?.type === "Literal" &&
        CALLER_HEADER.test(String(header.value)))
    );
  }
  const header = args.at(0);
  return (
    callee.type === "MemberExpression" &&
    staticPropertyName(callee) === "get" &&
    callee.object.type === "MemberExpression" &&
    staticPropertyName(callee.object) === "headers" &&
    header?.type === "Literal" &&
    CALLER_HEADER.test(String(header.value))
  );
}

export function hasFunctionBinding(fn: FunctionNode, name: string): boolean {
  return (
    fn.id?.name === name ||
    fn.params.some((param) => bindsName(param, name)) ||
    hasHandlerBinding(fn, name)
  );
}

export function hasHandlerBinding(fn: FunctionNode, name: string): boolean {
  const visit = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(visit);
    if (isNode(node)) {
      if (node.type === "VariableDeclarator" && bindsName(node.id, name)) return true;
      if (
        (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") &&
        node.id?.name === name
      )
        return true;
      if (node.type === "CatchClause" && bindsName(node.param, name)) return true;
      if (isFunctionNode(node))
        return node.params.some((param) => bindsName(param, name)) || visit(node.body);
      if (node.type === "BlockStatement" || node.type === "Program") return node.body.some(visit);
    }
    return Object.entries(node).some(
      ([key, value]) => key !== "parent" && value && typeof value === "object" && visit(value),
    );
  };
  return visit(fn.body);
}

export function isAuthHttpError(node: Node | null | undefined): boolean {
  const isAuthStatus = (value: Node | null | undefined) =>
    value?.type === "Literal" && (value.value === 401 || value.value === 403);
  const hasAuthStatus = (argument: Node | undefined) =>
    argument?.type === "ObjectExpression" &&
    argument.properties.some(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        ["status", "statusCode"].includes(propertyName(property) ?? "") &&
        isAuthStatus(property.value),
    );
  if (node?.type === "NewExpression" && node.callee.type === "Identifier")
    return (
      ["HTTPError", "H3Error"].includes(node.callee.name) && node.arguments.some(hasAuthStatus)
    );
  if (node?.type !== "CallExpression") return false;
  if (node.callee.type === "Identifier")
    return node.callee.name === "createError" && hasAuthStatus(node.arguments.at(0));
  return (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "HTTPError" &&
    node.callee.property.name === "status" &&
    isAuthStatus(node.arguments.at(0))
  );
}

const SCOPE_TYPES = new Set([...FUNCTION_TYPES, "ClassDeclaration", "ClassExpression"]);

export function returnsEmpty(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(returnsEmpty);
  if (isNode(node)) {
    if (SCOPE_TYPES.has(node.type)) return false;
    if (node.type === "ReturnStatement") {
      const value = node.argument;
      return (
        !value ||
        (value.type === "Literal" && (value.value === null || value.value === false)) ||
        (value.type === "Identifier" && value.name === "undefined")
      );
    }
  }
  return Object.entries(node).some(
    ([key, value]) => key !== "parent" && value && typeof value === "object" && returnsEmpty(value),
  );
}
