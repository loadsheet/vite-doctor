import type { ScriptScope } from "../../../../core/internal/script-scope.js";
import type { Expression } from "oxc-parser";
import { isNode, type Node, type NodeOf } from "../../../../core/ast.js";

const CLIENT_FLAGS = new Set([
  "import.meta.client",
  "import.meta.browser",
  "process.client",
  "process.browser",
]);
const SERVER_FLAGS = new Set(["import.meta.server", "import.meta.env.SSR", "process.server"]);

export function isInlineCallback(call: NodeOf<"CallExpression">, child: Node): boolean {
  return (
    call.arguments.at(0) === child &&
    (child.type === "ArrowFunctionExpression" || child.type === "FunctionExpression")
  );
}

export function scriptParents(scope: ScriptScope): Map<Node, Node> {
  const parents = new Map<Node, Node>();
  const visit = (node: Node) => {
    for (const key of scope.visitorKeys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!isNode(child)) continue;
        parents.set(child, node);
        visit(child);
      }
    }
  };
  visit(scope.ast);
  return parents;
}

export function excludesRuntime(
  parents: ReadonlyMap<Node, Node>,
  node: Node,
  scope: ScriptScope,
  runtime: "client" | "server",
  callbackExcluded?: (call: NodeOf<"CallExpression">, child: Node) => boolean,
  options?: { knownFalse?: (test: Expression) => boolean; buildTime?: boolean },
): boolean {
  const truth = (test: Expression): boolean | undefined => {
    if (options?.knownFalse?.(test)) return false;
    if (test.type === "Literal") return Boolean(test.value);
    if (test.type === "UnaryExpression" && test.operator === "!") {
      const argument = truth(test.argument);
      return argument === undefined ? undefined : !argument;
    }
    if (test.type === "LogicalExpression") {
      const left = truth(test.left);
      const right = truth(test.right);
      if (test.operator === "&&") {
        if (left === false || right === false) return false;
        if (left === true) return right;
      }
      if (test.operator === "||") {
        if (left === true || right === true) return true;
        if (left === false) return right;
      }
    }
    if (
      !options?.buildTime &&
      test.type === "BinaryExpression" &&
      /^[!=]==?$/.test(test.operator)
    ) {
      const [typeOf, literal] =
        test.left.type === "UnaryExpression" ? [test.left, test.right] : [test.right, test.left];
      if (
        typeOf.type === "UnaryExpression" &&
        typeOf.operator === "typeof" &&
        typeOf.argument.type === "Identifier" &&
        ["window", "document"].includes(typeOf.argument.name) &&
        scope.references.get(typeOf.argument)?.resolved == null &&
        literal.type === "Literal" &&
        literal.value === "undefined"
      )
        return test.operator.startsWith("=") === (runtime === "server");
    }
    const name = memberPath(test, scope);
    if (name && CLIENT_FLAGS.has(name)) return runtime === "client";
    if (name && SERVER_FLAGS.has(name)) return runtime === "server";
  };
  const exits = (statement: Node): boolean => {
    if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement") return true;
    if (statement.type === "BlockStatement") return statement.body.some(exits);
    if (statement.type !== "IfStatement") return false;
    const result = truth(statement.test);
    if (result === true) return exits(statement.consequent);
    if (result === false) return !!statement.alternate && exits(statement.alternate);
    return !!statement.alternate && exits(statement.consequent) && exits(statement.alternate);
  };
  let child = node;
  for (let parent = parents.get(child); parent; child = parent, parent = parents.get(child)) {
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (child === parent.consequent && truth(parent.test) === false) return true;
      if (child === parent.alternate && truth(parent.test) === true) return true;
    } else if (parent.type === "LogicalExpression" && child === parent.right) {
      if (parent.operator === "&&" && truth(parent.left) === false) return true;
      if (parent.operator === "||" && truth(parent.left) === true) return true;
    } else if (parent.type === "BlockStatement" || parent.type === "Program") {
      const index = parent.body.findIndex((statement) => statement === child);
      if (index > 0 && parent.body.slice(0, index).some(exits)) return true;
    } else if (parent.type === "CallExpression" && callbackExcluded?.(parent, child)) {
      return true;
    }
  }
  return false;
}

function memberPath(node: Node, scope: ScriptScope): string | undefined {
  if (node.type === "Identifier")
    return scope.references.get(node)?.resolved == null ? node.name : undefined;
  if (node.type === "MetaProperty") return `${node.meta.name}.${node.property.name}`;
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  const object = memberPath(node.object, scope);
  return object && `${object}.${node.property.name}`;
}
