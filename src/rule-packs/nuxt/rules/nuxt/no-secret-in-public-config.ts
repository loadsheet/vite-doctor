import { diagnostics } from "../../diagnostics.js";
import { AnyNode, createRule, report } from "./shared.js";

const SECRET_NAME = /(?:secret|password|passwd|private)$/i;
const SECRET_KEY_NAME =
  /(?:secret|private|service|servicerole|admin|master|signing|encryption|access|write|webhook)_?(?:api)?key$/i;
// Public-by-design credentials: publishable, site, widget, anon, and search-only keys.
const PUBLIC_KEY_QUALIFIER = /publishable|public|site|widget|project|anon|client|browser|search/i;
// Analytics and beacon tokens are read by a script in the page, so they ship to the browser.
const PUBLIC_TOKEN_QUALIFIER =
  /publishable|public|site|widget|anon|client|browser|analytics|beacon/i;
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
      Property(node: AnyNode) {
        const key = staticKey(node);
        if (typeof key !== "string") return;
        const path = publicConfigPath(node);
        if (!path) return;
        const kind = secretKind(path, node);
        if (!kind) return;
        const name = `runtimeConfig.public.${path.join(".")}`;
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

/** The keys from runtimeConfig.public down to this property, or undefined outside it. */
function publicConfigPath(node: AnyNode): string[] | undefined {
  const path: string[] = [];
  let current = node;
  while (current) {
    if (current.type === "Property") {
      const key = staticKey(current);
      if (key === "public") {
        let owner = current.__doctorParent?.__doctorParent;
        while (isTypeWrapper(owner)) owner = owner.__doctorParent;
        if (owner?.type === "Property" && staticKey(owner) === "runtimeConfig") return path;
      }
      if (key === undefined) return undefined;
      path.unshift(key);
    }
    const parent = current.__doctorParent;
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

function staticKey(property: AnyNode): string | undefined {
  const key = property.key;
  if (!property.computed && key?.type === "Identifier") return key.name;
  if (key?.type === "Literal" && typeof key.value === "string") return key.value;
  if (key?.type === "TemplateLiteral" && key.expressions.length === 0)
    return key.quasis[0]?.value.cooked ?? undefined;
}

function isTypeWrapper(node: AnyNode): boolean {
  return [
    "TSAsExpression",
    "TSSatisfiesExpression",
    "TSNonNullExpression",
    "ParenthesizedExpression",
  ].includes(node?.type);
}

function secretKind(path: string[], node: AnyNode): "secret" | "api-key" | undefined {
  const key = path.at(-1)!;
  const name = path.join(".");
  if (SECRET_NAME.test(key) || SECRET_KEY_NAME.test(key)) return "secret";
  if (/token$/i.test(key)) return PUBLIC_TOKEN_QUALIFIER.test(key) ? undefined : "secret";
  if (!/api_?key$/i.test(key) || PUBLIC_KEY_QUALIFIER.test(key)) return;
  if (/firebase/i.test(name) || hasSiblingKeys(node, FIREBASE_WEB_CONFIG_KEYS)) return;
  return "api-key";
}

function hasSiblingKeys(property: AnyNode, keys: string[]): boolean {
  const siblings = new Set(
    (property.__doctorParent?.properties ?? []).map((item: AnyNode) => staticKey(item)),
  );
  return keys.every((key) => siblings.has(key));
}
