import { createRule, type RuleContext } from "../../../core/index.js";
import { diagnostics } from "../../../diagnostics.js";
import type { TSType } from "oxc-parser";
import { bindsName, isFunction } from "./shared.js";
import {
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  memberName,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

export const noLossySetCookieBridge = createRule({
  meta: {
    id: "vite/plugin/no-lossy-set-cookie-bridge",
    title: "Keep every Set-Cookie when copying Fetch response headers",
    category: "plugins",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://developer.mozilla.org/docs/Web/API/Headers/getSetCookie",
    requires: { script: true },
    prefilter: { names: ["setHeader"] },
  },
  create(ctx) {
    return {
      ForOfStatement(node) {
        if (!isHeadersIterable(node.right)) return;
        const key = forOfKeyName(node.left);
        if (key) reportSetHeaderCalls(ctx, node, node.body, key);
      },
      CallExpression(node) {
        const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
        if (callee.type !== "MemberExpression" || memberName(callee, TYPE_AND_PARENS) !== "forEach")
          return;
        if (!isHeadersMember(callee.object)) return;
        const callback = unwrapExpression(node.arguments.at(0), TYPE_PARENS_CHAIN);
        if (!isFunction(callback)) return;
        const key = callback.params.at(1);
        if (key?.type === "Identifier") reportSetHeaderCalls(ctx, node, callback.body, key.name);
      },
    };
  },
});

const SET_COOKIE = /set-cookie|getSetCookie/i;

function reportSetHeaderCalls(ctx: RuleContext, loop: Node, body: Node | null, key: string) {
  if (!body) return;
  const calls: Node[] = [];
  const keyReads: Node[] = [];
  walkBinding(body, key, (node) => {
    if (node.type === "Identifier" && node.name === key && !isSetHeaderName(node))
      keyReads.push(node);
    if (
      node.type === "CallExpression" &&
      isSetHeaderName(unwrapExpression(node.arguments.at(0), TYPE_PARENS_CHAIN), key)
    )
      calls.push(node);
  });
  if (calls.length === 0) return;
  const text = ctx.file.text;
  // Set-Cookie survives when the loop body skips it, or when the function writes it after the loop.
  if (SET_COOKIE.test(text.slice(body.start, body.end))) return;
  // A read of the key outside setHeader may be the check that skips Set-Cookie.
  if (keyReads.length > 0 && SET_COOKIE.test(text)) return;
  if (SET_COOKIE.test(text.slice(loop.end, enclosingFunction(loop).end))) return;
  for (const call of calls) {
    ctx.report(
      diagnostics.VITE0025({
        why: "Iterating Fetch Headers yields each Set-Cookie value as its own entry, and Node's setHeader replaces the previous value, so only the last cookie reaches the client.",
        fix: 'Copy Set-Cookie with res.setHeader("set-cookie", response.headers.getSetCookie()) or appendHeader, and skip "set-cookie" in this loop.',
      }),
      { file: ctx.file.path, range: ctx.range(call) },
    );
  }
}

const WRAPPER_TYPES: ReadonlySet<string> = TYPE_PARENS_CHAIN;

// The header name passed as the first argument of `target.setHeader(name, value)`.
function isSetHeaderName(node: Node | undefined, key?: string): boolean {
  if (node?.type !== "Identifier" || (key !== undefined && node.name !== key)) return false;
  let call = parentOf(node);
  while (call && WRAPPER_TYPES.has(call.type)) call = parentOf(call);
  if (
    call?.type !== "CallExpression" ||
    unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN) !== node
  )
    return false;
  const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
  return callee.type === "MemberExpression" && memberName(callee, TYPE_AND_PARENS) === "setHeader";
}

function isHeadersIterable(input: Node): boolean {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
  if (isHeadersMember(node)) return true;
  if (node.type !== "CallExpression" || node.arguments.length > 0) return false;
  const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
  return (
    callee.type === "MemberExpression" &&
    memberName(callee, TYPE_AND_PARENS) === "entries" &&
    isHeadersMember(callee.object)
  );
}

// Request headers carry Cookie, never Set-Cookie, so copying them loses nothing.
function isHeadersMember(input: Node): boolean {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
  if (node.type !== "MemberExpression" || memberName(node, TYPE_AND_PARENS) !== "headers")
    return false;
  const owner = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
  const name =
    owner.type === "MemberExpression"
      ? memberName(owner, TYPE_AND_PARENS)
      : owner.type === "Identifier"
        ? owner.name
        : undefined;
  return !(
    (typeof name === "string" && /(?:^|[a-z_])req(?:uest)?$/i.test(name)) ||
    (owner.type === "Identifier" && isRequestBinding(owner))
  );
}

function isRequestBinding(identifier: Node & { name: string }): boolean {
  let current = parentOf(identifier);
  while (current) {
    if (isFunction(current)) {
      const parameter = current.params.find(
        (param) => param.type === "Identifier" && param.name === identifier.name,
      );
      if (parameter?.type === "Identifier" && parameter.typeAnnotation)
        return isRequestType(parameter.typeAnnotation.typeAnnotation);
      return false;
    }
    if (
      current.type === "VariableDeclarator" &&
      current.id.type === "Identifier" &&
      current.id.name === identifier.name
    ) {
      return isRequestType(current.id.typeAnnotation?.typeAnnotation);
    }
    current = parentOf(current);
  }
  return false;
}

function isRequestType(node: TSType | undefined): boolean {
  const typeName = node?.type === "TSTypeReference" ? node.typeName : undefined;
  return typeName?.type === "Identifier" && typeName.name === "Request";
}

function forOfKeyName(left: Node): string | null {
  const pattern = left.type === "VariableDeclaration" ? left.declarations.at(0)?.id : left;
  const key = pattern?.type === "ArrayPattern" ? pattern.elements.at(0) : undefined;
  return key?.type === "Identifier" ? key.name : null;
}

function enclosingFunction(node: Node): Node {
  let current = parentOf(node);
  while (current) {
    if (isFunction(current)) return current;
    if (!parentOf(current)) return current;
    current = parentOf(current);
  }
  return node;
}

// Walks `node` without entering nested functions that rebind `name`.
function walkBinding(node: unknown, name: string, visit: (node: Node) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkBinding(child, name, visit);
    return;
  }
  if (!isNode(node)) return;
  if (isFunction(node) && node.params.some((param) => bindsName(param, name))) return;
  if (node.type === "SwitchStatement") {
    visit(node);
    walkBinding(node.discriminant, name, visit);
    const switchRebinds = node.cases.some((caseNode) =>
      caseNode.consequent.some((statement) => declaresLexical(statement, name)),
    );
    for (const caseNode of node.cases) {
      walkBinding(caseNode.test, name, visit);
      if (!switchRebinds) {
        for (const statement of caseNode.consequent) walkBinding(statement, name, visit);
      }
    }
    return;
  }
  if (rebinds(node, name)) return;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (key !== "__doctorParent") walkBinding(child, name, visit);
  }
}

function rebinds(node: Node, name: string): boolean {
  if (node.type === "BlockStatement")
    return node.body.some((statement) => declares(statement, name));
  if (node.type === "ForOfStatement" || node.type === "ForInStatement")
    return declares(node.left, name);
  if (node.type === "ForStatement") return declares(node.init, name);
  if (node.type === "CatchClause") return bindsName(node.param, name);
  return false;
}

function declaresLexical(statement: Node, name: string): boolean {
  if (statement.type === "VariableDeclaration" && statement.kind === "var") return false;
  return declares(statement, name);
}

function declares(statement: Node | null, name: string): boolean {
  if (statement?.type === "VariableDeclaration")
    return statement.declarations.some((declarator) => bindsName(declarator.id, name));
  return (
    (statement?.type === "FunctionDeclaration" || statement?.type === "ClassDeclaration") &&
    statement.id?.name === name
  );
}
