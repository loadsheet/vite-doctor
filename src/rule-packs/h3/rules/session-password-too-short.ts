import {
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";
import type { RuleContext } from "../../../core/index.js";
import { staticValue } from "./_errors-helpers.js";
import {
  createRule,
  h3ExportName,
  isH3HandlerFile,
  optionKey,
  report,
  resolveVariable,
  scopeNode,
  soleDefinition,
} from "./shared.js";

const ruleId = "h3/security/session-password-too-short";
// iron-webcrypto's default `minPasswordlength` for both encryption and integrity keys.
const minPasswordLength = 32;
// Each takes the session config as its second argument; clearSession() never reads the password.
const sessionUtils = new Set(["useSession", "updateSession", "sealSession"]);

export const sessionPasswordTooShort = createRule({
  meta: {
    id: "h3/security/session-password-too-short",
    title: "Use a session password of at least 32 characters",
    description:
      "Flags a literal password shorter than 32 characters in session calls that can seal a session.",
    why: 'When H3 seals a session, iron-webcrypto rejects short passwords with "Password string too short". Reading an existing session does not necessarily seal it.',
    recommendedReplacement:
      "Read a secret of at least 32 characters from runtime configuration or an environment variable instead of a literal.",
    category: "security",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://h3.dev/utils/session",
    requires: { script: true },
    prefilter: { names: ["password"] },
  },
  create(ctx) {
    if (!isH3HandlerFile(ctx)) return;
    return {
      CallExpression(node) {
        const name = h3ExportName(ctx, node.callee);
        if (!name || !sessionUtils.has(name)) return;
        const argument = unwrapExpression(node.arguments.at(1), TYPE_PARENS_CHAIN_AWAIT);
        const alias = argument?.type === "Identifier" ? argument : undefined;
        const config = alias ? constObject(ctx, alias) : argument;
        if (config?.type !== "ObjectExpression") return;
        let password: Node | undefined;
        let cookie: Node | undefined;
        for (const property of config.properties) {
          const key = optionKey(property);
          // A spread may carry its own password, and `seal` options can lower the minimum length.
          if (property.type !== "Property" || key === undefined || key === "seal") return;
          if (key === "password") password = property.value;
          if (key === "cookie") cookie = property.value;
        }
        const cookieValue = cookie ? staticValue(ctx, cookie) : undefined;
        if (name !== "sealSession" && cookieValue === false) return;
        const value = password ? staticValue(ctx, password) : undefined;
        if (!password || typeof value !== "string" || value.length >= minPasswordLength) return;
        report(
          ctx,
          alias ?? password,
          ruleId,
          "error",
          "security",
          `This ${name}() password is ${value.length} characters long. If this call seals a session, iron-webcrypto requires at least ${minPasswordLength} characters and rejects this password.`,
          "Read a secret of at least 32 characters from runtime configuration or an environment variable, such as useRuntimeConfig(event).sessionPassword or process.env.SESSION_PASSWORD.",
        );
      },
    };
  },
});

function constObject(
  ctx: RuleContext,
  identifier: NodeOf<"Identifier">,
): NodeOf<"ObjectExpression"> | null {
  const variable = resolveVariable(ctx, identifier);
  const definition = soleDefinition(variable);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return null;
  if (definition.node.id.type !== "Identifier") return null;
  if (
    variable?.references.some(
      (reference) => !reference.init && reference.identifier.range[0] !== identifier.start,
    )
  )
    return null;
  const init = definition.node.init;
  const value = init && unwrapExpression(scopeNode<Node>(init), TYPE_PARENS_CHAIN_AWAIT);
  return value?.type === "ObjectExpression" ? value : null;
}
