import { isBuiltin } from "node:module";
import { fileTextScope, fileScriptScope, perFile } from "../../../core/internal/script-scope.js";
import { propertyKey } from "./_errors-helpers.js";
import { constantValue, memberName } from "./_migration-helpers.js";
import {
  type AnyNode,
  createRule,
  handlerEventParam,
  handlerFor,
  h3ExportName,
  isH3Call,
  isH3HandlerFile,
  isH3Source,
  nearestFunctionOrProgram,
  report,
  resolveVariable,
  sourceForNode,
  unwrap,
  walkScriptLocal,
} from "./shared.js";

import type { Confidence, RuleContext, DoctorSeverity } from "../../../core/index.js";
import { parentOf } from "../../../core/ast.js";

export interface RawInputMatch {
  node: AnyNode;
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
      const canAwait = (node: AnyNode) => !opts.requiresAsyncContext || canAwaitInBody(ctx, node);
      return {
        CallExpression(node: AnyNode) {
          if (
            !isReplaceableRawRead(ctx, node, opts.rawUtilities) ||
            !canAwait(node) ||
            !validatedInline(ctx, node)
          )
            return;
          report(ctx, node, opts.id, severity, "request", opts.message, suggestion);
        },
        VariableDeclarator(node: AnyNode) {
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

function canAwaitInBody(ctx: RuleContext, node: AnyNode) {
  const fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program" || fn.generator) return false;
  let child = node;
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

export function rawInputValidatedNearby(
  ctx: RuleContext,
  node: AnyNode,
  rawUtilities: string[],
  validatedUtility: string,
  bindings: Map<number, Set<number>>,
): RawInputMatch | null {
  const variable = rawInputVariable(ctx, node, rawUtilities);
  if (!variable) return null;
  const scope = nearestFunctionOrProgram(node);
  const references = bindings.get(node.id.start);
  if (!scope || !references || !hasValidationOfVariable(ctx, scope, references, node.start ?? 0))
    return null;
  return {
    node,
    variable,
    rawUtility: h3ExportName(ctx, unwrapAwait(node.init).callee) ?? "",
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
export function isIpHeaderRead(ctx: RuleContext, node: AnyNode) {
  if (node.type !== "CallExpression") return false;
  const argument = isH3Call(ctx, node, ["getHeader", "getRequestHeader"])
    ? node.arguments?.[1]
    : isRequestHeadersGet(ctx, node.callee)
      ? node.arguments?.[0]
      : undefined;
  const header = argument && staticString(argument, ctx.file.text)?.toLowerCase();
  return Boolean(header && ipHeaders.has(header));
}

function isRequestHeadersGet(ctx: RuleContext, callee: AnyNode) {
  if (memberName(callee) !== "get" || memberName(callee.object) !== "headers") return false;
  const receiver = unwrap(callee.object.object);
  const event = memberName(receiver) === "req" ? unwrap(receiver.object) : receiver;
  if (event?.type !== "Identifier") return false;

  const variable = resolveVariable(ctx, event);
  const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
  if (definition?.type !== "Parameter" || definition.name.type !== "Identifier") return false;
  if (
    handlerFor(ctx, definition.node)?.awaitsResult &&
    handlerEventParam(ctx, definition.node) === variable
  )
    return true;
  const annotation = definition.name.typeAnnotation?.typeAnnotation;
  const typeName = annotation?.type === "TSTypeReference" ? annotation.typeName : null;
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

export function isRequestSensitiveUse(ctx: RuleContext, node: AnyNode) {
  return requestSensitiveReads(ctx).has(node.start);
}

function requestSensitiveCall(callee: AnyNode): boolean {
  const name = callee?.type === "Identifier" ? callee.name : memberName(callee);
  if (name && requestSensitivePattern.test(name)) return true;
  if (!name || !/^(?:limit|consume|check)$/.test(name)) return false;
  const receiver = unwrap(callee.object);
  const receiverName = receiver?.type === "Identifier" ? receiver.name : memberName(receiver);
  return /^(?:rateLimit(?:er)?|ipLimit(?:er)?)$/i.test(receiverName ?? "");
}

function requestSensitiveReads(ctx: RuleContext): ReadonlySet<number> {
  return perFile(ctx, "h3:request-sensitive-reads", () => {
    const reads = new Set<number>();
    const scope = fileScriptScope(ctx);
    if (!scope) return reads;
    const returns = new Map<number, AnyNode[]>();
    const argumentsToTrace: AnyNode[] = [];
    const visit = (node: AnyNode, returned?: AnyNode[]) => {
      if (!node?.type) return;
      if (node.type === "FunctionDeclaration") {
        returned = [];
        returns.set(node.range[0], returned);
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
      for (const key of scope.visitorKeys[node.type] ?? []) {
        const child = node[key];
        if (Array.isArray(child)) for (const item of child) visit(item, returned);
        else visit(child, returned);
      }
    };
    visit(scope.ast);

    const unmodifiedDefinition = (identifier: AnyNode) => {
      const variable = scope.references.get(identifier)?.resolved;
      if (
        variable?.defs.length !== 1 ||
        variable.references.some((ref) => ref.isWrite() && !ref.init)
      )
        return;
      return variable.defs[0];
    };
    const seen = new Set<AnyNode>();
    while (argumentsToTrace.length) {
      const value = unwrap(argumentsToTrace.pop());
      if (!value || seen.has(value)) continue;
      seen.add(value);
      if (value.type === "Identifier") {
        const def = unmodifiedDefinition(value);
        if (def?.type === "Variable" && def.node.id.type === "Identifier")
          argumentsToTrace.push(def.node.init);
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
          reads.add(value.range[0]);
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
  node: AnyNode,
  source: string,
  anchor: AnyNode = node,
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

export function isSingleMethodCheck(node: AnyNode, source: string, anchor: AnyNode = node) {
  return singleMethodCheck(node, source, anchor)?.method ?? null;
}

export function methodChecks(node: AnyNode, source: string, anchor: AnyNode = node) {
  const checks = new Map<string, MethodCheck>();
  walkScriptLocal(node, (child) => {
    const check = singleMethodCheck(child, source, anchor);
    if (check) checks.set(`${check.method}:${check.operator}`, check);
  });
  return [...checks.values()];
}

export function methodCheckMethods(node: AnyNode, source: string, anchor: AnyNode = node) {
  return [...new Set(methodChecks(node, source, anchor).map((check) => check.method))];
}

function rawInputVariable(ctx: RuleContext, node: AnyNode, rawUtilities: string[]) {
  if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier") return null;
  return isReplaceableRawRead(ctx, unwrapAwait(node.init), rawUtilities) ? node.id.name : null;
}

function isReplaceableRawRead(ctx: RuleContext, node: AnyNode, rawUtilities: string[]) {
  if (!isH3Call(ctx, node, rawUtilities)) return false;
  if (!rawUtilities.includes("readBody")) return true;
  if (node.arguments?.[0]?.type === "SpreadElement") return false;
  const options = node.arguments?.[1];
  if (!options) return true;
  const value = unwrap(options);
  const strict =
    value?.type === "ObjectExpression" && value.properties.length === 1
      ? value.properties[0]
      : null;
  return (
    propertyKey(strict) === "strict" &&
    strict.kind === "init" &&
    strict.value?.type === "Literal" &&
    strict.value.value === true
  );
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
    return result;
  }
  return result;
}

const INLINE_WRAPPERS = new Set([
  "AwaitExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSTypeAssertion",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

// `Schema.parse(await readBody(event))`: the raw read is the validator's argument.
function validatedInline(ctx: RuleContext, read: AnyNode) {
  let input = read;
  while (parentOf(input) && INLINE_WRAPPERS.has(parentOf(input).type)) input = parentOf(input);
  const call = parentOf(input);
  return call?.type === "CallExpression" && isValidatedInput(ctx, call, (arg) => arg === input);
}

function hasValidationOfVariable(
  ctx: RuleContext,
  scope: AnyNode,
  references: Set<number>,
  after: number,
) {
  let found = false;
  const isInput = (arg: AnyNode) => arg.type === "Identifier" && references.has(arg.start);
  walkScriptLocal(scope.body ?? scope, (node) => {
    if (found || node.type !== "CallExpression") return;
    if (typeof node.start === "number" && node.start <= after) return;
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

function importBinding(ctx: RuleContext, identifier: AnyNode) {
  if (identifier?.type !== "Identifier") return;
  return resolveVariable(ctx, identifier)?.defs.find(
    (definition) => definition.type === "ImportBinding",
  );
}

function importedName(node: NonNullable<ReturnType<typeof importBinding>>["node"]) {
  if (node.type !== "ImportSpecifier") return null;
  return node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
}

function isZodSchema(ctx: RuleContext, receiver: AnyNode) {
  let value = constantValue(ctx, receiver);
  while (value?.type === "CallExpression") {
    const callee = unwrap(value.callee);
    const object = callee?.type === "MemberExpression" ? unwrap(callee.object) : null;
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

function isValidatedInput(ctx: RuleContext, node: AnyNode, isInput: (arg: AnyNode) => boolean) {
  const first = node.arguments?.[0];
  const second = node.arguments?.[1];
  const callee = unwrap(node.callee);
  const receiver = callee?.type === "MemberExpression" ? unwrap(callee.object) : null;
  const identifier = receiver ?? callee;
  const name = receiver ? memberName(callee) : callee?.type === "Identifier" ? callee.name : null;
  if (!name || !first || first.type === "SpreadElement") return false;
  const inputFirst = isInput(first);
  const inputSecond = second && isInput(second);
  if (!inputFirst && !inputSecond) return false;

  const binding = identifier?.type === "Identifier" ? resolveVariable(ctx, identifier) : null;
  const definition = binding?.defs.find((definition) => definition.type === "ImportBinding");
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
  if (receiver && !binding && /^(?:v|valibot|zod)$/.test(receiver.name ?? "")) {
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

function localHelperCanReject(ctx: RuleContext, callee: AnyNode) {
  if (callee?.type !== "Identifier") return false;
  const helper = constantValue(ctx, callee);
  if (
    helper?.type !== "FunctionDeclaration" &&
    helper?.type !== "FunctionExpression" &&
    helper?.type !== "ArrowFunctionExpression"
  )
    return false;
  let rejects = false;
  walkScriptLocal(helper.body, (node) => {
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
  node: AnyNode,
  source: string,
  anchor?: AnyNode,
  seen: Set<string> = new Set(),
) {
  if (node.type === "CallExpression" && calleeName(node) === "getMethod") return "getMethod";
  const text = sourceForNode(node, source);
  if (/\bevent\.(?:method|req\.method|node\.req\.method)\b/.test(text)) return text;
  if (anchor && isMemberMethodRead(node, source, anchor, seen)) return text;
  if (
    node.type === "Identifier" &&
    anchor &&
    !seen.has(node.name) &&
    isMethodAlias(anchor, node.name, source, seen)
  )
    return node.name;
  return null;
}

function staticString(node: AnyNode, source: string) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0)
    return node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw ?? null;
  const text = sourceForNode(node, source);
  return text.match(/^["'`]([^"'`]+)["'`]$/)?.[1] ?? null;
}

function unwrapAwait(node: AnyNode) {
  return node?.type === "AwaitExpression" ? node.argument : node;
}

function calleeName(node: AnyNode) {
  return node?.callee?.type === "Identifier"
    ? node.callee.name
    : (node?.callee?.property?.name ?? null);
}

function isMemberMethodRead(node: AnyNode, source: string, anchor: AnyNode, seen: Set<string>) {
  if (!node || (node.type !== "MemberExpression" && node.type !== "StaticMemberExpression"))
    return false;
  if (node.computed) return false;
  if (node.property?.name !== "method") return false;
  const object = node.object;
  const objectText = sourceForNode(object, source);
  if (/^event\.(?:req|node\.req)$/.test(objectText)) return true;
  if (object?.type === "Identifier" && anchor)
    return isRequestAlias(anchor, object.name, source, seen);
  return false;
}

function isRequestAlias(anchor: AnyNode, name: string, source: string, seen: Set<string>) {
  const declaration = findVariableDeclarationBefore(anchor, name);
  if (!declaration) return false;
  const init = declaration.init;
  if (!init) return false;
  const text = sourceForNode(init, source);
  if (/^event\.(?:req|node\.req)$/.test(text)) return true;
  if (init?.type === "Identifier" && !seen.has(init.name)) {
    seen.add(init.name);
    return isRequestAlias(anchor, init.name, source, seen);
  }
  return false;
}

function isMethodAlias(anchor: AnyNode, name: string, source: string, seen: Set<string>) {
  const declaration = findVariableDeclarationBefore(anchor, name);
  if (!declaration?.init) return false;
  seen.add(name);
  return Boolean(methodExpressionName(declaration.init, source, anchor, seen));
}

function findVariableDeclarationBefore(anchor: AnyNode, name: string) {
  let child = anchor;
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

function findDeclarationInScopeBefore(scope: AnyNode, child: AnyNode, name: string) {
  let match: any = null;
  for (const statement of scope.body ?? []) {
    if (statement === child) break;
    const statementStart = statement.start ?? statement.range?.[0] ?? 0;
    const childStart = child.start ?? child.range?.[0] ?? 0;
    if (statementStart >= childStart) break;
    const declaration = variableDeclarationFromStatement(statement, name);
    if (declaration) match = declaration;
  }
  return match;
}

function variableDeclarationFromStatement(statement: AnyNode, name: string) {
  if (statement.type !== "VariableDeclaration") return null;
  return (
    statement.declarations?.find(
      (declaration: AnyNode) =>
        declaration.id?.type === "Identifier" && declaration.id.name === name,
    ) ?? null
  );
}

export function isHttpMethod(method: string) {
  return /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/.test(method);
}
