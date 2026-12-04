import type { RuleFileSystem } from "../../../../core/primitives.js";
import type { Expression } from "oxc-parser";
import { join, relative, resolve } from "pathe";
import { defaultExportOf, literalValueOf, propertyName, type Node } from "../../../../core/ast.js";
import { parseScriptSync } from "../../../../core/internal/script.js";
import { createRule, toPosixPath } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import {
  // oxlint-disable-next-line no-restricted-imports -- compares config mtimes, so the Rule declares cacheScope "none".
  isNuxtManifestConfigurationCurrent,
} from "../../../../core/internal/runtime-graph.js";
import { autoRegisteredNuxtLayers } from "../../../../core/internal/nuxt-config.js";
import { unguardedSensitiveHandlers } from "./no-route-middleware-api-security/handlers.js";

export const noRouteMiddlewareApiSecurity = createRule({
  meta: {
    id: "nuxt/middleware/no-route-middleware-api-security",
    title: "Route middleware does not secure API routes",
    category: "middleware",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/directory-structure/app/middleware#when-middleware-runs",
    execution: "manifest",
    cacheScope: "none",
    requires: { nuxt: true, crossFile: true },
  },
  create(ctx) {
    return {
      onProjectEnd() {
        const nuxt = ctx.project.nuxt;
        if (!nuxt) return;
        const middlewareFiles = new Set<string>();
        const configurationCurrent = nuxt.manifest?.hasManifest
          ? nuxt.manifest.isCurrent ||
            isNuxtManifestConfigurationCurrent(ctx.project.root, nuxt.manifestPath)
          : false;
        const rootConfig = configurationCurrent
          ? undefined
          : rootMiddlewareConfiguration(ctx.fs, ctx.project.root);
        if (rootConfig === null) {
          ctx.project.evidenceGaps = [
            ...(ctx.project.evidenceGaps ?? []),
            {
              source: "vite-doctor/nuxt-middleware-api-security",
              message:
                "Nuxt middleware or server directories cannot be resolved from configuration. Generate the Doctor manifest before reviewing server authorization.",
              files: [".nuxt/doctor.manifest.json"],
            },
          ];
          return;
        }
        const rootAppDir = rootConfig ? resolve(ctx.project.root, rootConfig.srcDir) : nuxt.appDir;
        const rootMiddlewareDir = rootConfig
          ? resolve(rootAppDir, rootConfig.middleware)
          : undefined;
        const layers = configurationCurrent
          ? nuxt.layers
          : autoRegisteredNuxtLayers(ctx.project.root, ctx.fs).map((name) => {
              const root = resolve(ctx.project.root, "layers", name);
              const config = rootMiddlewareConfiguration(ctx.fs, root);
              return config === null
                ? null
                : {
                    root,
                    srcDir: resolve(root, config.srcDir),
                    appMiddlewareDir: resolve(root, config.srcDir, config.middleware),
                    priority: 0,
                  };
            });
        if (layers.some((layer) => layer === null)) {
          ctx.project.evidenceGaps = [
            ...(ctx.project.evidenceGaps ?? []),
            {
              source: "vite-doctor/nuxt-middleware-api-security",
              message: "Nuxt layer directories cannot be resolved without a Doctor manifest.",
              files: [".nuxt/doctor.manifest.json"],
            },
          ];
          return;
        }
        for (const layer of [
          {
            root: ctx.project.root,
            srcDir: rootAppDir,
            appMiddlewareDir: rootMiddlewareDir,
            priority: -1,
          },
          ...layers.filter((layer) => layer !== null),
        ]) {
          const appDir =
            layer.srcDir ??
            (resolve(ctx.project.root, layer.root) === ctx.project.root
              ? rootAppDir
              : resolve(ctx.project.root, layer.root, "app"));
          const directory = resolve(
            ctx.project.root,
            layer.appMiddlewareDir ?? resolve(ctx.project.root, appDir, "middleware"),
          );
          for (const entry of ctx.fs.readDirRecursive(directory) ?? []) {
            const file = resolve(directory, entry);
            if (/\.[cm]?[jt]s$/.test(file) && ctx.fs.stat(file)?.isFile())
              middlewareFiles.add(file);
          }
        }
        if (
          ![...middlewareFiles].some((file) =>
            isAuthLikeMiddleware(
              toPosixPath(relative(ctx.project.root, file)),
              ctx.fs.readText(file) ?? "",
            ),
          )
        )
          return;
        const unguarded = unguardedSensitiveHandlers(ctx, configurationCurrent);
        for (const file of unguarded) {
          const text = ctx.fs.readText(file) ?? "";
          ctx.report(
            diagnostics.NUXT0037({
              why: `Route middleware only protects app navigation. This auth-sensitive server handler has no visible server guard: ${toPosixPath(relative(ctx.project.root, file))}.`,
              fix: 'Await a server guard with the event at the top of the handler, or protect it with server middleware. If the handler already calls an app guard Doctor cannot follow, list it in this rule\'s guards option: ["warn", { guards: ["requireAdmin"] }]. If the route is public on purpose, start a comment line in the handler file with nuxt-doctor: public-route -- <reason>.',
            }),
            {
              ruleId: "nuxt/middleware/no-route-middleware-api-security",
              severity: "warn",
              category: "middleware",
              file,
              range: ctx.helpers.rangeFromOffsets(file, text, 0, Math.max(1, text.length)),
              related: [{ file, message: "No visible server auth guard" }],
              confidence: "heuristic-medium",
              evidence: [
                {
                  kind: "facts",
                  summary: "Auth-sensitive handler lacks a recognized local auth guard.",
                  file,
                },
              ],
            },
          );
        }
      },
    };
  },
});

function isAuthLikeMiddleware(relativePath: string, text: string): boolean {
  const name = relativePath.split("/").pop() ?? "";
  if (!/auth|admin|protect|private|secure|session|login/i.test(name)) return false;
  if (/guest/i.test(name)) return false;
  return /defineNuxtRouteMiddleware|useUserSession|loggedIn|navigateTo|to\.meta|auth|session/i.test(
    text,
  );
}

export function rootMiddlewareConfiguration(
  fs: RuleFileSystem,
  root: string,
): { srcDir: string; middleware: string; customServerRegistration: boolean } | null {
  const config = ["ts", "js", "mjs", "cjs", "mts", "cts"]
    .map((extension) => join(root, `nuxt.config.${extension}`))
    .find((file) => fs.exists(file));
  const parsed = config ? parseScriptSync(config, fs.readText(config) ?? "") : undefined;
  if (parsed?.errors.length) return null;
  const value = parsed ? defaultExportOf(parsed.program) : undefined;
  const options = value?.type === "CallExpression" ? value.arguments.at(0) : value;
  if (config && options?.type !== "ObjectExpression") return null;
  const srcDir = configProperty(options, "srcDir");
  const directory = configProperty(options, "dir");
  const middleware = configProperty(directory, "middleware");
  const nitro = configProperty(options, "nitro");
  const srcDirValue = literalValueOf(srcDir);
  const middlewareValue = literalValueOf(middleware);
  if (
    configProperty(options, "serverDir") ||
    configProperty(options, "extends") ||
    (srcDir && typeof srcDirValue !== "string") ||
    (directory && directory.type !== "ObjectExpression") ||
    (middleware && typeof middlewareValue !== "string")
  )
    return null;
  const middlewareName = typeof middlewareValue === "string" ? middlewareValue : "middleware";
  return {
    srcDir:
      typeof srcDirValue === "string"
        ? srcDirValue
        : defaultSourceDirectory(fs, root, middlewareName),
    middleware: middlewareName,
    customServerRegistration: Boolean(
      (nitro &&
        (nitro.type !== "ObjectExpression" ||
          nitro.properties.some(
            (entry) =>
              entry.type !== "Property" ||
              entry.computed ||
              ["handlers", "scanDirs", "routes"].includes(propertyName(entry) ?? ""),
          ))) ||
      configProperty(options, "serverHandlers") ||
      configProperty(options, "devServerHandlers"),
    ),
  };
}

// The value of the first non-computed property `name` in an object literal config.
function configProperty(object: Node | null | undefined, name: string): Expression | undefined {
  if (object?.type !== "ObjectExpression") return undefined;
  for (const entry of object.properties)
    if (entry.type === "Property" && !entry.computed && propertyName(entry) === name)
      return entry.value;
  return undefined;
}

function defaultSourceDirectory(fs: RuleFileSystem, root: string, middleware: string): string {
  const app = join(root, "app");
  if (!fs.exists(app)) return ".";
  const contents = (fs.readDir(app) ?? [])
    .map((entry) => entry.name)
    .filter(
      (entry) => entry !== "spa-loading-template.html" && !entry.startsWith("router.options"),
    );
  if (
    contents.length === 0 &&
    ["app.vue", "App.vue", "assets", "layouts", middleware, "pages", "plugins"].some((entry) =>
      fs.exists(join(root, entry)),
    )
  )
    return ".";
  return "app";
}
