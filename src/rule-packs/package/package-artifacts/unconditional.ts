import type { Argument } from "oxc-parser";
import {
  unwrapExpression,
  PARENS,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
  isIdentifierNamed,
  childNodes,
} from "../../../core/ast.js";
import {
  isImmediateInvocation,
  isAbsentOrUndefined,
  literalPropertyName,
  shadowsName,
} from "./bindings.js";
import {
  isWithin,
  isFunctionLike,
  isFunctionExpression,
  isClass,
  hasHeritage,
  computedKey,
  isDecorated,
  isPropertyDeclaration,
  isPropertyAssignment,
  isOptionalChain,
  accessName,
  isPromiseAll,
  argumentsOf,
  isNullLiteral,
  isBooleanLiteral,
  isNumericLiteral,
  stringLiteralText,
  isLiteralExpression,
  isKeywordLiteral,
  isPrefixUnary,
  isAssignmentTarget,
  outerParens,
  type PropertyDeclaration,
} from "./nodes.js";

// Widened to string so a lookup takes any node type.
const wrapperTypes: ReadonlySet<string> = TYPE_AND_PARENS;

export function hasAncestor(node: Node, predicate: (node: Node) => boolean): boolean {
  for (let current: Node | null | undefined = node; current; current = current.parent)
    if (predicate(current)) return true;
  return false;
}

function isDecoratorExpression(node: Node, ancestor: Node): boolean {
  for (let current = node.parent; current && current !== ancestor; current = current.parent)
    if (current.type === "Decorator")
      return (
        current.parent === ancestor ||
        (current.parent?.parent === ancestor &&
          "params" in ancestor &&
          ancestor.params.some((param) => param === current.parent))
      );
  return false;
}

export function isNonAbruptElement(node: Node | null | undefined): boolean {
  // Array holes are TypeScript omitted expressions.
  if (!node) return true;
  switch (node.type) {
    case "ParenthesizedExpression":
      return isNonAbruptElement(node.expression);
    case "UnaryExpression":
      if (node.operator === "!") return isNonAbruptElement(node.argument);
      if (["~", "-", "+"].includes(node.operator))
        return (
          node.argument.type === "Literal" &&
          !("regex" in node.argument) &&
          (["number", "string", "boolean"].includes(typeof node.argument.value) ||
            node.argument.value === null ||
            (node.operator !== "+" && typeof node.argument.value === "bigint"))
        );
      if (node.operator === "void" || node.operator === "typeof")
        return isNonAbruptElement(node.argument);
      return false;
    case "SequenceExpression":
      return node.expressions.every(isNonAbruptElement);
    case "ArrayExpression":
    case "ArrayPattern":
      return node.elements.every(isNonAbruptElement);
    case "ObjectExpression":
    case "ObjectPattern":
      return node.properties.every(
        (property) =>
          property.type === "Property" &&
          isPropertyAssignment(property) &&
          literalPropertyName(property.key, property.computed) !== undefined &&
          isNonAbruptElement(property.value),
      );
    case "ClassExpression":
      return !hasHeritage(node) && node.body.body.length === 0;
    case "ImportExpression":
      return !node.options && stringLiteralText(node.source) !== undefined;
    case "ThisExpression":
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return true;
    default:
      return isLiteralExpression(node) || isAbsentOrUndefined(node) || isKeywordLiteral(node);
  }
}

function isNonAbruptStatement(statement: Node): boolean {
  switch (statement.type) {
    case "ExpressionStatement":
      return isNonAbruptElement(statement.expression);
    case "VariableDeclaration":
      return statement.declarations.every(
        (declaration) =>
          declaration.id.type === "Identifier" &&
          (!declaration.init || isNonAbruptElement(declaration.init)),
      );
    case "BlockStatement":
      return statement.body.every(isNonAbruptStatement);
    case "EmptyStatement":
      return true;
    default:
      return false;
  }
}

function isValidClassHeritage(heritage: Node): boolean {
  const node = unwrapExpression(heritage, PARENS);
  return (
    isNullLiteral(node) ||
    (node.type === "ClassExpression" && !hasHeritage(node) && node.body.body.length === 0) ||
    (node.type === "FunctionExpression" &&
      isFunctionExpression(node) &&
      !node.generator &&
      !node.async)
  );
}

function isExportsTarget(left: Node, assignment: Node): boolean {
  if (left.type === "Identifier") return true;
  if (left.type !== "MemberExpression") return false;
  const object = left.object;
  const moduleExports =
    object.type === "MemberExpression" &&
    accessName(object) === "exports" &&
    isIdentifierNamed(object.object, "module") &&
    !shadowsName(assignment, "module");
  if (!left.computed)
    return (
      (isIdentifierNamed(object, "exports") && !shadowsName(assignment, "exports")) ||
      (isIdentifierNamed(object, "module") &&
        accessName(left) === "exports" &&
        !shadowsName(assignment, "module")) ||
      moduleExports
    );
  return (
    isNonAbruptElement(left.property) &&
    ((isIdentifierNamed(object, "exports") && !shadowsName(assignment, "exports")) || moduleExports)
  );
}

function hasAbruptPredecessor(node: Node, parent: Node): boolean {
  switch (parent.type) {
    case "TemplateLiteral": {
      const index = parent.expressions.findIndex((expression) => isWithin(node, expression));
      return (
        index >= 0 &&
        parent.expressions.slice(0, index).some((item) => {
          const expression = unwrapExpression(item, PARENS);
          return (
            !isNonAbruptElement(expression) ||
            !(
              isLiteralExpression(expression) ||
              isAbsentOrUndefined(expression) ||
              isKeywordLiteral(expression) ||
              (expression.type === "UnaryExpression" &&
                (expression.operator === "void" || expression.operator === "typeof")) ||
              isPrefixUnary(expression)
            )
          );
        })
      );
    }
    case "TaggedTemplateExpression":
      return isWithin(node, parent.quasi) && !isNonAbruptElement(parent.tag);
    case "MemberExpression":
      return (
        parent.computed && isWithin(node, parent.property) && !isNonAbruptElement(parent.object)
      );
    case "BinaryExpression":
    case "LogicalExpression":
      return isWithin(node, parent.right) && !isNonAbruptElement(parent.left);
    case "AssignmentExpression":
      return (
        isWithin(node, parent.right) &&
        !(parent.operator === "=" && isExportsTarget(parent.left, parent)) &&
        !isNonAbruptElement(parent.left)
      );
    case "SequenceExpression": {
      const index = parent.expressions.findIndex((expression) => isWithin(node, expression));
      return parent.expressions
        .slice(0, Math.max(index, 0))
        .some((expression) => !isNonAbruptElement(expression));
    }
    case "ArrayPattern":
      if (!isAssignmentTarget(parent)) return false;
    // falls through
    case "ArrayExpression": {
      const elements: ReadonlyArray<Node | null> = parent.elements;
      return elements
        .slice(
          0,
          elements.findIndex((item) => item && isWithin(node, item)),
        )
        .some((item) => !isNonAbruptElement(item));
    }
    case "CallExpression":
    case "NewExpression":
    case "ImportExpression": {
      const args = argumentsOf(parent);
      const index = args.findIndex((arg) => isWithin(node, arg));
      const safeCallee =
        parent.type !== "ImportExpression" &&
        (isNonAbruptElement(parent.callee) ||
          (parent.type === "CallExpression" &&
            isPromiseAll(parent.callee) &&
            !shadowsName(parent, "Promise")));
      return (
        index >= 0 && (!safeCallee || args.slice(0, index).some((arg) => !isNonAbruptElement(arg)))
      );
    }
    case "VariableDeclaration": {
      const index = parent.declarations.findIndex((declaration) => isWithin(node, declaration));
      return (
        index >= 0 &&
        parent.declarations
          .slice(0, index)
          .some((declaration) => Boolean(declaration.init) && !isNonAbruptElement(declaration.init))
      );
    }
    case "ObjectPattern":
      if (!isAssignmentTarget(parent)) return false;
    // falls through
    case "ObjectExpression": {
      const properties: readonly Node[] = parent.properties;
      const index = properties.findIndex((property) => isWithin(node, property));
      const current = properties[index];
      return (
        index >= 0 &&
        (properties
          .slice(0, index)
          .some(
            (property) =>
              property.type !== "Property" ||
              property.shorthand ||
              (property.computed && !isNonAbruptElement(property.key)) ||
              (isPropertyAssignment(property) && !isNonAbruptElement(property.value)),
          ) ||
          (current.type === "Property" &&
            isPropertyAssignment(current) &&
            current.computed &&
            isWithin(node, current.value) &&
            !isNonAbruptElement(current.key)))
      );
    }
    default:
      return false;
  }
}

function isNonCallable(node: Node): boolean {
  node = unwrapExpression(node, PARENS);
  return (
    isAbsentOrUndefined(node) ||
    isLiteralExpression(node) ||
    ((node.type === "ObjectExpression" || node.type === "ArrayExpression") &&
      isNonAbruptElement(node)) ||
    isKeywordLiteral(node)
  );
}

function isImmediateField(field: PropertyDeclaration): boolean {
  const owner = field.parent?.parent;
  if (owner?.type !== "ClassExpression" || hasHeritage(owner) || owner.decorators.length > 0)
    return false;
  const expression = outerParens(owner);
  const call = expression.parent;
  if (
    call?.type !== "NewExpression" ||
    call.callee !== expression ||
    !call.arguments.every(isNonAbruptElement)
  )
    return false;
  for (const member of owner.body.body) {
    if (computedKey(member) || member.type === "StaticBlock" || isDecorated(member)) return false;
    if (
      isPropertyDeclaration(member) &&
      member !== field &&
      member.value &&
      (member.start < field.start || member.static) &&
      !isNonAbruptElement(member.value)
    )
      return false;
  }
  return true;
}

function hasAbruptClassPrefix(
  member: PropertyDeclaration | NodeOf<"StaticBlock">,
  node: Node,
): boolean {
  const owner = member.parent?.parent;
  if (!isClass(owner)) return false;
  const members = owner.body.body;
  return (
    (owner.superClass !== null && !isValidClassHeritage(owner.superClass)) ||
    (isPropertyDeclaration(member) &&
      member.computed &&
      member.value !== null &&
      isWithin(node, member.value) &&
      !isNonAbruptElement(member.key)) ||
    members.slice(0, members.indexOf(member)).some(
      (previous) =>
        // isNonAbruptElement(undefined) holds, so this only checks computed keys.
        !isNonAbruptElement(computedKey(previous)) ||
        (previous.type === "StaticBlock" && !previous.body.every(isNonAbruptStatement)) ||
        (isPropertyDeclaration(previous) &&
          previous.static &&
          previous.value !== null &&
          !isNonAbruptElement(previous.value)),
    )
  );
}

/**
 * The awaited calls around an `import()` or `require()` call, such as `Promise.all([...])` or a
 * `.then()` chain, or undefined when the call is not loaded on every path through them.
 */
function awaitedChain(
  node: NodeOf<"CallExpression" | "ImportExpression">,
  dynamic: boolean,
): { calls: Set<Node>; immediate: boolean } | undefined {
  if (
    isOptionalChain(node) ||
    argumentsOf(node)
      .slice(1)
      .some((arg) => !isNonAbruptElement(arg))
  )
    return undefined;
  const awaited = { calls: new Set<Node>(), immediate: false };
  if (!dynamic) return awaited;
  const loaded = loadedExpression(node);
  const settled = loaded && promiseChain(loaded, awaited.calls);
  if (!settled) return undefined;
  if (settled.parent?.type !== "AwaitExpression") {
    const invocation = awaitedReturn(settled, node);
    if (!invocation) return undefined;
    awaited.calls.add(invocation);
    awaited.immediate = true;
  }
  for (let ancestor: Node | null | undefined = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type !== "ArrowFunctionExpression" && !isFunctionExpression(ancestor)) continue;
    if (!isImmediateInvocation(ancestor, node, true)) break;
    const invocation = awaitedInvocation(ancestor);
    if (invocation) {
      awaited.calls.add(invocation);
      awaited.immediate = true;
    }
  }
  return awaited;
}

/**
 * The outermost expression that still evaluates to `node`, through type wrappers and sequences, or
 * undefined when an operand before it may throw.
 */
function loadedExpression(node: Node): Node | undefined {
  let expression = node;
  for (;;) {
    const parent = expression.parent;
    if (parent && wrapperTypes.has(parent.type)) {
      expression = parent;
      continue;
    }
    // TypeScript nests comma expressions to the left, so only the last operand of a sequence
    // with non-abrupt predecessors climbs out of it.
    if (parent?.type !== "SequenceExpression") return expression;
    const expressions: readonly Node[] = parent.expressions;
    const index = expressions.indexOf(expression);
    if (index !== expressions.length - 1 || !expressions.slice(0, index).every(isNonAbruptElement))
      return undefined;
    expression = parent;
  }
}

/**
 * Climbs from `expression` through `Promise.all([...])` and `.then()`, `.catch()` and
 * `.finally()` calls that keep it loaded, adding each call to `calls`. Undefined when an element
 * before it in the `Promise.all` array may throw.
 */
function promiseChain(expression: Node, calls: Set<Node>): Node | undefined {
  if (expression.parent?.type === "ArrayExpression") {
    const elements: ReadonlyArray<Node | null> = expression.parent.elements;
    if (!elements.slice(0, elements.indexOf(expression)).every(isNonAbruptElement))
      return undefined;
    const array = outerParens(expression.parent);
    const call = array.parent;
    if (
      call?.type === "CallExpression" &&
      !isOptionalChain(call) &&
      call.arguments.length === 1 &&
      call.arguments[0] === array &&
      isPromiseAll(call.callee) &&
      !shadowsName(call, "Promise")
    ) {
      calls.add(call);
      expression = outerParens(call);
    }
  }
  for (;;) {
    const member = expression.parent;
    if (member?.type !== "MemberExpression") return expression;
    const name = accessName(member);
    if (name === undefined) return expression;
    const call = member.parent;
    if (
      member.object !== expression ||
      !["then", "finally", "catch"].includes(name) ||
      call?.type !== "CallExpression" ||
      isOptionalChain(call) ||
      call.callee !== member ||
      mayRecover(name, call.arguments) ||
      !call.arguments.every(isNonAbruptElement)
    )
      return expression;
    calls.add(call);
    expression = outerParens(call);
  }
}

/** Whether a `.then()`, `.catch()` or `.finally()` call with `args` may turn a rejection into a value. */
function mayRecover(name: string, args: Argument[]): boolean {
  if (name === "then") {
    const onRejected = args.at(1);
    return args.length > 2 || (onRejected !== undefined && !isNonCallable(onRejected));
  }
  const handler = args.at(0);
  return (
    args.length > 1 ||
    (name === "catch" &&
      handler !== undefined &&
      !isNonCallable(handler) &&
      !(
        (handler.type === "ArrowFunctionExpression" ||
          (handler.type === "FunctionExpression" && isFunctionExpression(handler))) &&
        handler.body?.type === "BlockStatement" &&
        isRethrowingCatch(handler.body)
      ))
  );
}

/** The awaited call of the immediately invoked function that returns `expression`. */
function awaitedReturn(expression: Node, load: Node): Node | undefined {
  let returned = expression;
  if (returned.parent?.type === "ReturnStatement") returned = returned.parent;
  const body = returned.parent;
  const immediate = body?.type === "BlockStatement" ? body.parent : body;
  if (
    !immediate ||
    !(isFunctionExpression(immediate) || immediate.type === "ArrowFunctionExpression") ||
    !isImmediateInvocation(immediate, load, true)
  )
    return undefined;
  return awaitedInvocation(immediate);
}

/** The call that invokes `fn`, when that call is awaited. */
function awaitedInvocation(fn: Node): Node | undefined {
  const invocation = outerParens(fn).parent;
  return invocation?.type === "CallExpression" && invocation.parent?.type === "AwaitExpression"
    ? invocation
    : undefined;
}

/** Whether `parent` runs `node` only on some paths, such as a branch, a callback or a catch block. */
function leavesNodeConditional(node: Node, parent: Node, dynamic: boolean): boolean {
  return (
    (isFunctionLike(parent) &&
      !isDecoratorExpression(node, parent) &&
      !isImmediateInvocation(parent, node, dynamic)) ||
    (isPropertyDeclaration(parent) &&
      !isDecoratorExpression(node, parent) &&
      !isWithin(node, parent.key) &&
      !parent.static &&
      !isImmediateField(parent)) ||
    ((isPropertyDeclaration(parent) || parent.type === "StaticBlock") &&
      hasAbruptClassPrefix(parent, node)) ||
    (parent.type === "IfStatement" && !isWithin(node, parent.test)) ||
    (parent.type === "ConditionalExpression" && !isWithin(node, parent.test)) ||
    (parent.type === "SwitchStatement" && !isWithin(node, parent.discriminant)) ||
    (parent.type === "WhileStatement" && !isWithin(node, parent.test)) ||
    (parent.type === "DoWhileStatement" &&
      !isWithin(node, parent.body) &&
      hasAbruptCompletion(parent.body)) ||
    (parent.type === "ForStatement" &&
      !isWithin(node, parent.init) &&
      !isWithin(node, parent.test)) ||
    ((parent.type === "ForInStatement" || parent.type === "ForOfStatement") &&
      !isWithin(node, parent.right)) ||
    (parent.type === "TryStatement" &&
      ((parent.handler !== null &&
        (isWithin(node, parent.handler) ||
          (isWithin(node, parent.block) &&
            (!isRethrowingCatch(parent.handler.body) ||
              parent.block.body
                .slice(
                  0,
                  parent.block.body.findIndex((statement) => isWithin(node, statement)),
                )
                .some((statement) => !isNonAbruptStatement(statement)))))) ||
        (parent.finalizer !== null &&
          !isWithin(node, parent.finalizer) &&
          hasAbruptCompletion(parent.finalizer, false)))) ||
    ((parent.type === "LogicalExpression" ||
      (parent.type === "AssignmentExpression" &&
        ["&&=", "||=", "??="].includes(parent.operator))) &&
      isWithin(node, parent.right)) ||
    ((parent.type === "CallExpression" || parent.type === "MemberExpression") &&
      isOptionalChain(parent) &&
      (parent.type === "CallExpression" || parent.computed) &&
      !isWithin(node, parent.type === "CallExpression" ? parent.callee : parent.object))
  );
}

export function isUnconditional(
  node: NodeOf<"CallExpression" | "ImportExpression">,
  dynamic: boolean,
): boolean {
  const awaited = awaitedChain(node, dynamic);
  if (!awaited) return false;
  for (let parent: Node | null | undefined = node.parent; parent; parent = parent.parent) {
    if (hasAbruptPredecessor(node, parent)) return false;
    if (leavesNodeConditional(node, parent, dynamic)) return false;
    if (
      parent.type === "BlockStatement" ||
      parent.type === "Program" ||
      parent.type === "StaticBlock"
    ) {
      const statements: readonly Node[] = parent.body;
      const index = statements.findIndex((statement) => isWithin(node, statement));
      if (
        awaited.immediate &&
        parent.type === "BlockStatement" &&
        isFunctionLike(parent.parent) &&
        statements.slice(0, index).some((statement) => !isNonAbruptStatement(statement))
      )
        return false;
      if (
        statements
          .slice(0, index)
          .some(
            (statement) => isDefinitelyAbrupt(statement) || hasAbruptCompletion(statement, false),
          )
      )
        return false;
    }
    if (
      dynamic &&
      (parent.type === "CallExpression" || parent.type === "ImportExpression") &&
      !awaited.calls.has(parent)
    )
      return false;
  }
  return true;
}

function isDefinitelyAbrupt(statement: Node): boolean {
  switch (statement.type) {
    case "ExpressionStatement": {
      const expression = unwrapExpression(statement.expression, PARENS);
      return (
        expression.type === "MemberExpression" &&
        !expression.computed &&
        !expression.optional &&
        isNullLiteral(unwrapExpression(expression.object, PARENS))
      );
    }
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement": {
      const condition = unwrapExpression(statement.test, PARENS);
      return (
        (!condition || isBooleanLiteral(condition, true)) && !hasAbruptCompletion(statement.body)
      );
    }
    case "ReturnStatement":
    case "ThrowStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return true;
    case "TryStatement":
      return statement.finalizer !== null && isDefinitelyAbrupt(statement.finalizer);
    case "BlockStatement":
      return statement.body.some(isDefinitelyAbrupt);
    case "IfStatement":
      return (
        statement.alternate !== null &&
        isDefinitelyAbrupt(statement.consequent) &&
        isDefinitelyAbrupt(statement.alternate)
      );
    default:
      return false;
  }
}

function isRethrowingCatch(block: NodeOf<"BlockStatement">): boolean {
  const statements: readonly Node[] = block.body;
  const last = statements.at(-1);
  return (
    last !== undefined &&
    statements.slice(0, -1).every(isNonAbruptStatement) &&
    (last.type === "ThrowStatement" ||
      (last.type === "BlockStatement" && isRethrowingCatch(last)) ||
      (last.type === "IfStatement" &&
        last.consequent.type === "BlockStatement" &&
        last.alternate?.type === "BlockStatement" &&
        isRethrowingCatch(last.consequent) &&
        isRethrowingCatch(last.alternate)))
  );
}

function literalTruthiness(expression: Node): boolean | undefined {
  const node = unwrapExpression(expression, PARENS);
  if (isBooleanLiteral(node, true)) return true;
  if (isBooleanLiteral(node, false) || isNullLiteral(node)) return false;
  const text = stringLiteralText(node);
  if (text !== undefined) return Boolean(text);
  if (isNumericLiteral(node)) return Boolean(node.value);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = literalTruthiness(node.argument);
    return value === undefined ? undefined : !value;
  }
  return undefined;
}

const iterationTypes: ReadonlySet<string> = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "DoWhileStatement",
  "WhileStatement",
]);

function hasAbruptCompletion(statement: Node, includeThrow = true): boolean {
  return completesAbruptly(statement, statement, includeThrow);
}

/** Whether `node`, inside `statement`, may return, throw or jump out of `statement`. */
function completesAbruptly(node: Node, statement: Node, includeThrow: boolean): boolean {
  if (isFunctionLike(node)) return false;
  if (node.type === "IfStatement") {
    const condition = literalTruthiness(node.test);
    return (
      completesAbruptly(node.test, statement, includeThrow) ||
      (condition !== false && completesAbruptly(node.consequent, statement, includeThrow)) ||
      (condition !== true &&
        node.alternate !== null &&
        completesAbruptly(node.alternate, statement, includeThrow))
    );
  }
  if (
    (node.type === "WhileStatement" && literalTruthiness(node.test) === false) ||
    (node.type === "ForStatement" && node.test && literalTruthiness(node.test) === false)
  )
    return false;
  if (node.type === "TryStatement" && node.finalizer && isDefinitelyAbrupt(node.finalizer))
    return completesAbruptly(node.finalizer, statement, includeThrow);
  if (node.type === "ReturnStatement" || (includeThrow && node.type === "ThrowStatement"))
    return true;
  if (
    (node.type === "BreakStatement" || node.type === "ContinueStatement") &&
    jumpsOut(node, statement)
  )
    return true;
  return childNodes(node).some((child) => completesAbruptly(child, statement, includeThrow));
}

/** Whether a `break` or `continue` leaves `statement`, or continues the loop around it. */
function jumpsOut(jump: NodeOf<"BreakStatement" | "ContinueStatement">, statement: Node): boolean {
  let target: Node | null | undefined = jump.parent;
  while (target) {
    if (
      jump.label
        ? target.type === "LabeledStatement" && target.label.name === jump.label.name
        : iterationTypes.has(target.type) ||
          (jump.type === "BreakStatement" && target.type === "SwitchStatement")
    )
      break;
    target = target.parent;
  }
  if (!target || isWithin(target, statement)) return false;
  const loop = target.type === "LabeledStatement" ? target.body : target;
  return jump.type === "BreakStatement" || loop !== statement.parent;
}
