import { dirname, isAbsolute, join, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { parseScript } from "../../../core/internal/script.js";
import { isNodeOf, type Node, unwrapExpression, TYPE_AND_PARENS } from "../../../core/ast.js";
import {
  classifyNuxtFile,
  isExplicitPlugin,
  nuxtAppSources,
  type NuxtAppSource,
} from "./nuxt/file-classification.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
  type TopLevelBinding,
} from "./nuxt/nuxt-config-ast.js";

const configExtensions = [".js", ".ts", ".mjs", ".cjs", ".mts", ".cts"];
const pluginExtensions = [".mjs", ".js", ".cjs", ".mts", ".ts", ".cts", ".tsx", ".jsx", ".vue"];

export function isVueUseRuntimeFile(ctx: RuleContext): boolean {
  const file = ctx.file.path;
  const key = `vueuse:runtime:${file}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;

  const runtime =
    isVueUseAppFile(ctx) &&
    !isReactJsx(ctx) &&
    !nuxtAppSources(ctx).some(
      (source) =>
        file.startsWith(`${source.root}/`) &&
        vueUseConfigFiles(ctx, source).inlinedScripts.has(file),
    );
  ctx.cache.set(key, runtime);
  return runtime;
}

function isVueUseAppFile(ctx: RuleContext): boolean {
  const kind = classifyNuxtFile(ctx);
  if (kind === "runtime-app") return true;
  if (kind !== "unknown" && kind !== "external-package") return false;
  const manifest = ctx.project.nuxt?.manifest;
  if (manifest?.hasManifest && manifest.isCurrent) return isExplicitPlugin(ctx);
  return nuxtAppSources(ctx).some((source) =>
    vueUseConfigFiles(ctx, source).plugins.has(ctx.file.path),
  );
}

function isReactJsx(ctx: RuleContext): boolean {
  if (!/\.[jt]sx$/.test(ctx.file.path)) return false;
  const program = ctx.file.scriptAst;
  if (!isNodeOf(program, "Program")) return false;
  return program.body.some(
    (node) =>
      node.type === "ImportDeclaration" &&
      node.importKind !== "type" &&
      ["react", "react-dom", "react/jsx-runtime"].includes(node.source.value),
  );
}

function vueUseConfigFiles(ctx: RuleContext, { root, srcDir }: NuxtAppSource) {
  const key = `vueuse:config-files:${root}`;
  const cached = ctx.cache.get<{ inlinedScripts: Set<string>; plugins: Set<string> }>(key);
  if (cached) return cached;

  const files = { inlinedScripts: new Set<string>(), plugins: new Set<string>() };
  const config = configExtensions
    .map((extension) => join(root, `nuxt.config${extension}`))
    .find((path) => ctx.fs.exists(path));
  const source = config && ctx.fs.readText(config);
  const program = config && source ? parseScript(config, source) : null;
  if (config && isNodeOf(program, "Program")) {
    const readFileNames = new Set<string>();
    for (const statement of program.body) {
      if (
        statement.type !== "ImportDeclaration" ||
        !["node:fs", "fs"].includes(statement.source.value)
      )
        continue;
      for (const specifier of statement.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === "readFileSync"
        )
          readFileNames.add(specifier.local.name);
      }
    }

    const bindings = topLevelBindings(program);
    const options = exportedConfigObject(program, bindings);
    const plugins = boundValue(propertyValue(options, "plugins"), bindings);
    if (plugins?.type === "ArrayExpression") {
      for (const element of plugins.elements) {
        const entry = boundValue(element, bindings);
        const src =
          entry?.type === "ObjectExpression"
            ? boundValue(propertyValue(entry, "src"), bindings)
            : entry;
        if (src?.type !== "Literal" || typeof src.value !== "string") continue;
        const basePath = localPluginPath(src.value, root, srcDir);
        if (!basePath) continue;
        const path = [basePath, ...pluginExtensions.map((extension) => basePath + extension)].find(
          (candidate) => ctx.fs.stat(candidate)?.isFile(),
        );
        if (path) files.plugins.add(path);
      }
    }

    const app = objectExpression(propertyValue(options, "app"), bindings);
    const head = objectExpression(propertyValue(app, "head"), bindings);
    const script = unwrapExpression(propertyValue(head, "script"), TYPE_AND_PARENS);
    if (script?.type === "ArrayExpression") {
      for (const element of script.elements) {
        const value = boundValue(
          propertyValue(objectExpression(element, bindings), "innerHTML"),
          bindings,
        );
        const path = inlinedFilePath(value, readFileNames);
        if (path) files.inlinedScripts.add(resolve(dirname(config), path));
      }
    }
  }
  ctx.cache.set(key, files);
  return files;
}

function boundValue(
  node: Node | null | undefined,
  bindings: ReadonlyMap<string, TopLevelBinding>,
): Node | null | undefined {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  return value?.type === "Identifier"
    ? unwrapExpression(bindings.get(value.name), TYPE_AND_PARENS)
    : value;
}

function localPluginPath(path: string, root: string, srcDir: string): string | undefined {
  if (isAbsolute(path)) return resolve(path);
  if (/^(~~|@@)\//.test(path)) return resolve(root, path.slice(3));
  if (/^[~@]\//.test(path)) return resolve(srcDir, path.slice(2));
  if (/^\.{1,2}\//.test(path)) return resolve(root, path);
}

function inlinedFilePath(
  node: Node | null | undefined,
  readers: ReadonlySet<string>,
): string | undefined {
  let value = unwrapExpression(node, TYPE_AND_PARENS);
  while (
    value?.type === "CallExpression" &&
    value.callee.type === "MemberExpression" &&
    !value.callee.computed &&
    ["replace", "replaceAll"].includes(value.callee.property.name)
  ) {
    value = unwrapExpression(value.callee.object, TYPE_AND_PARENS);
  }
  if (
    value?.type !== "CallExpression" ||
    value.callee.type !== "Identifier" ||
    !readers.has(value.callee.name)
  )
    return;
  const url = value.arguments.at(0);
  if (
    url?.type !== "NewExpression" ||
    url.callee.type !== "Identifier" ||
    url.callee.name !== "URL"
  )
    return;
  const path = url.arguments.at(0);
  const base = url.arguments.at(1);
  if (
    path?.type === "Literal" &&
    typeof path.value === "string" &&
    !/^(?:\/|\w+:)/.test(path.value) &&
    base?.type === "MemberExpression" &&
    !base.computed &&
    base.property.name === "url" &&
    base.object.type === "MetaProperty" &&
    base.object.meta.name === "import" &&
    base.object.property.name === "meta"
  )
    return path.value;
}
