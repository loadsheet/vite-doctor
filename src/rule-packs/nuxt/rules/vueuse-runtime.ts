import { join, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { parseScript } from "../../../core/internal/script.js";
import type { AnyNode } from "../../../core/rule-authoring.js";
import { isRuntimeAppFile, nuxtAppSources } from "./nuxt/file-classification.js";
import {
  exportedConfigObject,
  objectExpression,
  propertyValue,
  topLevelBindings,
  unwrap,
} from "./nuxt/nuxt-config-ast.js";

const configNames = ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs", "nuxt.config.mts"];

export function isVueUseRuntimeFile(ctx: RuleContext): boolean {
  if (!isRuntimeAppFile(ctx)) return false;
  const file = ctx.file.path;
  const key = `vueuse:runtime:${file}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;

  const runtime =
    !isReactJsx(ctx) &&
    !nuxtAppSources(ctx).some(
      ({ root }) => file.startsWith(`${root}/`) && inlinedHeadScripts(ctx, root).has(file),
    );
  ctx.cache.set(key, runtime);
  return runtime;
}

function isReactJsx(ctx: RuleContext): boolean {
  if (!/\.[jt]sx$/.test(ctx.file.path)) return false;
  const program: AnyNode = ctx.file.scriptAst;
  return (program?.body ?? []).some(
    (node: AnyNode) =>
      node.type === "ImportDeclaration" &&
      node.importKind !== "type" &&
      ["react", "react-dom", "react/jsx-runtime"].includes(node.source?.value),
  );
}

function inlinedHeadScripts(ctx: RuleContext, root: string): ReadonlySet<string> {
  const key = `vueuse:inlined-head-scripts:${root}`;
  const cached = ctx.cache.get<ReadonlySet<string>>(key);
  if (cached) return cached;

  const files = new Set<string>();
  const config = configNames.map((name) => join(root, name)).find((path) => ctx.fs.exists(path));
  const source = config && ctx.fs.readText(config);
  const program: AnyNode = config && source ? parseScript(config, source) : null;
  if (program) {
    const readFileNames = new Set<string>();
    for (const statement of program.body) {
      if (
        statement.type !== "ImportDeclaration" ||
        !["node:fs", "fs"].includes(statement.source.value)
      )
        continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier" && specifier.imported.name === "readFileSync")
          readFileNames.add(specifier.local.name);
      }
    }

    const bindings = topLevelBindings(program);
    const app = objectExpression(
      propertyValue(exportedConfigObject(program, bindings), "app"),
      bindings,
    );
    const head = objectExpression(propertyValue(app, "head"), bindings);
    const script = unwrap(propertyValue(head, "script"));
    if (script?.type === "ArrayExpression") {
      for (const element of script.elements) {
        const inner = unwrap(propertyValue(objectExpression(element, bindings), "innerHTML"));
        const value = inner?.type === "Identifier" ? bindings.get(inner.name) : inner;
        const path = inlinedFilePath(value, readFileNames);
        if (path) files.add(resolve(root, path));
      }
    }
  }
  ctx.cache.set(key, files);
  return files;
}

function inlinedFilePath(node: AnyNode, readers: ReadonlySet<string>): string | undefined {
  let value = unwrap(node);
  while (
    value?.type === "CallExpression" &&
    value.callee.type === "MemberExpression" &&
    !value.callee.computed &&
    ["replace", "replaceAll"].includes(value.callee.property.name)
  ) {
    value = unwrap(value.callee.object);
  }
  if (value?.type !== "CallExpression" || !readers.has(value.callee.name)) return;
  const url = value.arguments[0];
  if (url?.type !== "NewExpression" || url.callee.name !== "URL") return;
  const [path, base] = url.arguments;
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
