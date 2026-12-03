import type { RuleContext } from "../../../../core/index.js";
import type { AnyNode } from "../shared.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { knownLiteral, knownNullish } from "./evaluate.js";
import type { Path } from "./paths.js";
import { isUndefinedArgument } from "./scope.js";

const h3Sources = new Set(["h3", "nitro/h3"]);

export function isH3Reference(
  node: AnyNode,
  name: string,
  resolve: Path["resolveBinding"],
  autoImports: boolean,
): boolean {
  if (node?.type === "MemberExpression") {
    const key = node.computed ? node.property.value : node.property.name;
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
    (specifier.imported.name ?? specifier.imported.value) === name &&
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
export function isHttpErrorClass(node: AnyNode, path: Path): boolean {
  return (
    (path.h3Major ?? 2) >= 2 &&
    isH3Reference(node, "HTTPError", path.resolveBinding, path.autoImports)
  );
}

/** `HTTPError.<name>`, such as the `HTTPError.isError` guard or the `HTTPError.status` factory. */
export function isHttpErrorMember(node: AnyNode, name: string, path: Path): boolean {
  if (node?.type !== "MemberExpression") return false;
  const key = node.computed ? knownLiteral(node.property, path) : node.property.name;
  return key === name && isHttpErrorClass(unwrapExpression(node.object, TYPE_AND_PARENS), path);
}

/** Which h3 API builds the HTTP error in a call: `createError`, or h3 v2's `HTTPError`. */
export function httpErrorFactory(
  node: AnyNode,
  path: Path,
): "createError" | "HTTPError" | undefined {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  const callee = unwrapExpression(node?.callee, TYPE_AND_PARENS);
  if (node?.type === "NewExpression")
    return isHttpErrorClass(callee, path) ? "HTTPError" : undefined;
  if (node?.type !== "CallExpression") return;
  if (isH3Reference(callee, "createError", path.resolveBinding, path.autoImports))
    return "createError";
  if (isHttpErrorMember(callee, "status", path)) return "HTTPError";
}

export function isHttpErrorInstance(node: AnyNode, path: Path): boolean {
  const factory = httpErrorFactory(node, path);
  if (factory === "HTTPError") return true;
  if (factory !== "createError") return false;
  // h3 v2's createError always constructs a new HTTPError; v1 returns option objects that look
  // like H3 errors as they are.
  if ((path.h3Major ?? 0) >= 2) return true;
  return Boolean(
    resolvedObject(node.arguments[0], path)?.properties.every(
      (property: AnyNode) =>
        property.type !== "SpreadElement" &&
        !property.computed &&
        !["constructor", "__proto__"].includes(property.key?.name ?? property.key?.value),
    ),
  );
}

export function numericStatus(
  node: AnyNode,
  path: Path,
  visited = new Set<AnyNode>(),
): number | undefined {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  if (visited.has(node)) return;
  visited.add(node);
  const literal = knownLiteral(node, path);
  if (typeof literal === "number") return literal;
  if (node?.type === "MemberExpression") {
    const object = resolvedObject(node.object, path);
    const key = node.computed ? knownLiteral(node.property, path) : node.property.name;
    if (object && key !== undefined) {
      for (const property of [...object.properties].reverse()) {
        if (
          property.type === "SpreadElement" ||
          (property.computed && knownLiteral(property.key, path) === undefined)
        )
          return;
        const propertyKey = property.computed
          ? knownLiteral(property.key, path)
          : (property.key?.name ?? property.key?.value);
        if (propertyKey === key) return numericStatus(property.value, path, visited);
      }
    }
  }
  if (node?.type === "UnaryExpression" && (node.operator === "+" || node.operator === "-")) {
    const value = numericStatus(node.argument, path, visited);
    return value === undefined ? undefined : node.operator === "-" ? -value : value;
  }
  if (node?.type !== "BinaryExpression") return;
  const left = numericStatus(node.left, path, visited);
  const right = numericStatus(node.right, path, visited);
  if (left === undefined || right === undefined) return;
  if (node.operator === "+") return left + right;
  if (node.operator === "-") return left - right;
  if (node.operator === "*") return left * right;
  if (node.operator === "/") return left / right;
}

export function resolvedObject(node: AnyNode, path: Path): AnyNode {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  const object = node?.type === "Identifier" ? path.objects?.get(path.resolveBinding(node)) : node;
  return object?.type === "ObjectExpression" ? object : undefined;
}

export function moduleBindings(
  root: AnyNode,
  enclosingFunction: AnyNode,
  resolveBinding: Path["resolveBinding"],
): Pick<Path, "literals" | "objects"> {
  const literals = new Map<AnyNode, { literal: unknown }>();
  const objects = new Map<AnyNode, AnyNode>();
  let containing = enclosingFunction;
  while (parentOf(containing) && parentOf(containing) !== root) containing = parentOf(containing);
  if (root.type !== "Program" || !containing) return { literals, objects };
  for (const statement of root.body.slice(0, root.body.indexOf(containing))) {
    const expression = statement.type === "ExpressionStatement" ? statement.expression : undefined;
    if (
      expression?.type === "AssignmentExpression" &&
      expression.left.type === "MemberExpression" &&
      expression.left.object.type === "Identifier"
    ) {
      const binding = resolveBinding(expression.left.object);
      const object = objects.get(binding);
      const key = expression.left.computed
        ? knownLiteral(expression.left.property, {
            outcome: "normal",
            budget: { remaining: 4096 },
            conditions: new Map(),
            resolveBinding,
            autoImports: false,
            literals,
          })
        : expression.left.property.name;
      if (object && (key === "statusCode" || key === "status")) {
        if (expression.operator === "=")
          objects.set(binding, {
            ...object,
            properties: [
              ...object.properties,
              { type: "Property", key: { type: "Identifier", name: key }, value: expression.right },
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

export function httpStatus(node: AnyNode, path: Path): number | "server-error" | undefined {
  node = unwrapExpression(node, TYPE_AND_PARENS);
  const callee = unwrapExpression(node?.callee, TYPE_AND_PARENS);
  if (
    ["NewExpression", "CallExpression"].includes(node?.type) &&
    callee?.type === "Identifier" &&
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
    ].includes(callee?.name)
  )
    return "server-error";
  const factory = httpErrorFactory(node, path);
  if (!factory) return;
  if (node.type === "CallExpression" && factory === "HTTPError") {
    // HTTPError.status(status, statusText, details) spreads details first, so its status wins.
    const status = numericStatus(node.arguments[0], path);
    return status ? sanitizedStatus(status) : undefined;
  }
  if (factory === "HTTPError" || (path.h3Major ?? 0) >= 2) return httpErrorStatus(node, path);
  let options = unwrapExpression(node.arguments?.[0], TYPE_AND_PARENS);
  if (options?.type === "Identifier") options = path.objects?.get(path.resolveBinding(options));
  if (!options || (options.type === "Literal" && typeof options.value === "string")) return 500;
  if (options.type !== "ObjectExpression") return;
  const statuses = optionStatuses(options, path, new Set());
  if (statuses.has("statusCode")) return statuses.get("statusCode");
  return statuses.has("status") ? statuses.get("status") : 500;
}

// new HTTPError(message?, details) and h3 v2's createError read `status || statusCode`, then the
// cause's status, and sanitize anything outside 100-599 to 500.
function httpErrorStatus(node: AnyNode, path: Path): number | undefined {
  const [first, second] = (node.arguments ?? []).map((node: AnyNode) =>
    unwrapExpression(node, TYPE_AND_PARENS),
  );
  if (first?.type === "SpreadElement" || second?.type === "SpreadElement") return;
  // The typed overloads take details second only after a string message.
  const message =
    first?.type === "TemplateLiteral" ||
    typeof knownLiteral(first, path) === "string" ||
    (second && !resolvedObject(first, path));
  if (first && !message) return detailsStatus(first, path);
  return second ? detailsStatus(second, path) : 500;
}

function detailsStatus(node: AnyNode, path: Path): number | undefined {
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
    (property: AnyNode) =>
      property.type === "SpreadElement" ||
      property.computed ||
      (property.key?.name ?? property.key?.value) === "cause",
  );
  return hasCause ? undefined : 500;
}

function sanitizedStatus(status: number): number {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500;
}

function optionStatuses(
  options: AnyNode,
  path: Path,
  visited: Set<AnyNode>,
): Map<string, number | undefined> {
  const statuses = new Map<string, number | undefined>();
  if (visited.has(options)) return statuses;
  visited.add(options);
  for (const property of options.properties) {
    if (property.type === "SpreadElement") {
      const source = unwrapExpression(property.argument, TYPE_AND_PARENS);
      const object =
        source?.type === "Identifier" ? path.objects?.get(path.resolveBinding(source)) : source;
      if (object?.type === "ObjectExpression" && !visited.has(object)) {
        for (const [key, status] of optionStatuses(object, path, visited))
          statuses.set(key, status);
      } else {
        statuses.set("statusCode", undefined);
        statuses.set("status", undefined);
      }
      continue;
    }
    const key = property.computed
      ? knownLiteral(property.key, path)
      : (property.key?.name ?? property.key?.value);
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
