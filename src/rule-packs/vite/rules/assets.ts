import { dirname, relative, resolve } from "pathe";
import {
  createRule,
  type RuleContext,
  type TemplateAttributeNode,
  type TemplateDirectiveNode,
} from "../../../core/index.js";
import { isFixturePath, isServerSidePath } from "./shared.js";
import { diagnostics } from "../../../diagnostics.js";
import { isNodeOf, parentOf, staticString, TYPE_AND_PARENS, type Node } from "../../../core/ast.js";
import { isRecord } from "../../../core/internal/utils.js";

export const noPublicSrcImport = createRule({
  meta: {
    id: "vite/assets/no-public-src-import",
    title: "Do not import public media assets",
    category: "assets",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/assets.html#the-public-directory",
    requires: { script: true },
  },
  create(ctx) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        const query = source.split("#", 1).at(0)?.split("?").at(1);
        if (query?.split("&").some((part) => part === "raw" || part === "inline")) return;
        if (!isPublicImport(ctx, source)) return;
        ctx.report(
          diagnostics.VITE0002({
            why: `Public media and font assets should be referenced by URL, not imported: ${source}`,
            fix: "Move bundled assets into source, or reference public assets from /. Static JSON data imports are allowed.",
          }),
          {
            ruleId: "vite/assets/no-public-src-import",
            severity: ctx.severity,
            category: "assets",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const noSrcAbsolutePublicUrl = createRule({
  meta: {
    id: "vite/assets/no-src-absolute-public-url",
    title: "Do not URL-reference source files as public assets",
    category: "assets",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/assets.html#static-asset-handling",
  },
  create(ctx) {
    const report = (node: TemplateAttributeNode | TemplateDirectiveNode, value: string) =>
      ctx.report(
        diagnostics.VITE0003({
          why: `Source asset "${value}" is referenced by a URL attribute Vue does not transform by default.`,
          fix: "Import the source asset and bind its generated URL, or move it to public and reference it from /.",
        }),
        {
          ruleId: "vite/assets/no-src-absolute-public-url",
          severity: ctx.severity,
          category: "assets",
          file: ctx.file.path,
          range: ctx.range(node),
        },
      );
    return {
      template: {
        attribute(node, element) {
          if (!isAssetAttribute(element.tag, node.name)) return;
          if (transformedVueAssets[element.tag]?.includes(node.name)) return;
          const value = node.value?.content;
          if (value?.startsWith("/src/")) report(node, value);
        },
        directive(node, element) {
          if (node.name !== "bind" || !node.arg?.isStatic || !node.exp) return;
          if (!isAssetAttribute(element.tag, node.arg.content)) return;
          const value = staticString(
            ctx.helpers.parseTemplateExpression(node.exp),
            TYPE_AND_PARENS,
          );
          if (value?.startsWith("/src/")) report(node, value);
        },
      },
    };
  },
});

function isAssetAttribute(tag: string, attribute: string): boolean {
  return Object.hasOwn(assetAttributes, tag) && assetAttributes[tag].includes(attribute);
}

const transformedVueAssets: Record<string, string[]> = {
  video: ["src", "poster"],
  source: ["src", "srcset"],
  img: ["src", "srcset"],
  image: ["href", "xlink:href"],
  use: ["href", "xlink:href"],
};

const assetAttributes: Record<string, string[]> = {
  ...transformedVueAssets,
  audio: ["src"],
  track: ["src"],
  iframe: ["src"],
  embed: ["src"],
  object: ["data"],
  input: ["src"],
  a: ["href"],
  link: ["href"],
};

export const noDynamicNewUrl = createRule({
  meta: {
    id: "vite/assets/no-dynamic-new-url",
    title: "Keep new URL asset paths analyzable",
    category: "assets",
    severity: "warn",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/assets.html#new-url-url-import-meta-url",
    requires: { script: true },
  },
  create(ctx) {
    return {
      NewExpression(node) {
        if (identifierName(node.callee) !== "URL") return;
        if (
          isServerSidePath(ctx.file.relativePath) ||
          isFixturePath(ctx.file.relativePath) ||
          isNodeSideModule(ctx.file.scriptAst)
        )
          return;
        const first = node.arguments.at(0);
        const second = node.arguments.at(1);
        if (!second || !ctx.file.text.slice(second.start, second.end).endsWith("import.meta.url"))
          return;
        if (
          staticString(first, TYPE_AND_PARENS) !== undefined ||
          isAssetUrlTemplate(first) ||
          isConfiguredAliasTemplate(first, ctx.project.inventory?.vite)
        )
          return;
        if (!isAssetUrlContext(node)) return;
        ctx.report(
          diagnostics.VITE0001({
            why: "Vite cannot reliably include assets from a dynamic new URL() path.",
            fix: "Use a static path, a relative template such as ./images/${name}.png, or import.meta.glob for dynamic asset sets.",
          }),
          {
            ruleId: "vite/assets/no-dynamic-new-url",
            severity: ctx.severity,
            category: "assets",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

function isAssetUrlTemplate(node: Node | undefined): boolean {
  return (
    node?.type === "TemplateLiteral" && /^(?:\.{1,2}\/|\/)/.test(node.quasis.at(0)?.value.raw ?? "")
  );
}

function isConfiguredAliasTemplate(node: Node | undefined, viteInventory: unknown): boolean {
  if (node?.type !== "TemplateLiteral") return false;
  const prefix = node.quasis.at(0)?.value.raw ?? "";
  if (!prefix || /^(?:\.{1,2}\/|\/)/.test(prefix)) return false;
  const aliases = isRecord(viteInventory) ? viteInventory.aliases : undefined;
  if (Array.isArray(aliases)) {
    return aliases.some((alias) => {
      const find = typeof alias === "string" ? alias : isRecord(alias) ? alias.find : undefined;
      if (typeof find === "string") return prefix === find || prefix.startsWith(`${find}/`);
      if (find instanceof RegExp) {
        // Stateful aliases depend on resolver call order and must not be probed here.
        if (find.global || find.sticky) return false;
        return find.test(prefix);
      }
      return false;
    });
  }
  if (aliases && typeof aliases === "object") {
    return Object.keys(aliases).some((find) => prefix === find || prefix.startsWith(`${find}/`));
  }
  return false;
}

function isPublicImport(ctx: RuleContext, source: string): boolean {
  const viteInventory = ctx.project.inventory?.vite;
  const publicDir =
    viteInventory && typeof viteInventory === "object" && "publicDir" in viteInventory
      ? viteInventory.publicDir
      : undefined;
  if (publicDir === false || publicDir === "") return false;
  const path = source.split(/[?#]/)[0];
  if (isStaticDataImport(path)) return false;
  let target: string | undefined;
  if (path.startsWith("./") || path.startsWith("../"))
    target = resolve(dirname(ctx.file.path), path);
  else if (path.startsWith("/") && !path.startsWith("//"))
    target = resolve(ctx.project.root, `.${path}`);
  else if (ctx.project.nuxt) {
    if (path.startsWith("~~/") || path.startsWith("@@/"))
      target = resolve(ctx.project.root, path.slice(3));
    else if (path.startsWith("~/") || path.startsWith("@/"))
      target = resolve(ctx.project.nuxt.appDir, path.slice(2));
  }
  if (!target) return false;
  const publicPath = relative(
    resolve(ctx.project.root, typeof publicDir === "string" ? publicDir : "public"),
    target,
  );
  return publicPath !== ".." && !publicPath.startsWith("../") && !publicPath.startsWith("/");
}

function isStaticDataImport(source: string): boolean {
  return /\.(?:json|json5)(?:\?.*)?$/i.test(source);
}

function isAssetUrlContext(node: Node): boolean {
  const parent = parentOf(node);
  if (parent?.type === "VariableDeclarator") {
    const name = identifierName(parent.id) ?? "";
    return /(asset|image|img|icon|logo|sprite|src|source|media|font)/i.test(name);
  }
  if (parent?.type === "AssignmentExpression") {
    const name = identifierName(parent.left) ?? objectMemberName(parent.left) ?? "";
    return /(asset|image|img|icon|logo|sprite|src|source|media|font)/i.test(name);
  }
  if (parent?.type === "CallExpression") {
    const callee = identifierName(parent.callee) ?? objectMemberName(parent.callee) ?? "";
    return !["fetch", "$fetch", "open", "URL", "fileURLToPath"].includes(callee);
  }
  if (parent?.type === "MemberExpression") {
    const name = identifierName(parent.property) ?? "";
    return /^(src|href|poster)$/.test(name);
  }
  return false;
}

/** The name of an identifier or private name; `undefined` for any other node. */
function identifierName(node: Node): string | undefined {
  return node.type === "Identifier" || node.type === "PrivateIdentifier" ? node.name : undefined;
}

/** The property identifier of `a.b`, and of `a[b]`, where `b` is read as a name, not a value. */
function objectMemberName(node: Node): string | undefined {
  return node.type === "MemberExpression" ? identifierName(node.property) : undefined;
}

// Vite only rewrites new URL(..., import.meta.url) in client bundles. Modules that import the
// Vite API or Node builtins are plugin or server code that Vite never bundles for the browser.
function isNodeSideModule(program: unknown): boolean {
  if (!isNodeOf(program, "Program")) return false;
  return program.body.some((statement) => {
    if (statement.type !== "ImportDeclaration") return false;
    if (statement.importKind === "type") return false;
    const source = statement.source.value;
    if (source !== "vite" && !source.startsWith("node:")) return false;
    return (
      statement.specifiers.length === 0 ||
      statement.specifiers.some(
        (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
      )
    );
  });
}
