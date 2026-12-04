import type { Statement } from "oxc-parser";
import {
  isFunctionNode,
  propertyName,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { exportedName } from "../../../../../core/internal/shared-state-sources.js";
import { isGuardLayer } from "./routes.js";
import {
  CALLER_HEADER,
  CALLER_READER,
  SESSION_USER_FIELD,
  hasFunctionBinding,
  isAuthHttpError,
  isMissingSessionUser,
  isPure,
  isPureBinding,
  readsConfigFlag,
  returnsEmpty,
  throwsAuthError,
  type SessionIdentity,
} from "./identity.js";
import {
  findGuardFunction,
  isCurrentRequest,
  localConst,
  localFunction,
  scriptReferences,
  serverImportName,
  serverUtilExports,
  staticPropertyName,
  type GuardFunction,
  type GuardResolver,
  type GuardVerdict,
  type ParsedModule,
  type ScriptReferences,
} from "./modules.js";

const BUILT_IN_GUARDS = new Set([
  "requireUserSession",
  "requireMcpAdminToken",
  "requireAuth",
  "authGuard",
  "protectRoute",
]);

// `inlineSession` is for route handlers only: an app helper's exit just returns to its caller.
export function isGuardedFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  fn: Node | null | undefined,
  { inlineSession = false, allowReturn = true } = {},
): boolean {
  if (!isFunctionNode(fn)) return false;
  const event = fn.params.at(0);
  return (
    event?.type === "Identifier" &&
    guardStatement(resolver, module, fn, event.name, [], inlineSession, allowReturn) >= 0
  );
}

// The index of the statement in fn's body that guards with `event` before any control flow, or -1.
export function guardStatement(
  resolver: GuardResolver,
  module: ParsedModule,
  fn: FunctionNode,
  event: string,
  enclosing: FunctionNode[] = [],
  inlineSession = false,
  allowReturn = true,
): number {
  const isGuard = (node: Node | null | undefined, mustSettle: boolean): boolean => {
    const awaited = node?.type === "AwaitExpression";
    const expression = node?.type === "AwaitExpression" ? node.argument : node;
    if (expression?.type !== "CallExpression" || expression.callee.type !== "Identifier")
      return false;
    const argument = expression.arguments.at(0);
    if (argument?.type !== "Identifier" || argument.name !== event) return false;
    const name = expression.callee.name;
    // A declaration in the handler can shadow an imported or auto-imported guard.
    // Conservatively reject the call when the handler contains any same-named binding.
    if ([fn, ...enclosing].some((scope) => hasFunctionBinding(scope, name))) return false;
    const verdict = guardVerdict(resolver, module, name, !mustSettle && allowReturn);
    return verdict !== null && (!mustSettle || awaited || verdict.sync);
  };
  // The user bindings (`const { user } = ...`) and whole-session bindings (`const session = ...`) a session read declares.
  const sessionRead = (declarator: NodeOf<"VariableDeclarator">) => {
    const init = declarator.init;
    const read = init?.type === "AwaitExpression" ? init.argument : init;
    if (
      read?.type !== "CallExpression" ||
      read.callee.type !== "Identifier" ||
      !CALLER_READER.test(read.callee.name)
    )
      return null;
    const reader = read.callee.name;
    const argument = read.arguments.at(0);
    if (
      argument?.type !== "Identifier" ||
      argument.name !== event ||
      !read.arguments.every(isPure) ||
      [fn, ...enclosing].some((scope) => hasFunctionBinding(scope, reader))
    )
      return null;
    const id = declarator.id;
    if (id.type === "Identifier") return { users: [], sessions: [id.name] };
    if (id.type !== "ObjectPattern") return { users: [], sessions: [] };
    const users = id.properties.flatMap((property) =>
      property.type === "Property" &&
      !property.computed &&
      SESSION_USER_FIELD.test(propertyName(property) ?? "") &&
      property.value.type === "Identifier"
        ? [property.value.name]
        : [],
    );
    return { users, sessions: [] };
  };
  const isExit = (statement: Node | null | undefined, allowReturn: boolean): boolean => {
    if (
      statement?.type !== "ThrowStatement" &&
      (!allowReturn || statement?.type !== "ReturnStatement" || returnsEmpty(statement))
    )
      return false;
    const throwing = statement.type === "ThrowStatement";
    const value = statement.argument;
    if (value === null || isPure(value)) return true;
    if (
      !throwing &&
      value.type === "NewExpression" &&
      value.callee.type === "Identifier" &&
      value.callee.name === "Response" &&
      value.arguments.every(isPure) &&
      !scriptReferences(module.program).get(value.callee)?.resolved
    )
      return true;
    const call = value.type === "AwaitExpression" ? value.argument : value;
    if (call.type !== "CallExpression" || !call.arguments.every(isPure)) return false;
    const name = call.callee.type === "Identifier" ? call.callee.name : null;
    return (
      name !== null &&
      (throwing ? name === "createError" : ["sendRedirect", "navigateTo"].includes(name)) &&
      ![fn, ...enclosing].some((scope) => hasFunctionBinding(scope, name))
    );
  };
  const exits = (node: Node, allowReturn: boolean): boolean => {
    const statements: Node[] = node.type === "BlockStatement" ? node.body : [node];
    if (!isExit(statements.at(-1), allowReturn)) return false;
    return statements
      .slice(0, -1)
      .every(
        (statement) =>
          statement.type === "EmptyStatement" ||
          (statement.type === "VariableDeclaration" &&
            statement.declarations.every(
              (item) => item.id.type === "Identifier" && isPure(item.init),
            )),
      );
  };
  const identity: SessionIdentity = { users: new Set(), sessions: new Set() };
  // A request can already have written something by the time an inline check rejects it.
  let effects = false;
  const body = fn.body;
  if (!body) return -1;
  if (body.type !== "BlockStatement") return isGuard(body, false) ? 0 : -1;
  for (const [index, statement] of body.body.entries()) {
    if (statement.type === "ReturnStatement")
      return isGuard(statement.argument, false) ? index : -1;
    if (statement.type === "ExpressionStatement") {
      if (isGuard(statement.expression, true)) return index;
      effects = true;
    } else if (statement.type === "VariableDeclaration") {
      if (statement.declarations.some((item) => isGuard(item.init, true))) return index;
      for (const declarator of statement.declarations) {
        const read = sessionRead(declarator);
        for (const name of read?.users ?? []) identity.users.add(name);
        for (const name of read?.sessions ?? []) identity.sessions.add(name);
        if ((!read && !isPure(declarator.init)) || !isPureBinding(declarator.id)) effects = true;
      }
    } else if (statement.type === "IfStatement" && !statement.alternate) {
      if (
        inlineSession &&
        !effects &&
        exits(statement.consequent, allowReturn) &&
        isMissingSessionUser(statement.test, identity)
      )
        return index;
      if (
        !exits(statement.consequent, false) ||
        (!isPure(statement.test) && !readsConfigFlag(statement.test))
      )
        return -1;
    } else if (statement.type !== "EmptyStatement") {
      // Stop before control flow that could bypass or catch a later guard.
      return -1;
    }
  }
  return -1;
}

export function guardVerdict(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
  allowReturn = false,
): GuardVerdict | null {
  const key = `${module.file}\0${name}\0${allowReturn}`;
  if (resolver.verdicts.has(key)) return resolver.verdicts.get(key) ?? null;
  resolver.verdicts.set(key, null);
  const guard = findGuardFunction(resolver, module, name);
  const proven = guard ? guardFunctionVerdict(resolver, guard, allowReturn) : null;
  const verdict = proven ?? (isKnownGuard(resolver, module, name) ? { sync: false } : null);
  resolver.verdicts.set(key, verdict);
  return verdict;
}

function isKnownGuard(resolver: GuardResolver, module: ParsedModule, name: string): boolean {
  const configured = resolver.configured.has(name);
  for (const statement of module.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const specifier = statement.specifiers.find((item) => item.local.name === name);
    if (!specifier) continue;
    if (
      statement.importKind === "type" ||
      (specifier.type === "ImportSpecifier" && specifier.importKind === "type") ||
      specifier.type === "ImportNamespaceSpecifier"
    )
      return false;
    if (configured) return true;
    if (specifier.type !== "ImportSpecifier") return false;
    const imported = exportedName(specifier.imported);
    if (statement.source.value === "@vite-hub/auth/server") return imported === "requireAuth";
    return (
      statement.source.value === "#imports" &&
      BUILT_IN_GUARDS.has(imported) &&
      !serverUtilExports(resolver).has(imported)
    );
  }
  return (
    configured ||
    (BUILT_IN_GUARDS.has(name) &&
      localFunction(module, name) === undefined &&
      !serverUtilExports(resolver).has(name))
  );
}

// Evidence that an app function is a guard: it takes the event, throws a 401 or 403 HTTP error on
// a failing branch (or first awaits another guard), and never answers with a missing identity.
export function guardFunctionVerdict(
  resolver: GuardResolver,
  guard: GuardFunction,
  allowReturn: boolean,
): GuardVerdict | null {
  const { module, fn } = guard;
  if (fn.type === "CallExpression")
    return isGuardLayer(resolver, module, fn, new Set(), false) ? { sync: false } : null;
  const event = fn.params.at(0);
  if (fn.generator || event?.type !== "Identifier") return null;
  const body = fn.body;
  if (body?.type !== "BlockStatement")
    return isGuardedFunction(resolver, module, fn, { allowReturn }) ? { sync: false } : null;
  if (returnsEmpty(body))
    return isGuardedFunction(resolver, module, fn, { allowReturn }) ? { sync: false } : null;
  if (throwsAuthError(body.body) || rejectsWrongRuntimeCredential(module, event, body.body))
    return { sync: !fn.async };
  return isGuardedFunction(resolver, module, fn, { inlineSession: true, allowReturn })
    ? { sync: false }
    : null;
}

// `event` is the guard's first parameter and `statements` its body; the caller rules out generators.
function rejectsWrongRuntimeCredential(
  module: ParsedModule,
  event: NodeOf<"Identifier">,
  statements: Statement[],
): boolean {
  const declarations = new Set<NodeOf<"VariableDeclarator">>();
  const required = new Set<string>();
  const isRuntimeConfig = (references: ScriptReferences, node: Node | null | undefined): boolean =>
    isCurrentRequest(node, event.name) &&
    serverImportName(references, node.callee, ["#imports", "#app", "nuxt/app"]) ===
      "useRuntimeConfig";
  const isPrivateKey = (key: string) => key !== "" && key !== "app" && key !== "public";
  const isPrivateConfig = (references: ScriptReferences, node: NodeOf<"Identifier">): boolean => {
    const declaration = localConst(references, node);
    if (!declaration || !declarations.has(declaration)) return false;
    const { id, init } = declaration;
    if (id.type === "ObjectPattern") {
      return (
        isRuntimeConfig(references, init) &&
        id.properties.some(
          (entry) =>
            entry.type === "Property" &&
            entry.value.type === "Identifier" &&
            entry.value.name === node.name &&
            isPrivateKey(staticPropertyName(entry)),
        )
      );
    }
    if (init?.type !== "MemberExpression" || !isPrivateKey(staticPropertyName(init))) return false;
    if (isRuntimeConfig(references, init.object)) return true;
    const config = localConst(references, init.object);
    return (
      config !== undefined &&
      declarations.has(config) &&
      config.id.type === "Identifier" &&
      config.start < declaration.start &&
      isRuntimeConfig(references, config.init) &&
      references.get(init.object)?.resolved?.references.filter((ref) => ref.isRead()).length === 1
    );
  };
  const isRequestCredential = (
    references: ScriptReferences,
    node: Node | null | undefined,
  ): boolean => {
    const declaration = localConst(references, node);
    const value =
      declaration && declarations.has(declaration) && declaration.id.type === "Identifier"
        ? declaration.init
        : node;
    if (value?.type !== "CallExpression" || value.arguments.length !== 2) return false;
    const [request, field] = value.arguments;
    const eventBinding = references.get(request)?.resolved;
    if (
      scopeNode(eventBinding?.defs.at(0)?.name) !== event ||
      eventBinding?.references.some((ref) => ref.isWrite())
    )
      return false;
    if (field.type !== "Literal" || typeof field.value !== "string") return false;
    const name = serverImportName(references, value.callee, ["h3", "#imports"]);
    return (
      name === "getCookie" ||
      ((name === "getRequestHeader" || name === "getHeader") && CALLER_HEADER.test(field.value))
    );
  };
  for (const statement of statements) {
    if (statement.type === "VariableDeclaration") {
      if (statement.kind === "const") {
        for (const declaration of statement.declarations) declarations.add(declaration);
      }
      continue;
    }
    if (statement.type === "EmptyStatement") continue;
    if (statement.type !== "IfStatement" || statement.alternate) return false;
    const branch = statement.consequent;
    const failure =
      branch.type === "BlockStatement" && branch.body.length === 1 ? branch.body[0] : branch;
    if (failure.type !== "ThrowStatement") return false;
    const test = statement.test;
    if (test.type === "UnaryExpression" && test.operator === "!") {
      const references = scriptReferences(module.program);
      if (test.argument.type === "Identifier" && isPrivateConfig(references, test.argument))
        required.add(test.argument.name);
    } else if (
      test.type === "BinaryExpression" &&
      test.operator === "!==" &&
      isAuthHttpError(failure.argument)
    ) {
      const references = scriptReferences(module.program);
      const matches = (credential: Node, secret: Node) =>
        secret.type === "Identifier" &&
        required.has(secret.name) &&
        isRequestCredential(references, credential);
      if (matches(test.left, test.right) || matches(test.right, test.left)) return true;
    }
  }
  return false;
}
