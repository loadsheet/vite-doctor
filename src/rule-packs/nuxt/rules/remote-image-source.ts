import { dirname, join, resolve } from "pathe";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type {
  RuleContext,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateParentNode,
  TemplateRootNode,
} from "../../../core/index.js";
import { autoRegisteredNuxtLayers } from "../../../core/internal/nuxt-config.js";
import { TemplateNodeType } from "../../../core/internal/template.js";
import {
  analyzeScript,
  fileScriptScope,
  scopeDialect,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { exportedConfigObject, objectExpression, propertyValue } from "./nuxt/nuxt-config-ast.js";
import {
  isFunctionNode,
  literalValueOf,
  propertyName,
  scopeNode,
  type Node,
  type NodeOf,
  unwrapExpression,
  TYPE_AND_PARENS,
} from "../../../core/ast.js";

const MAX_DEPTH = 6;
const CONFIG_FILES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((ext) => `nuxt.config.${ext}`);

export function isUnoptimizedRemoteImage(ctx: RuleContext, element: TemplateElementNode): boolean {
  const config = imageConfig(ctx);
  if (!config || hasDynamicBinding(element, "src")) return false;
  if (
    element.tag !== "img" &&
    (hasDynamicBinding(element, "provider") ||
      ctx.helpers.hasVueDirective(element, "bind", "provider"))
  )
    return false;
  const provider =
    (element.tag === "img" ? null : ctx.helpers.getStaticVueAttributeValue(element, "provider")) ??
    config.provider;
  if (provider !== "ipx" && provider !== "ipxStatic") return false;

  const staticSrc = ctx.helpers.getStaticVueAttributeValue(element, "src");
  const bound = element.props.filter(
    (prop): prop is TemplateDirectiveNode =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "bind" &&
      prop.arg?.isStatic === true &&
      prop.arg.content === "src",
  );
  if (bound.length > 1 || (bound.length && staticSrc !== null)) return false;
  // The Rule API leaves the descriptor `unknown`; for a Vue SFC it is the parsed SFCDescriptor.
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  const scope = staticSrc === null && !descriptor?.script ? fileScriptScope(ctx) : null;
  const inTemplateScope = hasTemplateLocalScope(ctx.file.templateAst, element);
  const boundSrc = bound.at(0)?.exp;
  const hosts =
    staticSrc !== null
      ? hostOf(staticSrc)
      : hostsOf(
          ctx,
          boundSrc && ctx.helpers.parseTemplateExpression(boundSrc),
          scope,
          true,
          inTemplateScope,
          0,
        );
  return !!hosts?.length && hosts.every((host) => !config.domains.includes(host));
}

function hasDynamicBinding(element: TemplateElementNode, name: string) {
  return element.props.some(
    (prop) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "bind" &&
      (!prop.arg?.isStatic || (prop.arg.content === name && !prop.exp)),
  );
}

const scopedTemplates = new WeakMap<TemplateRootNode, WeakSet<TemplateElementNode>>();

function hasTemplateLocalScope(
  root: TemplateRootNode | null | undefined,
  element: TemplateElementNode,
): boolean {
  if (!root) return true;
  let scoped = scopedTemplates.get(root);
  if (!scoped) {
    const elements = new WeakSet<TemplateElementNode>();
    function visit(parent: TemplateParentNode, inLocalScope: boolean) {
      for (const child of parent.children) {
        if (child.type !== TemplateNodeType.ELEMENT) continue;
        const childScope =
          inLocalScope ||
          child.props.some(
            (prop) =>
              prop.type === TemplateNodeType.DIRECTIVE &&
              (prop.name === "for" || prop.name === "slot"),
          );
        if (childScope) elements.add(child);
        visit(child, childScope);
      }
    }
    visit(root, false);
    scopedTemplates.set(root, (scoped = elements));
  }
  return scoped.has(element);
}

function hostOf(value: unknown): string[] | undefined {
  if (typeof value !== "string") return;
  // Avoid URL-parser normalization differences (ports, escapes, userinfo, trailing dots).
  const host = /^https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?:[/?#]|$)/i.exec(value)?.[1];
  if (host) return [host];
}

function hostsOf(
  ctx: RuleContext,
  expression: Node | null | undefined,
  scope: ScriptScope | null,
  template: boolean,
  inTemplateScope: boolean,
  depth: number,
): string[] | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (!node || depth > MAX_DEPTH) return;
  const follow = (child: Node | null) =>
    hostsOf(ctx, child, scope, template, inTemplateScope, depth + 1);
  switch (node.type) {
    case "Literal":
      return hostOf(node.value);
    case "TemplateLiteral": {
      const head = node.quasis.at(0)?.value.cooked;
      if (node.expressions.length && !/^(?:https?:)?\/\/[^/?#]+[/?#]/i.test(head ?? "")) return;
      return hostOf(head);
    }
    case "ConditionalExpression": {
      const left = follow(node.consequent);
      const right = follow(node.alternate);
      if (left && right) return [...left, ...right];
      return;
    }
    case "Identifier":
      if (scope && !inTemplateScope)
        return hostsOf(
          ctx,
          immutableBinding(variableOf(scope, node, template)),
          scope,
          false,
          false,
          depth + 1,
        );
      return;
    case "CallExpression": {
      if (!scope || inTemplateScope || node.optional || node.callee.type !== "Identifier") return;
      const variable = variableOf(scope, node.callee, template);
      const found = variable
        ? { scope, fn: immutableBinding(variable) }
        : autoImportedFunction(ctx, node.callee.name);
      if (!found) return;
      const { fn } = found;
      if (!isFunctionNode(fn) || fn.async || fn.generator) return;
      const body = fn.body;
      const last = body?.type === "BlockStatement" ? body.body.at(-1) : undefined;
      const value =
        body?.type === "BlockStatement"
          ? last?.type === "ReturnStatement" &&
            body.body
              .slice(0, -1)
              .every(
                (statement) =>
                  statement.type === "VariableDeclaration" && statement.kind === "const",
              )
            ? last.argument
            : undefined
          : body;
      return hostsOf(ctx, value, found.scope, false, false, depth + 1);
    }
  }
}

function moduleBinding(scope: ScriptScope, name: string) {
  return scope.scopeManager.scopes.find((item) => item.type === "module")?.set.get(name);
}

function variableOf(scope: ScriptScope, node: NodeOf<"Identifier">, template: boolean) {
  return template
    ? moduleBinding(scope, node.name)
    : (scope.references.get(node)?.resolved ?? undefined);
}

function immutableBinding(variable: ScopeVariable | undefined): Node | undefined {
  if (variable?.defs.length !== 1 || variable.references.some((ref) => ref.isWrite() && !ref.init))
    return;
  const def = variable.defs[0];
  if (def.type === "FunctionName") return scopeNode(def.node);
  if (def.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier")
    return scopeNode(def.node.init);
}

function autoImportedFunction(ctx: RuleContext, name: string) {
  const nuxt = ctx.project.nuxt;
  const entry = nuxt?.autoImports.get(name);
  if (
    !nuxt?.autoImportsAuthoritative ||
    !nuxt.autoImportEnabled ||
    !entry ||
    entry.type ||
    (entry.kind !== "app" && entry.kind !== "layer")
  )
    return;
  const file = resolve(ctx.project.root, entry.from);
  const text = ctx.fs.readText(file);
  const scope = text && analyzeScript(text, scopeDialect(file));
  if (scope) return { scope, fn: immutableBinding(moduleBinding(scope, entry.name)) };
}

interface ImageConfig {
  provider?: string;
  domains: string[];
}

function imageConfig(ctx: RuleContext): ImageConfig | undefined {
  const key = `nuxt-image:config:${ctx.project.root}`;
  const cached = ctx.cache.get<{ config?: ImageConfig }>(key);
  if (cached) return cached.config;
  const config = readImageConfig(ctx);
  ctx.cache.set(key, { config });
  return config;
}

function readImageConfig(ctx: RuleContext): ImageConfig | undefined {
  const { root } = ctx.project;
  if (autoRegisteredNuxtLayers(root, ctx.fs).length || (ctx.project.nuxt?.layers.length ?? 0) > 1)
    return;
  for (let dir = root; ; dir = dirname(dir)) {
    if (ctx.fs.exists(join(dir, ".nuxtrc"))) return;
    if (dir === dirname(dir)) break;
  }
  if (
    (ctx.fs.readDir(ctx.project.root) ?? []).some(
      (entry) =>
        /^\.env(?:\.|$)/.test(entry.name) &&
        /\bNUXT_IMAGE_(?:DOMAINS|PROVIDER)\b/.test(
          ctx.fs.readText(join(ctx.project.root, entry.name)) ?? "",
        ),
    )
  )
    return;
  const files = CONFIG_FILES.map((name) => join(ctx.project.root, name)).filter((path) =>
    ctx.fs.exists(path),
  );
  if (files.length > 1) return;
  const file = files[0];
  if (!file) return;
  const text = ctx.fs.readText(file);
  const scope = text && analyzeScript(text, scopeDialect(file));
  if (!scope) return;
  const config = exportedConfigObject(scope.ast, new Map<string, never>());
  if (
    !hasStaticProperties(config) ||
    config.properties.some((prop) => {
      const key = propertyName(prop);
      return (
        key === "extends" || key === "theme" || (typeof key === "string" && key.startsWith("$"))
      );
    })
  )
    return;
  const modules = unwrapExpression(propertyValue(config, "modules"), TYPE_AND_PARENS);
  if (
    modules &&
    (modules.type !== "ArrayExpression" ||
      !modules.elements.every(
        (entry) => entry?.type === "Literal" && typeof entry.value === "string",
      ))
  )
    return;
  const option = unwrapExpression(propertyValue(config, "image"), TYPE_AND_PARENS);
  if (!option) return { domains: [] };
  const image = objectExpression(option, new Map());
  if (!hasStaticProperties(image) || propertyValue(image, "providers")) return;
  const providerNode = unwrapExpression(propertyValue(image, "provider"), TYPE_AND_PARENS);
  let provider: string | undefined;
  if (providerNode) {
    if (providerNode.type !== "Literal" || typeof providerNode.value !== "string") return;
    provider = providerNode.value;
  }
  const domains = unwrapExpression(propertyValue(image, "domains"), TYPE_AND_PARENS);
  if (!domains) return { provider, domains: [] };
  if (domains.type !== "ArrayExpression") return;
  const hosts: string[] = [];
  for (const element of domains.elements) {
    const value = literalValueOf(unwrapExpression(element, TYPE_AND_PARENS));
    if (typeof value !== "string") return;
    const domain = hostOf(value.startsWith("http") ? value : `http://${value}`)?.[0];
    if (!domain) return;
    hosts.push(domain);
  }
  return { provider, domains: hosts };
}

function hasStaticProperties(node: Node | null): node is NodeOf<"ObjectExpression"> {
  if (node?.type !== "ObjectExpression") return false;
  const names = new Set<string>();
  return node.properties.every((prop) => {
    const key = propertyName(prop);
    if (
      prop.type !== "Property" ||
      prop.computed ||
      prop.kind !== "init" ||
      typeof key !== "string" ||
      names.has(key)
    )
      return false;
    names.add(key);
    return true;
  });
}
