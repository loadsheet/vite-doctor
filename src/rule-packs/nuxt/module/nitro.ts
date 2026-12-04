import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { posix } from "node:path";
import { createIsIgnored } from "nuxt/kit";
import type { Nuxt } from "nuxt/schema";
import type { Expression } from "oxc-parser";
import { isAbsolute, join, normalize, resolve } from "pathe";
import { resolveAlias as resolveNitroAlias } from "pathe/utils";
import type { Import } from "unimport";
import type { NuxtDoctorManifest } from "../../../core/index.js";
import {
  captureNitroAutoImportScan,
  loadNitroScanner,
  resolveNitroScanner,
} from "../../../core/internal/nitro-auto-import-scan.js";
import { resolveRuntimeGraph } from "../../../core/internal/runtime-graph.js";
import { langFromFile, parseScriptSync } from "../../../core/internal/script.js";
import { isRecord, sha256 } from "../../../core/internal/utils.js";
import { normalizeAutoImports } from "./auto-imports.js";
import type {
  NitroAutoImportEvidence,
  NitroInstanceView,
  NitroOptions,
  NitroUnimport,
  NuxtDoctorEvidence,
  PatternList,
} from "./evidence.js";
import { toArray } from "./shared.js";

// `unimport` is Nitro 2's auto-import context; Nitro 3 has none.
function isNitroUnimport(value: unknown): value is NitroUnimport {
  return isRecord(value);
}

export async function captureNitroAutoImports(
  nitro: NitroInstanceView,
  nuxt: Nuxt,
): Promise<NitroAutoImportEvidence> {
  const root = nuxt.options.rootDir;
  const imports = nitro.options.imports || undefined;
  const unimport = isNitroUnimport(nitro.unimport) ? nitro.unimport : undefined;
  const enabled = imports !== undefined && imports.autoImport !== false;
  const evidence: NitroAutoImportEvidence = {
    nitroAutoImportEnabled: enabled,
    nitroAliases: nitro.options.alias,
    nitroAutoImportCustomResolver: typeof imports?.resolveId === "function",
  };
  // Nitro 3 has no unimport context. Nuxt's Nitro 3 server builder scans and injects server
  // auto-imports itself and publishes the resolved list on `nuxt.serverBuild`.
  // Nuxt types `serverBuild` as always present, but a Nuxt without a server builder has none.
  const serverBuild = nuxt.serverBuild as Nuxt["serverBuild"] | undefined;
  const serverBuildImports = unimport ? undefined : serverBuild?.imports;
  if (!imports || !enabled || !(unimport?.getImportMap || typeof serverBuildImports === "function"))
    return evidence;

  const map: Map<string, Import> = unimport?.getImportMap
    ? await unimport.getImportMap()
    : new Map(
        (await serverBuildImports?.())
          ?.filter((entry) => !entry.type)
          .map((entry) => [entry.as ?? entry.name, entry]),
      );
  evidence.nitroAutoImports = normalizeAutoImports([...map.values()]).map((entry) => ({
    ...entry,
    from: resolveNitroAlias(entry.from, nitro.options.alias ?? {}),
  }));
  const nitroPackage = resolveRuntimeGraph(root, "nuxt").packages.nitro?.packageJsonPath;
  const installed = resolveNitroScanner(nitroPackage);
  // Without Nitro's own context there is no version to compare; the scan is kept only when the
  // installed scanner reproduces the server builder's registry.
  if (installed && (!unimport || installed.version === unimport.version)) {
    const isIgnored = unimport ? undefined : createIsIgnored(nuxt);
    evidence.nitroAutoImportScan = await captureNitroAutoImportScan(
      await loadNitroScanner(installed.entry),
      installed.version,
      isIgnored
        ? { ...imports, dirsScanOptions: { fileFilter: (file: string) => !isIgnored(file) } }
        : imports,
      map,
    );
  }

  if (!unimport) {
    // Mirrors the Nitro 3 builder's transform filter: script files, string excludes matched as
    // substrings, and its own bundled output skipped.
    const buildDir = resolve(root, nitro.options.buildDir ?? nuxt.options.buildDir);
    evidence.nitroAutoImportTransform = {
      include: [{ source: String.raw`\.[cm]?[jt]sx?$`, flags: "" }],
      exclude: [
        ...(Array.isArray(imports.exclude) ? imports.exclude : []).map((pattern) =>
          typeof pattern === "string"
            ? { source: escapeRegExp(pattern), flags: "" }
            : { source: pattern.source, flags: pattern.flags },
        ),
        ...["vite/services", "dist/server"].map((dir) => ({
          source: `^${escapeRegExp(join(buildDir, dir))}/`,
          flags: "",
        })),
      ],
      commentsDisable: ["@unimport-disable", "@imports-disable"],
    };
    return evidence;
  }

  const serialize = (value: PatternList | null | undefined) =>
    (Array.isArray(value) ? value : value == null ? [] : [value]).map((pattern) => {
      if (typeof pattern !== "string") return { source: pattern.source, flags: pattern.flags };
      const glob = pattern.replaceAll("\\", "/");
      if (isAbsolute(glob) || glob.startsWith("**")) return { glob };
      const base = normalize(process.cwd()).replace(/[-^$*+?.()|[\]{}]/g, "\\$&");
      return { glob: posix.join(base, glob) };
    });
  const include = serialize(imports.include);
  evidence.nitroAutoImportTransform = {
    include: include.length
      ? include
      : serialize([/\.[jt]sx?$/, /\.vue$/, /\.vue\?vue/, /\.svelte$/]),
    exclude: serialize(imports.exclude ?? [/[\\/]node_modules[\\/]/, /[\\/]\.git[\\/]/]),
    commentsDisable: imports.commentsDisable ?? ["@unimport-disable", "@imports-disable"],
  };
  return evidence;
}

function escapeRegExp(value: string) {
  return value.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
}

export function createNitroRegistrationResolver(rootDir: string) {
  const nitro = resolveRuntimeGraph(rootDir, "nuxt").packages.nitro;
  let resolveLocal:
    | ((path: string, options: { extensions: string[]; preserveSymlinks: boolean }) => string)
    | undefined;
  if (nitro?.version?.startsWith("2.") && nitro.packageJsonPath) {
    try {
      const require = createRequire(nitro.packageJsonPath);
      const requireFromNodeResolve = createRequire(require.resolve("@rollup/plugin-node-resolve"));
      resolveLocal = requireFromNodeResolve("resolve").sync;
    } catch {
      // Nitro's node-resolve is not installed where expected: fall back to the file check below.
    }
  }
  return (path: string): string | undefined => {
    if (!isAbsolute(path)) return;
    try {
      if (resolveLocal) {
        return normalize(
          resolveLocal(path, {
            extensions: [".ts", ".mjs", ".js", ".json", ".node", ".tsx", ".jsx"],
            preserveSymlinks: false,
          }),
        );
      }
      if (statSync(path, { throwIfNoEntry: false })?.isFile()) return path;
    } catch {
      return;
    }
  };
}

type NitroRollupModuleInfo = {
  dynamicallyImportedIds: readonly string[];
  isIncluded: boolean | null;
  meta: Record<string, unknown>;
};

export function nitroTaskEvidencePlugin(evidence: NuxtDoctorEvidence) {
  const taskRegistryId = "\0virtual:#nitro-internal-virtual/tasks";
  const sourceHashKey = "doctor:nitro-task-source-hash";
  return {
    name: "doctor:nitro-task-evidence",
    transform: {
      order: "pre" as const,
      handler(source: string, id: string) {
        if (isAbsolute(id) && !id.includes("\0")) {
          return { meta: { [sourceHashKey]: sha256(source) } };
        }
      },
    },
    generateBundle(this: { getModuleInfo(id: string): NitroRollupModuleInfo | null }) {
      const taskRegistry = this.getModuleInfo(taskRegistryId);
      const files = new Set<string>();
      for (const id of taskRegistry?.isIncluded ? taskRegistry.dynamicallyImportedIds : []) {
        if (!isAbsolute(id) || id.includes("\0")) continue;
        const module = this.getModuleInfo(id);
        const hash = module?.meta[sourceHashKey];
        if (!module?.isIncluded || typeof hash !== "string") continue;
        try {
          const source = readFileSync(id, "utf8").replace(/^\uFEFF/, "");
          if (sha256(source) === hash) files.add(normalize(id));
        } catch {
          continue;
        }
      }
      evidence.nitroTaskHandlers = [...files].sort();
    },
  };
}

export function nitroPluginEvidence(
  evidence: NuxtDoctorEvidence,
  options: NitroOptions,
  rootDir: string,
): Pick<
  NuxtDoctorManifest,
  "nitroPlugins" | "nitroVirtualPluginMounts" | "nitroRegistrationResolutionIncomplete"
> {
  let incomplete = evidence.nitroHandlerResolutionIncomplete;
  const files: string[] = [];
  const assessments: NonNullable<NuxtDoctorManifest["nitroVirtualPluginMounts"]> =
    Object.create(null);
  const virtual = options.virtual ?? {};
  const entries = Object.entries(virtual);
  const nitro2 =
    entries.length > 0 &&
    resolveRuntimeGraph(rootDir, "nuxt").packages.nitro?.version?.startsWith("2.");
  const resolved = new Map<string, unknown>();
  if (nitro2) {
    for (const [id, source] of entries) {
      resolved.set(id, source);
      resolved.set(resolve(id), source);
    }
  }
  for (const id of toArray(options.plugins)) {
    const key = Object.hasOwn(virtual, id)
      ? id
      : nitro2
        ? resolve("#nitro-internal-virtual", id)
        : undefined;
    if (key !== undefined && (nitro2 ? resolved.has(key) : Object.hasOwn(virtual, key))) {
      assessments[id] = assessVirtualPlugin(id, nitro2 ? resolved.get(key) : virtual[key]);
    } else {
      const path = resolveNitroAlias(id, options.alias ?? {});
      const file = evidence.resolveNitroRegistration?.(path);
      if (!file && isAbsolute(path)) incomplete = true;
      files.push(file ?? resolve(rootDir, id));
    }
  }
  return {
    nitroPlugins: files,
    nitroRegistrationResolutionIncomplete: incomplete || undefined,
    nitroVirtualPluginMounts: Object.keys(assessments).length ? assessments : undefined,
  };
}

function assessVirtualPlugin(id: string, source: unknown): "no-mounts" | "unknown" {
  if (typeof source !== "string") return "unknown";
  try {
    const { program, errors } = parseScriptSync(id, source, {
      lang: langFromFile(id),
      sourceType: "module",
    });
    if (errors.length) return "unknown";
    let hasPlugin = false;
    for (const statement of program.body) {
      if (statement.type === "EmptyStatement") continue;
      if (statement.type === "ExportDefaultDeclaration") {
        const plugin = statement.declaration;
        if (
          (plugin.type !== "FunctionDeclaration" &&
            plugin.type !== "ArrowFunctionExpression" &&
            plugin.type !== "FunctionExpression") ||
          plugin.params.length ||
          plugin.body?.type !== "BlockStatement" ||
          plugin.body.body.length
        )
          return "unknown";
        hasPlugin = true;
        continue;
      }
      if (statement.type !== "ExpressionStatement") return "unknown";
      const assignment = statement.expression;
      if (assignment.type !== "AssignmentExpression" || assignment.operator !== "=")
        return "unknown";
      const { left, right } = assignment;
      if (
        left.type !== "MemberExpression" ||
        left.object.type !== "Identifier" ||
        left.object.name !== "globalThis" ||
        (left.computed && !isStaticVirtualPluginKey(left.property))
      )
        return "unknown";
      if (right.type !== "Identifier" || right.name !== "undefined") {
        JSON.parse(source.slice(right.start, right.end));
      }
    }
    return hasPlugin ? "no-mounts" : "unknown";
  } catch {
    return "unknown";
  }
}

function isStaticVirtualPluginKey(key: Expression): boolean {
  if (key.type === "Literal") return typeof key.value === "string";
  if (key.type !== "CallExpression" || key.optional || key.arguments.length !== 1) return false;
  const {
    callee,
    arguments: [name],
  } = key;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    !callee.optional &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Symbol" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "for" &&
    name.type === "Literal" &&
    typeof name.value === "string"
  );
}
