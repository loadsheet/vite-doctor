import { dirname, join, resolve } from "pathe";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
  TemplateRootNode,
} from "../../../core/index.js";
import { autoRegisteredNuxtLayers } from "../../../core/internal/runtime-graph.js";
import { TemplateNodeType } from "../../../core/internal/template.js";
import {
  analyzeScript,
  fileScriptScope,
  scopeDialect,
  type ScopeVariable,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  unwrap,
} from "./nuxt/nuxt-config-ast.js";
import type { AnyNode } from "../../../core/rule-authoring.js";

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
  const bound = (element.props as AnyNode[]).filter(
    (prop) => prop.name === "bind" && prop.arg?.isStatic && prop.arg.content === "src",
  );
  if (bound.length > 1 || (bound.length && staticSrc !== null)) return false;
  const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
  const scope = staticSrc === null && !descriptor?.script ? fileScriptScope(ctx) : null;
  const inTemplateScope = hasTemplateLocalScope(ctx.file.templateAst, element);
  const hosts =
    staticSrc !== null
      ? hostOf(staticSrc)
      : hostsOf(
          ctx,
          bound[0]?.exp && ctx.helpers.parseTemplateExpression(bound[0].exp),
          scope,
          true,
          inTemplateScope,
          0,
        );
  return !!hosts?.length && hosts.every((host) => !config.domains.includes(host));
}

function hasDynamicBinding(element: TemplateElementNode, name: string) {
  return (element.props as AnyNode[]).some(
    (prop) =>
      prop.name === "bind" && (!prop.arg?.isStatic || (prop.arg.content === name && !prop.exp)),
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
  expression: AnyNode,
  scope: ScriptScope | null,
  template: boolean,
  inTemplateScope: boolean,
  depth: number,
): string[] | undefined {
  const node = unwrap(expression);
  if (!node || depth > MAX_DEPTH) return;
  const follow = (child: AnyNode) =>
    hostsOf(ctx, child, scope, template, inTemplateScope, depth + 1);
  switch (node.type) {
    case "Literal":
      return hostOf(node.value);
    case "TemplateLiteral": {
      const head = node.quasis[0]?.value.cooked;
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
      const fn = found?.fn;
      if (!fn || !found || fn.async || fn.generator) return;
      if (
        !["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(fn.type)
      )
        return;
      const body = fn.body;
      const value =
        body.type === "BlockStatement"
          ? body.body.at(-1)?.type === "ReturnStatement" &&
            body.body
              .slice(0, -1)
              .every(
                (statement: AnyNode) =>
                  statement.type === "VariableDeclaration" && statement.kind === "const",
              )
            ? body.body.at(-1).argument
            : undefined
          : body;
      return hostsOf(ctx, value, found.scope, false, false, depth + 1);
    }
  }
}

function moduleBinding(scope: ScriptScope, name: string) {
  return scope.scopeManager.scopes.find((item) => item.type === "module")?.set.get(name);
}

function variableOf(scope: ScriptScope, node: AnyNode, template: boolean) {
  return template
    ? moduleBinding(scope, node.name)
    : (scope.references.get(node)?.resolved ?? undefined);
}

function immutableBinding(variable: ScopeVariable | undefined): AnyNode {
  if (variable?.defs.length !== 1 || variable.references.some((ref) => ref.isWrite() && !ref.init))
    return;
  const def = variable.defs[0]!;
  if (def.type === "FunctionName") return def.node;
  if (def.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier")
    return def.node.init;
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
  const config = exportedConfigObject(scope.ast, new Map());
  if (
    !hasStaticProperties(config) ||
    config.properties.some((prop: AnyNode) => {
      const key = prop.key.name ?? prop.key.value;
      return (
        key === "extends" || key === "theme" || (typeof key === "string" && key.startsWith("$"))
      );
    })
  )
    return;
  const modules = unwrap(propertyValue(config, "modules"));
  if (
    modules &&
    (modules.type !== "ArrayExpression" ||
      !modules.elements.every(
        (entry: AnyNode) => entry?.type === "Literal" && typeof entry.value === "string",
      ))
  )
    return;
  const option = unwrap(propertyValue(config, "image"));
  if (!option) return { domains: [] };
  const image = objectExpression(option, new Map());
  if (!hasStaticProperties(image) || propertyValue(image, "providers")) return;
  const provider = unwrap(propertyValue(image, "provider"));
  if (provider && (provider.type !== "Literal" || typeof provider.value !== "string")) return;
  const domains = unwrap(propertyValue(image, "domains"));
  if (!domains) return { provider: provider?.value, domains: [] };
  if (domains.type !== "ArrayExpression") return;
  const hosts: string[] = [];
  for (const element of domains.elements) {
    const value = unwrap(element)?.value;
    if (typeof value !== "string") return;
    const domain = hostOf(value.startsWith("http") ? value : `http://${value}`)?.[0];
    if (!domain) return;
    hosts.push(domain);
  }
  return { provider: provider?.value, domains: hosts };
}

function hasStaticProperties(node: AnyNode) {
  if (node?.type !== "ObjectExpression") return false;
  const names = new Set<string>();
  return node.properties.every((prop: AnyNode) => {
    const key = prop.key?.name ?? prop.key?.value;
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
