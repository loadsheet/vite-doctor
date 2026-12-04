import { existsSync } from "node:fs";
import {
  getLayerDirectories,
  resolveAlias,
  resolveFiles,
  resolveIgnorePatterns,
  resolvePath,
} from "nuxt/kit";
import type { ComponentsOptions, Nuxt, NuxtApp } from "nuxt/schema";
import { isAbsolute, relative, resolve } from "pathe";
import { nuxtAppInputSignature } from "../../../core/internal/nuxt-app-inputs.js";
import { nuxtIgnoreFileHash } from "../../../core/internal/nuxt-inventory.js";
import type {
  NuxtAppInventoryInputs,
  NuxtAppRegistrationDirectory,
} from "../../../core/primitives.js";
import type { NuxtDoctorEvidence } from "./evidence.js";
import { flattenPages } from "./pages.js";

export async function appRegistration(
  nuxt: Nuxt,
  componentDirs: ComponentsOptions["dirs"],
): Promise<Pick<NuxtDoctorEvidence, "appRegistration" | "appRegistrationIgnore">> {
  // Nuxt types `apps.default` as always present, but a build without an app has none.
  const app = nuxt.apps.default as NuxtApp | undefined;
  if (!app) return {};
  const { rootDir, srcDir, alias, extensions, pages } = nuxt.options;
  const layers = getLayerDirectories(nuxt);
  const patterns = (prefix: string, exts = extensions) =>
    exts.map((ext) => `${prefix}.${ext.replace(/^\./, "")}`);
  const pageOptions = typeof pages === "object" ? pages : undefined;
  const files = (paths: Array<string | undefined>, base = rootDir) =>
    paths.flatMap((path) => (path ? [resolve(base, path)] : []));
  const snapshot = async (
    directories: NuxtAppRegistrationDirectory[],
    paths: string[],
    moduleInputs?: NuxtAppInventoryInputs,
  ) => {
    try {
      return {
        directories: await Promise.all(
          directories.map(async (dir) => ({
            ...dir,
            entries: (await resolveFiles(dir.path, dir.patterns, { ignore: dir.ignore }))
              .map((file) => relative(dir.path, file))
              .sort(),
          })),
        ),
        files: [...new Set(paths.filter((file) => existsSync(file)))].sort(),
        ...(moduleInputs && { moduleInputs }),
      };
    } catch {
      return undefined;
    }
  };
  const appRegistrationIgnore = {
    patterns: resolveIgnorePatterns(),
    layerRoots: layers.map(({ root }) => root).sort((left, right) => right.length - left.length),
    options: nuxt.options.ignoreOptions,
    fileHash: nuxtIgnoreFileHash(rootDir),
  };
  const appRegistration = {
    components: Array.isArray(app.components)
      ? await snapshot(
          componentDirs.flatMap((entry) => {
            const dir = typeof entry === "string" ? { path: entry } : entry;
            if (!dir.path) return [];
            return [
              {
                path: resolve(srcDir, resolveAlias(dir.path, alias)),
                patterns: dir.pattern ? [dir.pattern].flat() : patterns("**/*", dir.extensions),
                ignore: [
                  "**/*{M,.m,-m}ixin.{js,ts,jsx,tsx}",
                  "**/*.d.{ts,mts,cts,vue.ts,vue.mts,vue.cts}",
                  ...(dir.ignore ?? []),
                ],
              },
            ];
          }),
          files(
            app.components.map(({ filePath }) => filePath),
            srcDir,
          ),
          await componentRegistrationModuleInputs(nuxt, layers),
        )
      : undefined,
    pages: await snapshot(
      layers.map(({ appPages }) => ({
        path: appPages,
        patterns: pageOptions?.pattern ? [pageOptions.pattern].flat() : patterns("**/*"),
      })),
      files(flattenPages(app.pages ?? []).map(({ file }) => file)),
    ),
    plugins: Array.isArray(app.plugins)
      ? await snapshot(
          layers.map(({ appPlugins }) => ({
            path: appPlugins,
            patterns: [...patterns("*"), ...patterns("*/index")],
          })),
          files(app.plugins.map(({ src }) => src)),
        )
      : undefined,
    middleware: Array.isArray(app.middleware)
      ? await snapshot(
          layers.map(({ appMiddleware }) => ({
            path: appMiddleware,
            patterns: [...patterns("*"), ...patterns("*/index")],
          })),
          files(app.middleware.map(({ path }) => path)),
        )
      : undefined,
  };
  return { appRegistration, appRegistrationIgnore };
}

async function componentRegistrationModuleInputs(
  nuxt: Nuxt,
  layers: ReturnType<typeof getLayerDirectories>,
): Promise<NuxtAppInventoryInputs | undefined> {
  const { rootDir }: Pick<Nuxt["options"], "rootDir"> = nuxt.options;
  // Nuxt types `_installedModules` as always present, but a host that has not installed modules yet has none.
  const _installedModules = nuxt.options._installedModules as
    | Nuxt["options"]["_installedModules"]
    | undefined;
  if (!_installedModules) return;
  const files = [];
  for (const { entryPath } of _installedModules) {
    if (!entryPath || (!isAbsolute(entryPath) && !entryPath.startsWith("."))) continue;
    const file = await resolvePath(entryPath, { cwd: rootDir }).catch(() => undefined);
    if (!file || !existsSync(file)) return;
    files.push(file);
  }
  const inputs = {
    directories: layers.map(({ modules }) => ({ directory: modules, patterns: ["**/*"] })),
    files: [...new Set(files)].sort(),
    ignore: { patterns: [], roots: [] },
  };
  const signature = nuxtAppInputSignature(rootDir, inputs);
  if (signature) return { ...inputs, signature };
}
