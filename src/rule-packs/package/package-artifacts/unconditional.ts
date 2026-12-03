import { unwrapExpression, PARENS, TYPE_AND_PARENS } from "../../../core/ast.js";
import {
  isImmediateInvocation,
  isUndefined,
  literalPropertyName,
  shadowsName,
} from "./bindings.js";
import {
  childNodes,
  isWithin,
  isFunctionLike,
  isFunctionExpression,
  isClass,
  hasHeritage,
  isPropertyDeclaration,
  isPropertyAssignment,
  isOptionalChain,
  accessName,
  isIdentifier,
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
  type Node,
} from "./nodes.js";

// Widened to string so a lookup takes any node type.
const wrapperTypes: ReadonlySet<string> = TYPE_AND_PARENS;

export function hasAncestor(node: Node, predicate: (node: Node) => boolean): boolean {
  for (let current = node; current; current = current.parent) if (predicate(current)) return true;
  return false;
}

function isDecoratorExpression(node: Node, ancestor: Node): boolean {
  for (let current = node.parent; current && current !== ancestor; current = current.parent)
    if (current.type === "Decorator")
      return (
        current.parent === ancestor ||
        (current.parent?.parent === ancestor && ancestor.params?.includes(current.parent))
      );
  return false;
}

export function isNonAbruptElement(node: Node): boolean {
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
          !node.argument.regex &&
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
        (property: Node) =>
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
      return isLiteralExpression(node) || isUndefined(node) || isKeywordLiteral(node);
  }
}

function isNonAbruptStatement(statement: Node): boolean {
  switch (statement.type) {
    case "ExpressionStatement":
      return isNonAbruptElement(statement.expression);
    case "VariableDeclaration":
      return statement.declarations.every(
        (declaration: Node) =>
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

function isValidClassHeritage(node: Node): boolean {
  node = unwrapExpression(node, PARENS);
  return (
    isNullLiteral(node) ||
    (node.type === "ClassExpression" && !hasHeritage(node) && node.body.body.length === 0) ||
    (isFunctionExpression(node) && !node.generator && !node.async)
  );
}

function isExportsTarget(left: Node, assignment: Node): boolean {
  if (left.type === "Identifier") return true;
  if (left.type !== "MemberExpression") return false;
  const object = left.object;
  const moduleExports =
    accessName(object) === "exports" &&
    isIdentifier(object.object, "module") &&
    !shadowsName(assignment, "module");
  if (!left.computed)
    return (
      (isIdentifier(object, "exports") && !shadowsName(assignment, "exports")) ||
      (isIdentifier(object, "module") &&
        accessName(left) === "exports" &&
        !shadowsName(assignment, "module")) ||
      moduleExports
    );
  return (
    isNonAbruptElement(left.property) &&
    ((isIdentifier(object, "exports") && !shadowsName(assignment, "exports")) || moduleExports)
  );
}

function hasAbruptPredecessor(node: Node, parent: Node): boolean {
  switch (parent.type) {
    case "TemplateLiteral": {
      const index = parent.expressions.findIndex((expression: Node) => isWithin(node, expression));
      return (
        index >= 0 &&
        parent.expressions.slice(0, index).some((expression: Node) => {
          expression = unwrapExpression(expression, PARENS);
          return (
            !isNonAbruptElement(expression) ||
            !(
              isLiteralExpression(expression) ||
              isUndefined(expression) ||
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
      const index = parent.expressions.findIndex((expression: Node) => isWithin(node, expression));
      return parent.expressions
        .slice(0, Math.max(index, 0))
        .some((expression: Node) => !isNonAbruptElement(expression));
    }
    case "ArrayPattern":
      if (!isAssignmentTarget(parent)) return false;
    // falls through
    case "ArrayExpression":
      return parent.elements
        .slice(
          0,
          parent.elements.findIndex((item: Node) => item && isWithin(node, item)),
        )
        .some((item: Node) => !isNonAbruptElement(item));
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
      const index = parent.declarations.findIndex((declaration: Node) =>
        isWithin(node, declaration),
      );
      return (
        index >= 0 &&
        parent.declarations
          .slice(0, index)
          .some(
            (declaration: Node) =>
              Boolean(declaration.init) && !isNonAbruptElement(declaration.init),
          )
      );
    }
    case "ObjectPattern":
      if (!isAssignmentTarget(parent)) return false;
    // falls through
    case "ObjectExpression": {
      const index = parent.properties.findIndex((property: Node) => isWithin(node, property));
      const current = parent.properties[index];
      return (
        index >= 0 &&
        (parent.properties
          .slice(0, index)
          .some(
            (property: Node) =>
              property.type !== "Property" ||
              property.shorthand ||
              (property.computed && !isNonAbruptElement(property.key)) ||
              (isPropertyAssignment(property) && !isNonAbruptElement(property.value)),
          ) ||
          (isPropertyAssignment(current) &&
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
    isUndefined(node) ||
    isLiteralExpression(node) ||
    ((node.type === "ObjectExpression" || node.type === "ArrayExpression") &&
      isNonAbruptElement(node)) ||
    isKeywordLiteral(node)
  );
}

function isImmediateField(field: Node): boolean {
  const owner = field.parent?.parent;
  if (owner?.type !== "ClassExpression" || hasHeritage(owner) || owner.decorators?.length)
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
    if (member.computed || member.type === "StaticBlock" || member.decorators?.length) return false;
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

function hasAbruptClassPrefix(member: Node, node: Node): boolean {
  const owner = member.parent?.parent;
  if (!isClass(owner)) return false;
  const members = owner.body.body;
  return (
    (owner.superClass && !isValidClassHeritage(owner.superClass)) ||
    (isPropertyDeclaration(member) &&
      member.computed &&
      member.value &&
      isWithin(node, member.value) &&
      !isNonAbruptElement(member.key)) ||
    members
      .slice(0, members.indexOf(member))
      .some(
        (previous: Node) =>
          (previous.computed && !isNonAbruptElement(previous.key)) ||
          (previous.type === "StaticBlock" && !previous.body.every(isNonAbruptStatement)) ||
          (isPropertyDeclaration(previous) &&
            previous.static &&
            previous.value &&
            !isNonAbruptElement(previous.value)),
      )
  );
}

/**
 * The awaited calls around an `import()` or `require()` call, such as `Promise.all([...])` or a
 * `.then()` chain, or undefined when the call is not loaded on every path through them.
 */
function awaitedChain(
  node: Node,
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
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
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
    if (wrapperTypes.has(parent?.type)) {
      expression = parent;
      continue;
    }
    // TypeScript nests comma expressions to the left, so only the last operand of a sequence
    // with non-abrupt predecessors climbs out of it.
    if (parent?.type !== "SequenceExpression") return expression;
    const index = parent.expressions.indexOf(expression);
    if (
      index !== parent.expressions.length - 1 ||
      !parent.expressions.slice(0, index).every(isNonAbruptElement)
    )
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
    const elements = expression.parent.elements;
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
function mayRecover(name: string, args: Node[]): boolean {
  if (name === "then") return args.length > 2 || (args[1] && !isNonCallable(args[1]));
  return (
    args.length > 1 ||
    (name === "catch" &&
      args[0] &&
      !isNonCallable(args[0]) &&
      !(
        (args[0].type === "ArrowFunctionExpression" || isFunctionExpression(args[0])) &&
        args[0].body.type === "BlockStatement" &&
        isRethrowingCatch(args[0].body)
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
    !(isFunctionExpression(immediate) || immediate?.type === "ArrowFunctionExpression") ||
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
      ((parent.handler &&
        (isWithin(node, parent.handler) ||
          (isWithin(node, parent.block) &&
            (!isRethrowingCatch(parent.handler.body) ||
              parent.block.body
                .slice(
                  0,
                  parent.block.body.findIndex((statement: Node) => isWithin(node, statement)),
                )
                .some((statement: Node) => !isNonAbruptStatement(statement)))))) ||
        (parent.finalizer &&
          !isWithin(node, parent.finalizer) &&
          hasAbruptCompletion(parent.finalizer, false)))) ||
    ((parent.type === "LogicalExpression" ||
      (parent.type === "AssignmentExpression" &&
        ["&&=", "||=", "??="].includes(parent.operator))) &&
      isWithin(node, parent.right)) ||
    (isOptionalChain(parent) &&
      (parent.type === "CallExpression" || parent.computed) &&
      !isWithin(node, parent.type === "CallExpression" ? parent.callee : parent.object))
  );
}

export function isUnconditional(node: Node, dynamic: boolean): boolean {
  const awaited = awaitedChain(node, dynamic);
  if (!awaited) return false;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (hasAbruptPredecessor(node, parent)) return false;
    if (leavesNodeConditional(node, parent, dynamic)) return false;
    if (
      parent.type === "BlockStatement" ||
      parent.type === "Program" ||
      parent.type === "StaticBlock"
    ) {
      const statements = parent.body;
      const index = statements.findIndex((statement: Node) => isWithin(node, statement));
      if (
        awaited.immediate &&
        parent.type === "BlockStatement" &&
        isFunctionLike(parent.parent) &&
        statements.slice(0, index).some((statement: Node) => !isNonAbruptStatement(statement))
      )
        return false;
      if (
        statements
          .slice(0, index)
          .some(
            (statement: Node) =>
              isDefinitelyAbrupt(statement) || hasAbruptCompletion(statement, false),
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
      return Boolean(statement.finalizer) && isDefinitelyAbrupt(statement.finalizer);
    case "BlockStatement":
      return statement.body.some(isDefinitelyAbrupt);
    case "IfStatement":
      return (
        Boolean(statement.alternate) &&
        isDefinitelyAbrupt(statement.consequent) &&
        isDefinitelyAbrupt(statement.alternate)
      );
    default:
      return false;
  }
}

function isRethrowingCatch(block: Node): boolean {
  const statements = block.body;
  const last = statements.at(-1);
  return (
    !!last &&
    statements.slice(0, -1).every(isNonAbruptStatement) &&
    (last.type === "ThrowStatement" ||
      (last.type === "BlockStatement" && isRethrowingCatch(last)) ||
      (last.type === "IfStatement" &&
        !!last.alternate &&
        last.consequent.type === "BlockStatement" &&
        last.alternate.type === "BlockStatement" &&
        isRethrowingCatch(last.consequent) &&
        isRethrowingCatch(last.alternate)))
  );
}

function literalTruthiness(node: Node): boolean | undefined {
  node = unwrapExpression(node, PARENS);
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

const iterationTypes = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "DoWhileStatement",
  "WhileStatement",
]);

function hasAbruptCompletion(statement: Node, includeThrow = true): boolean {
  let abrupt = false;
  function visit(node: Node) {
    if (abrupt || isFunctionLike(node)) return;
    if (node.type === "IfStatement") {
      visit(node.test);
      const condition = literalTruthiness(node.test);
      if (condition !== false) visit(node.consequent);
      if (condition !== true && node.alternate) visit(node.alternate);
      return;
    }
    if (
      (node.type === "WhileStatement" && literalTruthiness(node.test) === false) ||
      (node.type === "ForStatement" && node.test && literalTruthiness(node.test) === false)
    )
      return;
    if (node.type === "TryStatement" && node.finalizer && isDefinitelyAbrupt(node.finalizer)) {
      visit(node.finalizer);
      return;
    }
    if (node.type === "ReturnStatement" || (includeThrow && node.type === "ThrowStatement"))
      abrupt = true;
    if (node.type === "BreakStatement" || node.type === "ContinueStatement") {
      let target = node.parent;
      while (target) {
        if (
          node.label
            ? target.type === "LabeledStatement" && target.label.name === node.label.name
            : iterationTypes.has(target.type) ||
              (node.type === "BreakStatement" && target.type === "SwitchStatement")
        )
          break;
        target = target.parent;
      }
      if (target && !isWithin(target, statement)) {
        const loop = target.type === "LabeledStatement" ? target.body : target;
        if (node.type === "BreakStatement" || loop !== statement.parent) abrupt = true;
      }
    }
    for (const child of childNodes(node)) visit(child);
  }
  visit(statement);
  return abrupt;
}
