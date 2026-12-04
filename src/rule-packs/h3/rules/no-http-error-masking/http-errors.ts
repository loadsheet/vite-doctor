import type { IdentifierName, ObjectProperty } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { knownLiteral, knownNullish } from "./evaluate.js";
import {
  synthetic,
  unwrapSubject,
  type BindingKey,
  type Path,
  type ResolveBinding,
  type Subject,
} from "./paths.js";
import { isUndefinedArgument } from "./scope.js";

const h3Sources = new Set(["h3", "nitro/h3"]);

type Call = NodeOf<"CallExpression" | "NewExpression">;
type ObjectExpression = NodeOf<"ObjectExpression">;

/**
 * What a non-computed key or an import name spells: an identifier's name, else a literal's value
 * (a number key stays a number). Local: core `propertyKey` drops number keys.
 */
export function nameOrValue(node: Node): unknown {
  if (node.type === "Identifier" || node.type === "PrivateIdentifier") return node.name;
  return node.type === "Literal" ? node.value : undefined;
}

/** The key an object property spells: the known value of a computed key, else its name or value. */
export function objectPropertyKey(property: ObjectProperty, path: Path): unknown {
  return property.computed ? knownLiteral(property.key, path) : nameOrValue(property.key);
}

/** The property of a member expression: the known value of a computed one, else its name. */
export function memberKeyValue(node: NodeOf<"MemberExpression">, path: Path): unknown {
  return node.computed ? knownLiteral(node.property, path) : node.property.name;
}

export function isH3Reference(
  node: Subject | null | undefined,
  name: string,
  resolve: ResolveBinding,
  autoImports: boolean,
): boolean {
  if (node?.type === "MemberExpression") {
    // A computed property names a module only as a literal; any other expression has no value.
    const key = node.computed
      ? node.property.type === "Literal"
        ? node.property.value
        : undefined
      : node.property.name;
    if (key !== name || node.object.type !== "Identifier") return false;
    const specifier = parentOf(resolve(node.object));
    const declaration = parentOf(specifier);
    return (
      specifier?.type === "ImportNamespaceSpecifier" &&
      declaration?.type === "ImportDeclaration" &&
      declaration.importKind !== "type" &&
      h3Sources.has(declaration.source.value)
    );
  }
  if (node?.type !== "Identifier") return false;
  const binding = resolve(node);
  if (!binding) return autoImports && node.name === name;
  const specifier = parentOf(binding);
  const declaration = parentOf(specifier);
  return (
    specifier?.type === "ImportSpecifier" &&
    nameOrValue(specifier.imported) === name &&
    specifier.importKind !== "type" &&
    declaration?.type === "ImportDeclaration" &&
    declaration.importKind !== "type" &&
    h3Sources.has(declaration.source.value)
  );
}

export function h3RuntimeMajor(ctx: RuleContext): number | undefined {
  const h3 = ctx.project.runtimeGraph?.packages.h3;
  const major = h3?.state === "resolved" ? Number.parseInt(h3.version ?? "", 10) : Number.NaN;
  return Number.isFinite(major) ? major : undefined;
}

// h3 1.x has no HTTPError export, so there the name builds no HTTP error.
export function isHttpErrorClass(node: Subject | null | undefined, path: Path): boolean {
  return (
    (path.h3Major ?? 2) >= 2 &&
    isH3Reference(node, "HTTPError", path.resolveBinding, path.autoImports)
  );
}

/** `HTTPError.<name>`, such as the `HTTPError.isError` guard or the `HTTPError.status` factory. */
export function isHttpErrorMember(
  node: Subject | null | undefined,
  name: string,
  path: Path,
): boolean {
  if (node?.type !== "MemberExpression") return false;
  return (
    memberKeyValue(node, path) === name &&
    isHttpErrorClass(unwrapExpression(node.object, TYPE_AND_PARENS), path)
  );
}

/** Which h3 API builds the HTTP error in a call: `createError`, or h3 v2's `HTTPError`. */
export function httpErrorFactory(
  node: Subject | null | undefined,
  path: Path,
): "createError" | "HTTPError" | undefined {
  const call = unwrapSubject(node);
  if (call?.type === "NewExpression")
    return isHttpErrorClass(unwrapExpression(call.callee, TYPE_AND_PARENS), path)
      ? "HTTPError"
      : undefined;
  if (call?.type !== "CallExpression") return;
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  if (isH3Reference(callee, "createError", path.resolveBinding, path.autoImports))
    return "createError";
  if (isHttpErrorMember(callee, "status", path)) return "HTTPError";
}

export function isHttpErrorInstance(node: Subject | null | undefined, path: Path): boolean {
  const factory = httpErrorFactory(node, path);
  if (factory === "HTTPError") return true;
  if (factory !== "createError") return false;
  // h3 v2's createError always constructs a new HTTPError; v1 returns option objects that look
  // like H3 errors as they are.
  if ((path.h3Major ?? 0) >= 2) return true;
  const call = unwrapSubject(node);
  return Boolean(
    call?.type === "CallExpression" &&
    resolvedObject(call.arguments[0], path)?.properties.every((property) => {
      if (property.type === "SpreadElement" || property.computed) return false;
      const key = nameOrValue(property.key);
      return key !== "constructor" && key !== "__proto__";
    }),
  );
}

export function numericStatus(
  node: Subject | null | undefined,
  path: Path,
  visited = new Set<Subject>(),
): number | undefined {
  const expression = unwrapSubject(node);
  // A missing node has no literal, member or operator to read, so it has no status either way.
  if (!expression || visited.has(expression)) return;
  visited.add(expression);
  const literal = knownLiteral(expression, path);
  if (typeof literal === "number") return literal;
  if (expression.type === "MemberExpression") {
    const object = resolvedObject(expression.object, path);
    const key = memberKeyValue(expression, path);
    if (object && key !== undefined) {
      for (const property of [...object.properties].reverse()) {
        if (
          property.type === "SpreadElement" ||
          (property.computed && knownLiteral(property.key, path) === undefined)
        )
          return;
        if (objectPropertyKey(property, path) === key)
          return numericStatus(property.value, path, visited);
      }
    }
  }
  if (
    expression.type === "UnaryExpression" &&
    (expression.operator === "+" || expression.operator === "-")
  ) {
    const value = numericStatus(expression.argument, path, visited);
    return value === undefined ? undefined : expression.operator === "-" ? -value : value;
  }
  if (expression.type !== "BinaryExpression") return;
  const left = numericStatus(expression.left, path, visited);
  const right = numericStatus(expression.right, path, visited);
  if (left === undefined || right === undefined) return;
  if (expression.operator === "+") return left + right;
  if (expression.operator === "-") return left - right;
  if (expression.operator === "*") return left * right;
  if (expression.operator === "/") return left / right;
}

export function resolvedObject(
  node: Subject | null | undefined,
  path: Path,
): ObjectExpression | undefined {
  const expression = unwrapSubject(node);
  const object =
    expression?.type === "Identifier"
      ? path.objects?.get(path.resolveBinding(expression))
      : expression;
  return object?.type === "ObjectExpression" ? object : undefined;
}

export function moduleBindings(
  root: Node,
  enclosingFunction: Node | undefined,
  resolveBinding: ResolveBinding,
): Pick<Path, "literals" | "objects"> {
  const literals = new Map<BindingKey, { literal: unknown }>();
  const objects = new Map<BindingKey, ObjectExpression>();
  let containing = enclosingFunction;
  for (let parent = parentOf(containing); parent && parent !== root; parent = parentOf(containing))
    containing = parent;
  if (root.type !== "Program" || !containing) return { literals, objects };
  const modulePath: Path = {
    outcome: "normal",
    budget: { remaining: 4096 },
    conditions: new Map(),
    resolveBinding,
    autoImports: false,
    literals,
  };
  const statements: readonly Node[] = root.body;
  for (const statement of root.body.slice(0, statements.indexOf(containing))) {
    const expression = statement.type === "ExpressionStatement" ? statement.expression : undefined;
    if (
      expression?.type === "AssignmentExpression" &&
      expression.left.type === "MemberExpression" &&
      expression.left.object.type === "Identifier"
    ) {
      const binding = resolveBinding(expression.left.object);
      const object = objects.get(binding);
      const key = memberKeyValue(expression.left, modulePath);
      if (object && (key === "statusCode" || key === "status")) {
        if (expression.operator === "=")
          objects.set(binding, {
            ...object,
            properties: [
              ...object.properties,
              // `kind` is not "init", as the property this stands for had none, so calls through
              // it are not resolved.
              synthetic<ObjectProperty>({
                type: "Property",
                kind: "get",
                key: synthetic<IdentifierName>({ type: "Identifier", name: key }),
                value: expression.right,
                method: false,
                shorthand: false,
                computed: false,
              }),
            ],
          });
        else objects.delete(binding);
      } else if (object && key === undefined) objects.delete(binding);
    }
    const declarationStatement =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      declarationStatement?.type !== "VariableDeclaration" ||
      declarationStatement.kind !== "const"
    )
      continue;
    for (const declaration of declarationStatement.declarations) {
      if (declaration.id.type !== "Identifier") continue;
      const binding = resolveBinding(declaration.id);
      if (!binding) continue;
      if (declaration.init?.type === "Literal")
        literals.set(binding, { literal: declaration.init.value });
      else if (declaration.init?.type === "ObjectExpression")
        objects.set(binding, declaration.init);
    }
  }
  return { literals, objects };
}

export function httpStatus(
  node: Subject | null | undefined,
  path: Path,
): number | "server-error" | undefined {
  const call = unwrapSubject(node);
  if (call?.type !== "NewExpression" && call?.type !== "CallExpression") return;
  const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
  if (
    callee.type === "Identifier" &&
    !path.resolveBinding(callee) &&
    [
      "Error",
      "TypeError",
      "RangeError",
      "ReferenceError",
      "SyntaxError",
      "URIError",
      "EvalError",
      "AggregateError",
    ].includes(callee.name)
  )
    return "server-error";
  const factory = httpErrorFactory(call, path);
  if (!factory) return;
  if (call.type === "CallExpression" && factory === "HTTPError") {
    // HTTPError.status(status, statusText, details) spreads details first, so its status wins.
    const status = numericStatus(call.arguments[0], path);
    return status ? sanitizedStatus(status) : undefined;
  }
  if (factory === "HTTPError" || (path.h3Major ?? 0) >= 2) return httpErrorStatus(call, path);
  let options: Subject | undefined = unwrapExpression(call.arguments.at(0), TYPE_AND_PARENS);
  if (options?.type === "Identifier") options = path.objects?.get(path.resolveBinding(options));
  if (!options || (options.type === "Literal" && typeof options.value === "string")) return 500;
  if (options.type !== "ObjectExpression") return;
  const statuses = optionStatuses(options, path, new Set());
  if (statuses.has("statusCode")) return statuses.get("statusCode");
  return statuses.has("status") ? statuses.get("status") : 500;
}

// new HTTPError(message?, details) and h3 v2's createError read `status || statusCode`, then the
// cause's status, and sanitize anything outside 100-599 to 500.
function httpErrorStatus(call: Call, path: Path): number | undefined {
  // A call may supply fewer than two arguments.
  const supplied: readonly (Subject | undefined)[] = call.arguments.map((argument) =>
    unwrapExpression(argument, TYPE_AND_PARENS),
  );
  const [first, second] = supplied;
  if (first?.type === "SpreadElement" || second?.type === "SpreadElement") return;
  // The typed overloads take details second only after a string message.
  const message =
    first?.type === "TemplateLiteral" ||
    typeof knownLiteral(first, path) === "string" ||
    (second && !resolvedObject(first, path));
  if (first && !message) return detailsStatus(first, path);
  return second ? detailsStatus(second, path) : 500;
}

function detailsStatus(node: Subject, path: Path): number | undefined {
  if (isUndefinedArgument(node, path.resolveBinding) || knownNullish(node, path)) return 500;
  const details = resolvedObject(node, path);
  if (!details) return;
  const statuses = optionStatuses(details, path, new Set());
  for (const key of ["status", "statusCode"]) {
    if (!statuses.has(key)) continue;
    const status = statuses.get(key);
    if (status === undefined) return;
    if (status) return sanitizedStatus(status);
  }
  const hasCause = details.properties.some(
    (property) =>
      property.type === "SpreadElement" ||
      property.computed ||
      nameOrValue(property.key) === "cause",
  );
  return hasCause ? undefined : 500;
}

function sanitizedStatus(status: number): number {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
}

function optionStatuses(
  options: ObjectExpression,
  path: Path,
  visited: Set<ObjectExpression>,
): Map<string, number | undefined> {
  const statuses = new Map<string, number | undefined>();
  if (visited.has(options)) return statuses;
  visited.add(options);
  for (const property of options.properties) {
    if (property.type === "SpreadElement") {
      const source = unwrapExpression(property.argument, TYPE_AND_PARENS);
      const object =
        source.type === "Identifier" ? path.objects?.get(path.resolveBinding(source)) : source;
      if (object?.type === "ObjectExpression" && !visited.has(object)) {
        for (const [key, status] of optionStatuses(object, path, visited))
          statuses.set(key, status);
      } else {
        statuses.set("statusCode", undefined);
        statuses.set("status", undefined);
      }
      continue;
    }
    const key = objectPropertyKey(property, path);
    if (property.computed && key === undefined) {
      statuses.set("statusCode", undefined);
      statuses.set("status", undefined);
    } else if (key === "statusCode" || key === "status") {
      statuses.set(key, numericStatus(property.value, path));
    }
  }
  visited.delete(options);
  return statuses;
}
