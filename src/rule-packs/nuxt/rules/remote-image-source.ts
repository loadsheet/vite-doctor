import { join, resolve } from "pathe";
import type { RuleContext, TemplateElementNode } from "../../../core/index.js";
import { parseScript } from "../../../core/internal/script.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
  unwrap,
} from "./nuxt/nuxt-config-ast.js";

type AnyNode = any;

const ABSOLUTE_URL = /^(?:https?:)?\/\/([^/?#$]+)(?:[/?#]|$)/i;
const MAX_DEPTH = 4;

/**
 * The remote hosts an image element loads from, when every source Doctor can trace is an absolute
 * URL on a host that `image.domains` does not list. Nuxt Image passes such URLs through unchanged,
 * so a component adds nothing. Nothing when any source is local, unknown, or optimized.
 */
export function unoptimizedRemoteHosts(
  ctx: RuleContext,
  element: TemplateElementNode,
): string[] | undefined {
  const urls = imageUrls(ctx, element);
  if (!urls?.length) return;
  const domains = imageDomains(ctx);
  if (!domains) return;
  const hosts = urls.map((url) => ABSOLUTE_URL.exec(url)?.[1]?.toLowerCase());
  if (hosts.some((host) => !host || domains.some((domain) => matchesDomain(host, domain)))) return;
  return [...new Set(hosts as string[])];
}

function imageUrls(ctx: RuleContext, element: TemplateElementNode): string[] | undefined {
  const value = ctx.helpers.getStaticVueAttributeValue(element, "src");
  if (value !== null) return ABSOLUTE_URL.test(value) ? [value] : undefined;
  const bound = (element.props as AnyNode[]).find(
    (prop) => prop.name === "bind" && prop.arg?.isStatic && prop.arg.content === "src" && prop.exp,
  );
  const expression = bound && ctx.helpers.parseTemplateExpression(bound.exp);
  if (!expression) return;
  const script = ctx.file.scriptAst as AnyNode;
  return urlsOf(ctx, expression, script, 0);
}

// Absolute URL prefixes an expression can evaluate to, or nothing when one branch is unknown.
function urlsOf(
  ctx: RuleContext,
  node: AnyNode,
  scope: AnyNode,
  depth: number,
): string[] | undefined {
  if (!node || depth > MAX_DEPTH) return;
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return urlsOf(ctx, node.expression, scope, depth);
    case "Literal":
    case "StringLiteral":
      return typeof node.value === "string" && ABSOLUTE_URL.test(node.value)
        ? [node.value]
        : undefined;
    case "TemplateLiteral": {
      const head = node.quasis?.[0]?.value?.cooked;
      return typeof head === "string" && ABSOLUTE_URL.test(head) ? [head] : undefined;
    }
    case "ConditionalExpression":
      return both(
        urlsOf(ctx, node.consequent, scope, depth),
        urlsOf(ctx, node.alternate, scope, depth),
      );
    case "Identifier": {
      const init = declarationOf(scope, node.name);
      return init && init.type !== "FunctionDeclaration"
        ? urlsOf(ctx, init, scope, depth + 1)
        : undefined;
    }
    case "CallExpression": {
      if (node.callee?.type !== "Identifier") return;
      const found = functionNamed(ctx, scope, node.callee.name);
      if (!found) return;
      return all(
        returnedValues(found.fn).map((value) => urlsOf(ctx, value, found.scope, depth + 1)),
      );
    }
    case "MemberExpression":
    case "StaticMemberExpression": {
      if (node.computed || node.property?.type !== "Identifier") return;
      // `group.method.icon` reads an object this file builds; every `icon:` it writes must be remote.
      const values = propertyValues(scope, node.property.name);
      return values.length
        ? all(values.map((value) => urlsOf(ctx, value, scope, depth + 1)))
        : undefined;
    }
  }
}

function both(left: string[] | undefined, right: string[] | undefined) {
  return left && right ? [...left, ...right] : undefined;
}

function all(lists: Array<string[] | undefined>) {
  if (!lists.length || lists.some((list) => !list)) return;
  return lists.flat() as string[];
}

function declarationOf(scope: AnyNode, name: string): AnyNode {
  let found: AnyNode;
  walk(scope, (node) => {
    if (found) return false;
    if (node.type === "FunctionDeclaration" && node.id?.name === name) found = node;
    else if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === name
    )
      found = node.init;
    return true;
  });
  return found;
}

function functionNamed(ctx: RuleContext, scope: AnyNode, name: string) {
  const local = declarationOf(scope, name);
  if (isFunction(local)) return { fn: local, scope };
  if (local) return;
  for (const file of autoImportCandidates(ctx, name)) {
    const text = ctx.fs.readText(file);
    if (!text || !new RegExp(`\\b(?:function|const|let)\\s+${name}\\b`).test(text)) continue;
    const program = parseScript(file, text);
    const fn = declarationOf(program, name);
    if (isFunction(fn)) return { fn, scope: program };
  }
}

// Without a Nuxt manifest, fall back to the files Nuxt scans for auto-imports by default.
function autoImportCandidates(ctx: RuleContext, name: string): string[] {
  const entry = ctx.project.nuxt?.autoImports.get(name);
  if (entry && (entry.kind === "app" || entry.kind === "layer"))
    return [resolve(ctx.project.root, entry.from)];
  if (entry) return [];
  const appDir = ctx.project.nuxt?.appDir ?? ctx.project.root;
  return ["composables", "utils"].flatMap((dir) =>
    (ctx.fs.readDir(join(appDir, dir)) ?? [])
      .filter((item) => item.isFile() && /\.[cm]?[jt]s$/.test(item.name))
      .map((item) => join(appDir, dir, item.name)),
  );
}

function isFunction(node: AnyNode) {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

function returnedValues(fn: AnyNode): AnyNode[] {
  if (fn.body?.type !== "BlockStatement" && fn.body?.type !== "FunctionBody") return [fn.body];
  const values: AnyNode[] = [];
  walk(fn.body, (node) => {
    if (isFunction(node)) return false;
    if (node.type === "ReturnStatement") values.push(node.argument);
    return true;
  });
  return values;
}

function propertyValues(scope: AnyNode, key: string): AnyNode[] {
  const values: AnyNode[] = [];
  walk(scope, (node) => {
    if (node.type === "Property" && !node.computed && (node.key?.name ?? node.key?.value) === key)
      values.push(node.shorthand ? undefined : node.value);
    return true;
  });
  return values;
}

const NUXT_CONFIG_FILES = ["ts", "mts", "js", "mjs"].map((extension) => `nuxt.config.${extension}`);

/** Static `image.domains`, empty when unset, or nothing when Doctor cannot read the list. */
function imageDomains(ctx: RuleContext): string[] | undefined {
  const key = "nuxt-image:domains";
  const cached = ctx.cache.get<{ domains?: string[] }>(key);
  if (cached) return cached.domains;
  const domains = readImageDomains(ctx);
  ctx.cache.set(key, { domains });
  return domains;
}

function readImageDomains(ctx: RuleContext): string[] | undefined {
  const file = NUXT_CONFIG_FILES.map((name) => join(ctx.project.root, name)).find((path) =>
    ctx.fs.exists(path),
  );
  const text = file && ctx.fs.readText(file);
  if (!file || !text) return [];
  if (!/\bimage\s*:/.test(text)) return [];
  const program = parseScript(file, text) as AnyNode;
  const bindings = program ? topLevelBindings(program) : new Map();
  const config = program && exportedConfigObject(program, bindings);
  const image = propertyValue(config, "image");
  if (!config || (image && !objectExpression(image, bindings))) return;
  const domains = unwrap(propertyValue(objectExpression(image, bindings), "domains"));
  if (!domains) return [];
  if (domains.type !== "ArrayExpression") return;
  const values = domains.elements.map((element: AnyNode) => unwrap(element)?.value);
  if (values.some((value: unknown) => typeof value !== "string")) return;
  return values.map((domain: string) => domain.replace(/^https?:\/\//, "").toLowerCase());
}

function matchesDomain(host: string, domain: string) {
  return host === domain || host.endsWith(`.${domain}`);
}

function walk(node: AnyNode, visit: (node: AnyNode) => boolean): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type === "string" && !visit(node)) return;
  for (const [key, value] of Object.entries(node))
    if (key !== "__doctorParent" && key !== "parent" && value && typeof value === "object")
      walk(value, visit);
}
