import { diagnostics } from "../../diagnostics.js";
import { createRule, report } from "./shared.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

const SECRET_NAME = /(?:secret|password|passwd|private)$/i;
const SECRET_KEY_NAME =
  /(?:secret|private|service|servicerole|admin|master|signing|encryption|access|write|webhook)_?(?:api)?key$/i;
// Public-by-design credentials: publishable, site, widget, anon, and search-only keys.
const PUBLIC_KEY_QUALIFIER = /publishable|public|site|widget|project|anon|client|browser|search/i;
const PUBLIC_TOKEN_QUALIFIER =
  /^(?:publishable|public|site|widget|anon|client|browser|analytics|beacon)$/;
const SERVER_TOKEN_QUALIFIER =
  /^(?:api|access|auth|bearer|oauth|refresh|session|secret|private|service|admin|management|signing|write)$/;
// Firebase's web config ships its apiKey to every browser next to these keys.
const FIREBASE_WEB_CONFIG_KEYS = ["authDomain", "projectId"];

export const noSecretInPublicConfig = createRule({
  meta: {
    id: "nuxt/runtime/no-secret-in-public-config",
    title: "Do not expose secrets in runtimeConfig.public",
    category: "runtime-config",
    severity: "error",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/going-further/runtime-config#exposing",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!/nuxt\.config\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    return {
      Property(node) {
        const key = staticKey(node);
        if (typeof key !== "string") return;
        const kind = secretKind(key, node);
        if (!kind) return;
        const path = publicConfigPath(node);
        if (path === undefined) return;
        const name = `runtimeConfig.public${path}`;
        if (kind === "secret") {
          report(
            ctx,
            node,
            "nuxt/runtime/no-secret-in-public-config",
            "error",
            "runtime-config",
            `${name} looks sensitive and will be exposed to the client. Move it to private runtimeConfig.`,
            `Move ${name} to private runtimeConfig or remove the secret.`,
          );
          return;
        }
        ctx.helpers.report(
          ctx,
          node,
          diagnostics.NUXT0054({
            why: `${name} is exposed to the client. That is fine for browser keys and tokens such as Firebase, Algolia search, or analytics keys, but server API keys and tokens must stay private.`,
            fix: `If ${name} is a server credential, move it to private runtimeConfig and call the API from a server route.`,
          }),
          {
            ruleId: "nuxt/runtime/no-secret-in-public-config",
            severity: "warn",
            category: "runtime-config",
            confidence: "heuristic-low",
          },
        );
      },
    };
  },
});

/** The path below runtimeConfig.public, or undefined outside it. */
function publicConfigPath(node: Node): string | undefined {
  const path: string[] = [];
  let current: Node | undefined = node;
  while (current) {
    if (current.type === "Property") {
      const key = staticKey(current);
      if (key === "public") {
        let owner = parentOf(parentOf(current));
        while (isTypeWrapper(owner)) owner = parentOf(owner);
        if (owner?.type === "Property" && staticKey(owner) === "runtimeConfig")
          return path.join("");
      }
      path.unshift(formatPathSegment(current, key));
    }
    const parent: Node | undefined = parentOf(current);
    if (
      parent &&
      !["Property", "ObjectExpression", "ArrayExpression", "SpreadElement"].includes(parent.type) &&
      !isTypeWrapper(parent)
    )
      return undefined;
    current = parent;
  }
  return undefined;
}

function formatPathSegment(property: NodeOf<"Property">, key: string | undefined): string {
  if (key !== undefined)
    return /^[a-z_$][\w$]*$/i.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
  const literal = property.key;
  return literal.type === "Literal" && typeof literal.value === "number"
    ? `[${literal.value}]`
    : "[?]";
}

// Same shapes as core propertyKey(property.key, property.computed); V15a swaps it.
function staticKey(property: Node): string | undefined {
  if (property.type !== "Property") return undefined;
  const key = property.key;
  if (!property.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  if (key.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0]?.value.cooked ?? undefined;
}

const TYPE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);

function isTypeWrapper(node: Node | undefined): boolean {
  return node !== undefined && TYPE_WRAPPERS.has(node.type);
}

function secretKind(key: string, node: Node): "secret" | "api-key" | undefined {
  if (SECRET_NAME.test(key) || SECRET_KEY_NAME.test(key)) return "secret";
  if (/token$/i.test(key)) return isPublicTokenName(key) ? undefined : "secret";
  if (!/api_?key$/i.test(key) || PUBLIC_KEY_QUALIFIER.test(key)) return;
  if (key === "apiKey" && hasSiblingKeys(node, FIREBASE_WEB_CONFIG_KEYS)) return;
  return "api-key";
}

function isPublicTokenName(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return (
    words.at(-1) === "token" &&
    PUBLIC_TOKEN_QUALIFIER.test(words.at(-2) ?? "") &&
    !words.some((word) => SERVER_TOKEN_QUALIFIER.test(word))
  );
}

function hasSiblingKeys(property: Node, keys: string[]): boolean {
  const parent = parentOf(property);
  const properties =
    parent?.type === "ObjectExpression" || parent?.type === "ObjectPattern"
      ? parent.properties
      : [];
  const siblings = new Set(properties.map(staticKey));
  return keys.every((key) => siblings.has(key));
}
