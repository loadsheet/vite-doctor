import { isBuiltin } from "node:module";
import type { Program } from "oxc-parser";
import { AWAIT, parentOf, TYPE_AND_PARENS, type Node, type NodeOf } from "../../../core/ast.js";
import type { Confidence, DoctorSeverity, RuleContext } from "../../../core/index.js";
import {
  fileScriptScope,
  fileTextScope,
  perFile,
  type ScopeVariable,
} from "../../../core/internal/script-scope.js";
import { constantValue, memberName } from "./_migration-helpers.js";
import {
  createRule,
  handlerEventParam,
  handlerFor,
  h3ExportName,
  importedName as specifierName,
  isFunctionNode,
  isH3Call,
  isH3HandlerFile,
  isH3Source,
  nearestFunctionOrProgram,
  propertyKey,
  report,
  resolveVariable,
  scopeChildren,
  scopeNode,
  soleDefinition,
  sourceForNode,
  unwrap,
  walkScriptLocal,
  type FunctionNode,
} from "./shared.js";

type ImportBindingDefinition = Extract<ScopeVariable["defs"][number], { type: "ImportBinding" }>;

export interface RawInputMatch {
  node: NodeOf<"VariableDeclarator">;
  variable: string;
  rawUtility: string;
  validatedUtility: string;
}

export interface ValidatedInputRuleOptions {
  id: string;
  title: string;
  description: string;
  rawUtilities: string[];
  validatedUtility: string;
  message: string;
  confidence: Confidence;
  severity?: DoctorSeverity;
  why?: string;
  requiresAsyncContext?: boolean;
  docsUrl?: string;
}

export interface MethodCheck {
  method: string;
  operator: "===" | "==" | "!==" | "!=";
  isNegative: boolean;
}

export function validatedInputSuggestion(utility: string) {
  return `Consider ${utility} only if using a validator callback preserves behavior; otherwise keep the read and validation separate. In H3 v1, false means validation failed, and the helper returns raw input when the callback returns true, null, or undefined.`;
}

export function createValidatedInputRule(opts: ValidatedInputRuleOptions) {
  const suggestion = validatedInputSuggestion(opts.validatedUtility);
  const severity = opts.severity ?? "warn";
  return createRule({
    meta: {
      id: opts.id,
      title: opts.title,
      description: opts.description,
      why: opts.why,
      recommendedReplacement: suggestion,
      category: "request",
      severity,
      confidence: opts.confidence,
      fixable: "suggestion",
      docsUrl: opts.docsUrl,
      requires: { script: true },
    },
    create(ctx) {
      if (!isH3HandlerFile(ctx)) return;
      let bindings: Map<number, Set<number>> | undefined;
      const canAwait = (node: Node) => !opts.requiresAsyncContext || canAwaitInBody(ctx, node);
      return {
        CallExpression(node) {
          if (
            !replaceableRawRead(ctx, node, opts.rawUtilities) ||
            !canAwait(node) ||
            !validatedInline(ctx, node)
          )
            return;
          report(ctx, node, opts.id, severity, "request", opts.message, suggestion);
        },
        VariableDeclarator(node) {
          if (!rawInputVariable(ctx, node, opts.rawUtilities) || !canAwait(node)) return;
          const match = rawInputValidatedNearby(
            ctx,
            node,
            opts.rawUtilities,
            opts.validatedUtility,
            (bindings ??= variableReferences(ctx)),
          );
          if (!match) return;
          report(ctx, match.node, opts.id, severity, "request", opts.message, suggestion);
        },
      };
    },
  });
}

function canAwaitInBody(ctx: RuleContext, node: Node) {
  const fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program" || fn.generator) return false;
  let child: Node = node;
  for (let parent = parentOf(child); parent; parent = parentOf(child)) {
    if (parent === fn)
      return child === fn.body && (fn.async || handlerFor(ctx, fn)?.awaitsResult === true);
    if (
      parent.type === "StaticBlock" ||
      (parent.type === "PropertyDefinition" && parent.value === child)
    )
      return false;
    child = parent;
  }
  return false;
}

function rawInputValidatedNearby(
  ctx: RuleContext,
  node: NodeOf<"VariableDeclarator">,
  rawUtilities: string[],
  validatedUtility: string,
  bindings: Map<number, Set<number>>,
): RawInputMatch | null {
  const input = rawInputVariable(ctx, node, rawUtilities);
  if (!input) return null;
  const scope = nearestFunctionOrProgram(node);
  const references = bindings.get(node.id.start);
  if (!scope || !references || !hasValidationOfVariable(ctx, scope, references, node.start))
    return null;
  return {
    node,
    variable: input.variable,
    rawUtility: h3ExportName(ctx, input.read.callee) ?? "",
    validatedUtility,
  };
}

const ipHeaders = new Set([
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "x-client-ip",
]);

/**
 * A read of a client IP header: `getHeader(event, name)` or `getRequestHeader(event, name)` from
 * h3, or a read through `event.req.headers` or `event.headers`.
 */
export function isIpHeaderRead(ctx: RuleContext, node: NodeOf<"CallExpression">) {
  const argument = isH3Call(ctx, node, ["getHeader", "getRequestHeader"])
    ? node.arguments.at(1)
    : isRequestHeadersGet(ctx, node.callee)
      ? node.arguments.at(0)
      : undefined;
  const header = argument && staticString(argument, ctx.file.text)?.toLowerCase();
  return Boolean(header && ipHeaders.has(header));
}

function isRequestHeadersGet(ctx: RuleContext, callee: Node) {
  if (callee.type !== "MemberExpression" || memberName(callee) !== "get") return false;
  const headers = callee.object;
  if (headers.type !== "MemberExpression" || memberName(headers) !== "headers") return false;
  const receiver = unwrap(headers.object);
  const event =
    receiver.type === "MemberExpression" && memberName(receiver) === "req"
      ? unwrap(receiver.object)
      : receiver;
  if (event.type !== "Identifier") return false;

  const variable = resolveVariable(ctx, event);
  const definition = soleDefinition(variable);
  if (definition?.type !== "Parameter" || definition.name.type !== "Identifier") return false;
  const fn = scopeNode<Node>(definition.node);
  if (handlerFor(ctx, fn)?.awaitsResult && handlerEventParam(ctx, fn) === variable) return true;
  const annotation = definition.name.typeAnnotation?.typeAnnotation;
  const typeName =
    annotation?.type === "TSTypeReference" ? scopeNode<Node>(annotation.typeName) : null;
  const binding = importBinding(ctx, typeName);
  return Boolean(
    binding &&
    binding.parent.type === "ImportDeclaration" &&
    isH3Source(binding.parent.source.value) &&
    importedName(binding.node) === "H3Event",
  );
}

const requestSensitivePattern =
  /^(?:rateLimit|checkRateLimit|applyRateLimit|rateLimiter|reserveFixed|reserveSliding|ipLimit|throttle|ban|blockIp|allowIp|denyIp|ipAllow|ipDeny|ipBlock|ipBan|blacklist|whitelist)$/i;

export function isRequestSensitiveUse(ctx: RuleContext, node: Node) {
  return requestSensitiveReads(ctx).has(node.start);
}

function requestSensitiveCall(callee: Node): boolean {
  const name = callee.type === "Identifier" ? callee.name : memberName(callee);
  if (name && requestSensitivePattern.test(name)) return true;
  // An identifier has no receiver, so it never matches the receiver pattern below.
  if (!name || !/^(?:limit|consume|check)$/.test(name) || callee.type !== "MemberExpression")
    return false;
  const receiver = unwrap(callee.object);
  const receiverName = receiver.type === "Identifier" ? receiver.name : memberName(receiver);
  return /^(?:rateLimit(?:er)?|ipLimit(?:er)?)$/i.test(receiverName ?? "");
}

function requestSensitiveReads(ctx: RuleContext): ReadonlySet<number> {
  return perFile(ctx, "h3:request-sensitive-reads", () => {
    const reads = new Set<number>();
    const scope = fileScriptScope(ctx);
    if (!scope) return reads;
    const returns = new Map<number, Node[]>();
    const argumentsToTrace: Node[] = [];
    const program: Program = scope.ast;
    const visit = (node: Node, returned?: Node[]): void => {
      if (node.type === "FunctionDeclaration") {
        returned = [];
        returns.set(node.start, returned);
      } else if (
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression" ||
        node.type === "StaticBlock"
      ) {
        returned = undefined;
      } else if (node.type === "ReturnStatement" && node.argument) {
        returned?.push(node.argument);
      } else if (node.type === "CallExpression" && requestSensitiveCall(unwrap(node.callee))) {
        argumentsToTrace.push(...node.arguments);
      }
      for (const child of scopeChildren(scope, node)) visit(child, returned);
    };
    visit(program);

    const unmodifiedDefinition = (identifier: Node) => {
      const variable = scope.references.get(identifier)?.resolved;
      if (
        variable?.defs.length !== 1 ||
        variable.references.some((ref) => ref.isWrite() && !ref.init)
      )
        return;
      return variable.defs[0];
    };
    const seen = new Set<Node>();
    while (argumentsToTrace.length) {
      const value = unwrap(argumentsToTrace.pop());
      if (!value || seen.has(value)) continue;
      seen.add(value);
      if (value.type === "Identifier") {
        const def = unmodifiedDefinition(value);
        if (def?.type === "Variable" && def.node.id.type === "Identifier" && def.node.init)
          argumentsToTrace.push(scopeNode<Node>(def.node.init));
      } else if (value.type === "LogicalExpression") {
        if (value.operator !== "&&") argumentsToTrace.push(value.left);
        argumentsToTrace.push(value.right);
      } else if (value.type === "ConditionalExpression") {
        argumentsToTrace.push(value.consequent, value.alternate);
      } else if (value.type === "TemplateLiteral") {
        argumentsToTrace.push(...value.expressions);
      } else if (value.type === "AwaitExpression") {
        argumentsToTrace.push(value.argument);
      } else if (value.type === "CallExpression") {
        if (isIpHeaderRead(ctx, value)) {
          reads.add(value.start);
        } else if (value.callee.type === "Identifier") {
          const def = unmodifiedDefinition(value.callee);
          if (
            def?.type === "FunctionName" &&
            def.node.type === "FunctionDeclaration" &&
            !def.node.async &&
            !def.node.generator
          )
            argumentsToTrace.push(...(returns.get(def.node.range[0]) ?? []));
        }
      }
    }
    return reads;
  });
}

export function singleMethodCheck(
  node: Node,
  source: string,
  anchor: Node = node,
): MethodCheck | null {
  if (node.type !== "BinaryExpression") return null;
  const operator = node.operator;
  if (operator !== "===" && operator !== "==" && operator !== "!==" && operator !== "!=")
    return null;
  const leftMethod = methodExpressionName(node.left, source, anchor);
  const rightMethod = methodExpressionName(node.right, source, anchor);
  const method = staticString(node.left, source) ?? staticString(node.right, source);
  if (!method || (!leftMethod && !rightMethod)) return null;
  const normalized = method.toUpperCase();
  if (!isHttpMethod(normalized)) return null;
  return { method: normalized, operator, isNegative: operator === "!==" || operator === "!=" };
}

export function methodChecks(node: Node, source: string, anchor: Node = node) {
  const checks = new Map<string, MethodCheck>();
  // `walkScriptLocal` is untyped; it only visits objects with a string `type`.
  walkScriptLocal(node, (child: Node) => {
    const check = singleMethodCheck(child, source, anchor);
    if (check) checks.set(`${check.method}:${check.operator}`, check);
  });
  return [...checks.values()];
}

function rawInputVariable(
  ctx: RuleContext,
  node: NodeOf<"VariableDeclarator">,
  rawUtilities: string[],
) {
  if (node.id.type !== "Identifier") return null;
  const read = replaceableRawRead(ctx, unwrapAwait(node.init), rawUtilities);
  return read ? { variable: node.id.name, read } : null;
}

/** `node` itself when it is a call of one of the raw utilities that a validated one can replace. */
function replaceableRawRead(
  ctx: RuleContext,
  node: Node | null | undefined,
  rawUtilities: string[],
): NodeOf<"CallExpression"> | null {
  if (node?.type !== "CallExpression" || !isH3Call(ctx, node, rawUtilities)) return null;
  if (!rawUtilities.includes("readBody")) return node;
  if (node.arguments.at(0)?.type === "SpreadElement") return null;
  const options = node.arguments.at(1);
  if (!options) return node;
  const value = unwrap(options);
  const strict =
    value.type === "ObjectExpression" && value.properties.length === 1
      ? value.properties[0]
      : undefined;
  return strict?.type === "Property" &&
    propertyKey(strict) === "strict" &&
    strict.kind === "init" &&
    strict.value.type === "Literal" &&
    strict.value.value === true
    ? node
    : null;
}

function variableReferences(ctx: RuleContext): Map<number, Set<number>> {
  const result = new Map<number, Set<number>>();
  const scope = fileTextScope(ctx);
  if (!scope) return result;
  try {
    const { scopeManager } = scope;
    for (const scope of scopeManager.scopes) {
      for (const variable of scope.variables) {
        const references = new Set(
          variable.references
            .filter(
              (reference) =>
                reference.isRead() && reference.from.variableScope === variable.scope.variableScope,
            )
            .map((reference) => reference.identifier.range[0]),
        );
        for (const definition of variable.defs) {
          if (definition.type === "Variable" && definition.node.id.type === "Identifier")
            result.set(definition.node.id.range[0], references);
        }
      }
    }
  } catch {
    // Scope analysis runs on first use and can throw; keep the references collected so far.
    return result;
  }
  return result;
}

// Type syntax, parentheses and `await`: the wrappers around a raw read that is still the argument.
const INLINE_WRAPPERS: ReadonlySet<string> = new Set([...TYPE_AND_PARENS, ...AWAIT]);

// `Schema.parse(await readBody(event))`: the raw read is the validator's argument.
function validatedInline(ctx: RuleContext, read: NodeOf<"CallExpression">) {
  let input: Node = read;
  for (
    let parent = parentOf(input);
    parent && INLINE_WRAPPERS.has(parent.type);
    parent = parentOf(input)
  )
    input = parent;
  const call = parentOf(input);
  return call?.type === "CallExpression" && isValidatedInput(ctx, call, (arg) => arg === input);
}

function hasValidationOfVariable(
  ctx: RuleContext,
  scope: FunctionNode | Program,
  references: Set<number>,
  after: number,
) {
  let found = false;
  const isInput = (arg: Node) => arg.type === "Identifier" && references.has(arg.start);
  // `walkScriptLocal` is untyped; it only visits objects with a string `type`.
  walkScriptLocal(scope.body, (node: Node) => {
    if (found || node.type !== "CallExpression" || node.start <= after) return;
    if (isValidatedInput(ctx, node, isInput)) found = true;
  });
  return found;
}

const parseMethod = /^(?:safe)?parse(?:Async)?$/i;
const zodSource = /^zod(?:\/(?:mini|v3|v4(?:\/mini)?))?$/;
const zodFactory =
  /^(?:any|array|bigint|boolean|coerce|custom|date|discriminatedUnion|enum|instanceof|intersection|lazy|literal|looseObject|map|nativeEnum|never|null|nullable|nullish|number|object|optional|promise|record|set|strictObject|string|templateLiteral|tuple|undefined|union|unknown|void)$/;
const zodSchemaMethod =
  /^(?:and|array|brand|catch|default|describe|extend|max|min|nonempty|nullable|nullish|omit|optional|or|partial|passthrough|pick|pipe|readonly|refine|required|strict|strip|superRefine|transform)$/;

const isImportBinding = (
  definition: ScopeVariable["defs"][number],
): definition is ImportBindingDefinition => definition.type === "ImportBinding";

function importBinding(ctx: RuleContext, identifier: Node | null | undefined) {
  return resolveVariable(ctx, identifier)?.defs.find(isImportBinding);
}

// Local: unlike the shared importedName, a default or namespace import has no imported name here.
function importedName(node: ImportBindingDefinition["node"]) {
  return node.type === "ImportSpecifier" ? specifierName(scopeNode(node)) : null;
}

function isZodSchema(ctx: RuleContext, receiver: Node) {
  let value = constantValue(ctx, receiver);
  while (value?.type === "CallExpression") {
    const callee = unwrap(value.callee);
    const object = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
    const definition = importBinding(ctx, object ?? callee);
    const source =
      definition?.parent.type === "ImportDeclaration" ? definition.parent.source.value : null;
    if (definition && typeof source === "string" && zodSource.test(source)) {
      const name = importedName(definition.node);
      const factory = object ? memberName(callee) : name;
      return Boolean(factory && (!object || !name || name === "z") && zodFactory.test(factory));
    }
    const method = memberName(callee);
    if (!method || !zodSchemaMethod.test(method)) return false;
    value = object;
  }
  return false;
}

function isValidatedInput(
  ctx: RuleContext,
  node: NodeOf<"CallExpression">,
  isInput: (arg: Node) => boolean,
): boolean {
  const first = node.arguments.at(0);
  const second = node.arguments.at(1);
  const callee = unwrap(node.callee);
  const receiver = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  const identifier = receiver ?? callee;
  const name = receiver ? memberName(callee) : callee.type === "Identifier" ? callee.name : null;
  if (!name || !first || first.type === "SpreadElement") return false;
  const inputFirst = isInput(first);
  const inputSecond = second !== undefined && isInput(second);
  if (!inputFirst && !inputSecond) return false;

  const binding = resolveVariable(ctx, identifier);
  const definition = binding?.defs.find(isImportBinding);
  const source =
    definition?.parent.type === "ImportDeclaration" ? definition.parent.source.value : null;
  if (typeof source === "string" && isBuiltin(source)) return false;

  if (
    definition &&
    typeof source === "string" &&
    (source === "valibot" || zodSource.test(source))
  ) {
    const imported = importedName(definition.node);
    if (receiver && imported && !(zodSource.test(source) && imported === "z")) return false;
    const validator = receiver ? name : imported;
    return Boolean(
      inputSecond &&
      validator &&
      (parseMethod.test(validator) || (source === "valibot" && validator === "assert")),
    );
  }
  if (receiver?.type === "Identifier" && !binding && /^(?:v|valibot|zod)$/.test(receiver.name)) {
    return inputSecond && parseMethod.test(name);
  }
  if (!inputFirst) return false;
  if (/^(?:validate|validator|assert|check)\w*$/i.test(name)) return true;
  if (receiver) {
    const receiverName = receiver.type === "Identifier" ? receiver.name : memberName(receiver);
    return Boolean(
      parseMethod.test(name) &&
      ((receiverName &&
        /^(?:(?:schema|validator|body|query|params|input|payload)\w*|v|s|\w+(?:Schema|Validator))$/.test(
          receiverName,
        )) ||
        isZodSchema(ctx, receiver)),
    );
  }
  // `parseLimit(query)` is as often a coercer that never rejects as a validator, so only a local
  // helper that can throw or return false counts as validation.
  return /^(?:safe)?parse\w*$/i.test(name) && localHelperCanReject(ctx, callee);
}

function localHelperCanReject(ctx: RuleContext, callee: Node) {
  if (callee.type !== "Identifier") return false;
  const helper = constantValue(ctx, callee);
  if (!isFunctionNode(helper)) return false;
  let rejects = false;
  // `walkScriptLocal` is untyped; it only visits objects with a string `type`.
  walkScriptLocal(helper.body, (node: Node) => {
    if (node.type === "ThrowStatement") rejects = true;
    if (
      node.type === "ReturnStatement" &&
      node.argument?.type === "Literal" &&
      node.argument.value === false
    )
      rejects = true;
  });
  return rejects;
}

function methodExpressionName(
  node: Node,
  source: string,
  anchor: Node,
  seen: Set<string> = new Set(),
) {
  if (node.type === "CallExpression" && calleeName(node) === "getMethod") return "getMethod";
  const text = sourceForNode(node, source);
  if (/\bevent\.(?:method|req\.method|node\.req\.method)\b/.test(text)) return text;
  if (isMemberMethodRead(node, source, anchor, seen)) return text;
  if (
    node.type === "Identifier" &&
    !seen.has(node.name) &&
    isMethodAlias(anchor, node.name, source, seen)
  )
    return node.name;
  return null;
}

// Local: unlike core staticString, falls back to the quoted source text and to a template's raw text.
function staticString(node: Node, source: string) {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    const value = node.quasis.at(0)?.value;
    return value?.cooked ?? value?.raw ?? null;
  }
  const text = sourceForNode(node, source);
  return text.match(/^["'`]([^"'`]+)["'`]$/)?.[1] ?? null;
}

// Local: strips one `await`, where core unwrapExpression strips every wrapper of the set.
function unwrapAwait(node: Node | null | undefined) {
  return node?.type === "AwaitExpression" ? node.argument : node;
}

// Local: reads `a[b]` and `a.#b` as `b`, and not `a["b"]`, where core calleeName does the opposite.
function calleeName(node: NodeOf<"CallExpression">) {
  const { callee } = node;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type !== "MemberExpression") return null;
  const { property } = callee;
  return property.type === "Identifier" || property.type === "PrivateIdentifier"
    ? property.name
    : null;
}

function isMemberMethodRead(node: Node, source: string, anchor: Node, seen: Set<string>) {
  if (node.type !== "MemberExpression" || node.computed) return false;
  if (node.property.name !== "method") return false;
  const object = node.object;
  const objectText = sourceForNode(object, source);
  if (/^event\.(?:req|node\.req)$/.test(objectText)) return true;
  if (object.type === "Identifier") return isRequestAlias(anchor, object.name, source, seen);
  return false;
}

function isRequestAlias(anchor: Node, name: string, source: string, seen: Set<string>) {
  const declaration = findVariableDeclarationBefore(anchor, name);
  if (!declaration) return false;
  const init = declaration.init;
  if (!init) return false;
  const text = sourceForNode(init, source);
  if (/^event\.(?:req|node\.req)$/.test(text)) return true;
  if (init.type === "Identifier" && !seen.has(init.name)) {
    seen.add(init.name);
    return isRequestAlias(anchor, init.name, source, seen);
  }
  return false;
}

function isMethodAlias(anchor: Node, name: string, source: string, seen: Set<string>) {
  const init = findVariableDeclarationBefore(anchor, name)?.init;
  if (!init) return false;
  seen.add(name);
  return Boolean(methodExpressionName(init, source, anchor, seen));
}

function findVariableDeclarationBefore(anchor: Node, name: string) {
  let child: Node = anchor;
  let scope = parentOf(child);
  while (scope) {
    if (scope.type === "BlockStatement" || scope.type === "Program") {
      const declaration = findDeclarationInScopeBefore(scope, child, name);
      if (declaration) return declaration;
    }
    child = scope;
    scope = parentOf(scope);
  }
  return null;
}

function findDeclarationInScopeBefore(
  scope: NodeOf<"BlockStatement" | "Program">,
  child: Node,
  name: string,
) {
  let match: NodeOf<"VariableDeclarator"> | null = null;
  for (const statement of scope.body) {
    if (statement === child || statement.start >= child.start) break;
    const declaration = variableDeclarationFromStatement(statement, name);
    if (declaration) match = declaration;
  }
  return match;
}

function variableDeclarationFromStatement(statement: Node, name: string) {
  if (statement.type !== "VariableDeclaration") return null;
  return (
    statement.declarations.find(
      (declaration) => declaration.id.type === "Identifier" && declaration.id.name === name,
    ) ?? null
  );
}

export function isHttpMethod(method: string) {
  return /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/.test(method);
}
