import type { RuleContext } from "../../../core/index.js";
import { fileTextScope } from "../../../core/internal/script-scope.js";
import { constInitializer, isFunction, memberName, resolvesToImport } from "./nitro-handlers.js";
import {
  isServerEnvFile,
  onlyDevOrOutsideWorkerd,
  standaloneConsumers,
} from "./process-env-context.js";
import {
  type AnyNode,
  createRule,
  nearestFunctionOrProgram,
  report,
  walkScriptLocal,
} from "./shared.js";
import { parentOf, unwrapExpression, TYPE_PARENS_CHAIN } from "../../../core/ast.js";

const RUNTIME_CONFIG_MODULES = new Set([
  "#imports",
  "#internal/nitro",
  "nitropack/runtime",
  "nitropack/runtime/config",
  "nitro/runtime-config",
]);
const PLATFORM_ENV_KEYS = new Set(["NODE_ENV", "VERCEL_ENV"]);
const RULE_ID = "nitro/runtime/no-process-env-in-server";

export const noProcessEnvInServer = createRule({
  meta: {
    id: RULE_ID,
    title: "Read Nitro application settings from runtime config",
    description:
      "Flags direct reads of application settings from process.env in Nitro server files.",
    why: "Runtime config gives application settings declared defaults and a runtime override convention. Direct process.env reads rely on the deployment providing that exact key through a Node-compatible process.",
    recommendedReplacement:
      "Declare the setting in runtimeConfig and read it with useRuntimeConfig(); override it with NUXT_<KEY> or NITRO_<KEY> at runtime.",
    category: "runtime-config",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/guide/configuration#runtime-configuration",
    cacheScope: "none",
    requires: { script: true, nitro: true, crossFile: true },
    prefilter: { names: ["process"] },
  },
  async create(ctx) {
    if (!isServerEnvFile(ctx)) return;
    const standalone = await standaloneConsumers(ctx);

    let processImports: Set<number> | undefined;
    const isProcessEnv = (node: AnyNode) =>
      memberName(node) === "env" &&
      node.object?.type === "Identifier" &&
      node.object.name === "process" &&
      (!ctx.helpers.hasLocalBinding(node.object) ||
        (processImports ??= importedProcessReferences(ctx)).has(node.object.start));

    let configReads: ReturnType<typeof runtimeConfigReads> | undefined;
    return {
      MemberExpression(node: AnyNode) {
        if (!isProcessEnv(node) || ctx.helpers.isTypeOnlyContext(node)) return;
        const parent = parentOf(node);
        const access =
          parent?.type === "MemberExpression" && parent.object === node ? parent : node;
        if (isWriteOnly(access)) return;
        const key = access === node ? undefined : memberName(access);
        if (key && PLATFORM_ENV_KEYS.has(key)) return;
        if (onlyDevOrOutsideWorkerd(access) || seedsSameEnvKey(access, key, isProcessEnv)) return;

        if (standalone) {
          const owner = nearestFunctionOrProgram(access);
          if (
            owner?.type === "Program" ||
            (owner?.type === "FunctionDeclaration" &&
              parentOf(owner)?.type === "ExportNamedDeclaration" &&
              standalone.has(owner.id?.name))
          )
            return;
        }
        if (key && ctx.file.text.includes("useRuntimeConfig")) {
          configReads ??= runtimeConfigReads(ctx);
          if (
            isRuntimeConfigFallback(access, key, configReads) ||
            isRuntimeConfigAlias(access, key, configReads)
          )
            return;
        }
        report(
          ctx,
          node,
          RULE_ID,
          "warn",
          "runtime-config",
          key
            ? `process.env.${key} is read directly in Nitro server code.`
            : "process.env is read directly in Nitro server code.",
          "Declare the setting in runtimeConfig and read it with useRuntimeConfig().",
        );
      },
    };
  },
});

function runtimeConfigReads(ctx: RuleContext) {
  const scope = fileTextScope(ctx);
  const identifiers = new Map(
    Array.from(
      scope?.references.values() ?? [],
      ({ identifier }) => [identifier.range[0], identifier] as const,
    ),
  );
  const isCall = (input: AnyNode) => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
    if (!scope || node?.type !== "CallExpression") return false;
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN);
    if (callee?.type !== "Identifier") return false;
    return resolvesToImport(
      scope,
      identifiers.get(callee.start ?? callee.range?.[0]),
      "useRuntimeConfig",
      RUNTIME_CONFIG_MODULES,
    );
  };
  const isProperty = (input: AnyNode, key: string) => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN);
    const property = memberName(node);
    if (
      !scope ||
      !property ||
      property
        .replace(/([a-z\d])([A-Z])/g, "$1_$2")
        .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
        .toUpperCase() !== key
    )
      return false;
    const object = unwrapExpression(node.object, TYPE_PARENS_CHAIN);
    return isCall(object) || isCall(constInitializer(scope, identifiers.get(object.start)));
  };
  return isProperty;
}

function isRuntimeConfigFallback(
  access: AnyNode,
  key: string,
  isConfigProperty: (node: AnyNode, key: string) => boolean,
) {
  let returnsFallback = false;
  const owner = nearestFunctionOrProgram(access);
  for (let parent = parentOf(access); parent && parent !== owner; parent = parentOf(parent)) {
    if (parent.type === "ReturnStatement") returnsFallback = true;
    if (parent.type !== "CatchClause" || !returnsFallback) continue;
    const tryBlock = parentOf(parent)?.block;
    let readsSameSetting = false;
    walkScriptLocal(tryBlock, (node) => {
      if (
        !readsSameSetting &&
        node.type === "MemberExpression" &&
        nearestFunctionOrProgram(node) === owner &&
        !isWriteOnly(node)
      )
        readsSameSetting = isConfigProperty(node, key);
    });
    if (readsSameSetting) return true;
  }
  return false;
}

function isRuntimeConfigAlias(
  access: AnyNode,
  key: string,
  isConfigProperty: (node: AnyNode, key: string) => boolean,
) {
  if (!/^[A-Z][A-Z_0-9]+$/.test(key)) return false;
  for (
    let child = access, parent = parentOf(access);
    parent;
    child = parent, parent = parentOf(parent)
  ) {
    if (isFunction(parent) || parent.type.endsWith("Statement")) return false;
    if (
      parent.type !== "LogicalExpression" ||
      parent.right !== child ||
      !["||", "??"].includes(parent.operator)
    )
      continue;
    const left = unwrapExpression(parent.left, TYPE_PARENS_CHAIN);
    if (isConfigProperty(left, key)) return true;
    if (
      left.type === "BinaryExpression" &&
      ["===", "!==", "==", "!="].includes(left.operator) &&
      (isConfigProperty(left.left, key) || isConfigProperty(left.right, key))
    )
      return true;
  }
  return false;
}

function seedsSameEnvKey(
  access: AnyNode,
  key: string | undefined,
  isProcessEnv: (node: AnyNode) => boolean,
) {
  if (!key) return false;
  const negation = parentOf(access);
  if (negation?.type !== "UnaryExpression" || negation.operator !== "!") return false;
  const guard = parentOf(negation);
  if (guard?.type !== "IfStatement" || guard.test !== negation) return false;
  const branch = guard.consequent;
  const statement = branch.type === "BlockStatement" ? branch.body[0] : branch;
  if (statement?.type !== "ExpressionStatement") return false;
  const write = statement.expression;
  return (
    write.type === "AssignmentExpression" &&
    write.operator === "=" &&
    memberName(write.left) === key &&
    isProcessEnv(write.left.object)
  );
}

function importedProcessReferences(ctx: RuleContext): Set<number> {
  const result = new Set<number>();
  const scope = fileTextScope(ctx);
  if (!scope) return result;
  try {
    // Resolve each reference so a nested binding still shadows a built-in process import.
    for (const reference of scope.references.values()) {
      if (reference.identifier.name !== "process") continue;
      if (
        reference.resolved?.defs.some(
          (definition) =>
            definition.type === "ImportBinding" &&
            definition.parent.type === "ImportDeclaration" &&
            definition.parent.importKind !== "type" &&
            ["node:process", "process"].includes(String(definition.parent.source.value)) &&
            (definition.node.type === "ImportDefaultSpecifier" ||
              definition.node.type === "ImportNamespaceSpecifier"),
        )
      )
        result.add(reference.identifier.range[0]);
    }
  } catch {
    return new Set();
  }
  return result;
}

function isWriteOnly(node: AnyNode): boolean {
  const parent = node.parent ?? parentOf(node);
  return (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete" && parent.argument === node)
  );
}
