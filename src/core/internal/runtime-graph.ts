import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "pathe";
import { valid } from "semver";
import type { Expression, ObjectExpression } from "oxc-parser";
import { defaultExportOf, unwrapExpression, type Node, type WrapperSet } from "../ast.js";
import { parseScriptResult } from "./script.js";
import { RuleInputs } from "./rule-inputs.js";
import { errorCode, isRecord } from "./utils.js";
import { declaredRuntimes, runtimePackageNames } from "./runtime-packages.js";
import type {
  DoctorFramework,
  NuxtCompatibilityInfo,
  NuxtDoctorManifest,
  RuntimeGraph,
  RuntimePackageInstance,
  RuntimePackageName,
  RuntimeTarget,
  RuleFileSystem,
} from "../primitives.js";

const packageCandidates = runtimePackageNames;

const acceptedIdentities: Record<RuntimePackageName, Set<string>> = {
  nuxt: new Set(["nuxt", "nuxt-nightly"]),
  nitro: new Set(["nitro", "nitropack", "nitro-nightly"]),
  h3: new Set(["h3", "h3-nightly"]),
  vue: new Set(["vue"]),
};

export function resolveRuntimeGraph(
  root: string,
  framework: DoctorFramework,
  rootManifest = join(root, "package.json"),
): RuntimeGraph {
  const packages: RuntimeGraph["packages"] = {};
  const edges: RuntimeGraph["edges"] = [];
  let nuxtH3MayBeShimmed: true | undefined;
  let nuxtServerBuilder: "vite" | undefined;

  if (framework === "nuxt") {
    packages.nuxt = resolveRuntimePackage("nuxt", rootManifest, "project");
    edges.push(edge("project", packages.nuxt));
    const nuxtManifest =
      packages.nuxt.state === "resolved" ? packages.nuxt.packageJsonPath : undefined;
    if (nuxtManifest) {
      const workspaceManifest = join(root, "package.json");
      const selection = selectNuxtNitro(nuxtManifest, rootManifest, workspaceManifest);
      if (selection === "vite") nuxtServerBuilder = selection;
      else packages.nitro = resolveNuxtNitro(nuxtManifest, selection);
      if (selection === 3) nuxtH3MayBeShimmed = true;
    } else {
      packages.nitro = blockedRuntime("nitro", "nuxt", packages.nuxt);
    }
    if (packages.nitro) {
      edges.push(edge("nuxt", packages.nitro));
      packages.h3 =
        packages.nitro.state === "resolved" && packages.nitro.packageJsonPath
          ? resolveRuntimePackage("h3", packages.nitro.packageJsonPath, "nitro")
          : blockedRuntime("h3", "nitro", packages.nitro);
      edges.push(edge("nitro", packages.h3));
    }
    // Under a strict pnpm layout a Nuxt app that does not declare vue can only reach Nuxt's own.
    packages.vue =
      nuxtManifest && packageDeclaration(readPackageManifest(rootManifest), "vue") === undefined
        ? resolveRuntimePackage("vue", nuxtManifest, "nuxt")
        : resolveRuntimePackage("vue", rootManifest, "project");
    edges.push(edge(packages.vue.owner, packages.vue));
  } else if (framework === "nitro") {
    packages.nitro = resolveRuntimePackage("nitro", rootManifest, "project");
    edges.push(edge("project", packages.nitro));
    packages.h3 =
      packages.nitro.state === "resolved" && packages.nitro.packageJsonPath
        ? resolveRuntimePackage("h3", packages.nitro.packageJsonPath, "nitro")
        : blockedRuntime("h3", "nitro", packages.nitro);
    edges.push(edge("nitro", packages.h3));
  } else if (framework === "vue") {
    packages.vue = resolveRuntimePackage("vue", rootManifest, "project");
    edges.push(edge("project", packages.vue));
  }
  const declared = declaredRuntimes(readPackageManifest(rootManifest), rootManifest);
  if (!packages.vue && declared.includes("vue")) {
    packages.vue = resolveRuntimePackage("vue", rootManifest, "project");
    edges.push(edge("project", packages.vue));
  }
  const ownH3 = declared.includes("h3")
    ? resolveRuntimePackage("h3", rootManifest, "project")
    : undefined;
  const directH3 = packages.h3 ? ownH3 : undefined;
  if (ownH3) {
    packages.h3 ??= ownH3;
    edges.push(edge("project", ownH3));
  }
  return {
    packages,
    edges,
    ...(directH3 ? { directH3 } : {}),
    ...(nuxtH3MayBeShimmed ? { nuxtH3MayBeShimmed } : {}),
    ...(nuxtServerBuilder ? { nuxtServerBuilder } : {}),
  };
}

/** nuxt.config sources keyed by layer root, scoped to one Doctor Run. */
export type NuxtConfigCache = Map<string, NuxtConfigSource | null>;

interface NuxtConfigSource {
  file: string;
  text: string;
}

export function resolveNuxtCompatibility(
  root: string,
  graph: RuntimeGraph,
  manifest: NuxtDoctorManifest | null,
  configs: NuxtConfigCache = new Map(),
  manifestCurrent?: boolean,
): NuxtCompatibilityInfo | undefined {
  if (!graph.packages.nuxt) return undefined;
  const config = readNuxtConfig(root, configs);
  const manifestGeneratedAt = manifest?.generatedAt ? Date.parse(manifest.generatedAt) : Number.NaN;
  if (
    Number.isFinite(manifestGeneratedAt) &&
    isSupportedNuxtCompatibility(manifest?.compatibilityVersion) &&
    (manifestCurrent ?? isNuxtManifestCurrent(root, manifest, configs))
  ) {
    return {
      state: "resolved",
      version: manifest.compatibilityVersion,
      provenance: "manifest",
    };
  }

  if (config) {
    const configured = readExportedCompatibilityVersion(config.file, config.text);
    if (configured.state === "resolved") {
      return {
        state: "resolved",
        version: configured.version,
        provenance: "config",
        file: config.file,
      };
    }
    if (configured.state === "unknown") {
      return {
        state: "unknown",
        provenance: "config",
        reason: configured.reason,
        file: config.file,
      };
    }
  }

  const nuxt = graph.packages.nuxt;
  if (nuxt.state !== "resolved" || !nuxt.version) {
    return {
      state: "unknown",
      provenance: "default",
      reason: "Nuxt compatibility defaults require a resolved Nuxt version.",
    };
  }
  return {
    state: "resolved",
    version: Number(nuxt.version.split(".")[0]) >= 5 ? 5 : 4,
    provenance: "default",
  };
}

export function autoRegisteredNuxtLayers(
  root: string,
  fs: RuleFileSystem = new RuleInputs(root).frame().fs,
): string[] {
  const directory = join(root, "layers");
  return (fs.readDir(directory) ?? [])
    .filter(
      (entry) =>
        entry.isDirectory() ||
        (entry.isSymbolicLink() && fs.stat(join(directory, entry.name))?.isDirectory() === true),
    )
    .map((entry) => entry.name)
    .sort();
}

export function nuxtServerInventory(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true })
    .map((entry) => String(entry).replaceAll("\\", "/"))
    .sort();
}

/** A manifest as read from disk: hand-written and older manifests can omit `layers`. */
type StoredNuxtManifest = Omit<NuxtDoctorManifest, "layers"> &
  Partial<Pick<NuxtDoctorManifest, "layers">>;

export function isNuxtManifestCurrent(
  root: string,
  manifest: StoredNuxtManifest | null,
  configs: NuxtConfigCache = new Map(),
) {
  if (!manifest?.generatedAt || !Number.isFinite(Date.parse(manifest.generatedAt))) return false;
  if (!recordsCurrentAutoLayers(root, manifest)) return false;
  if (
    manifest.serverInventory &&
    Object.entries(manifest.serverInventory).some(([directory, entries]) => {
      try {
        return (
          JSON.stringify(entries) !== JSON.stringify(nuxtServerInventory(resolve(root, directory)))
        );
      } catch {
        return true;
      }
    })
  )
    return false;
  if (
    manifest.serverHandlerMtimes &&
    Object.entries(manifest.serverHandlerMtimes).some(([file, modifiedAt]) => {
      try {
        return statSync(resolve(root, file)).mtimeMs !== modifiedAt;
      } catch {
        return true;
      }
    })
  )
    return false;
  const generatedAt = Date.parse(manifest.generatedAt);
  const serverDirectories = new Set([
    resolve(root, "server"),
    ...(manifest.layers ?? []).map((layer) =>
      resolve(root, layer.serverDir ?? join(layer.root, "server")),
    ),
  ]);
  const directoriesUnchanged = (directory: string): boolean => {
    if (!existsSync(directory)) return true;
    try {
      if (Math.floor(statSync(directory).mtimeMs) > generatedAt) return false;
      return readdirSync(directory, { withFileTypes: true }).every(
        (entry) => !entry.isDirectory() || directoriesUnchanged(join(directory, entry.name)),
      );
    } catch {
      return false;
    }
  };
  if (
    manifest.resolvedServerHandlers &&
    !manifest.serverInventory &&
    [...serverDirectories].some((directory) => !directoriesUnchanged(directory))
  )
    return false;
  return isNuxtConfigurationCurrent(root, manifest, configs);
}

export function isNuxtManifestConfigurationCurrent(root: string, manifestPath?: string): boolean {
  if (!manifestPath) return false;
  try {
    // JSON.parse returns any; the Nuxt module wrote this file in the manifest shape.
    const manifest: StoredNuxtManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!manifest.generatedAt || !Number.isFinite(Date.parse(manifest.generatedAt))) return false;
    return (
      recordsCurrentAutoLayers(root, manifest) &&
      isNuxtConfigurationCurrent(root, manifest, new Map())
    );
  } catch {
    return false;
  }
}

/** Whether the manifest lists the layers under `layers/` that Nuxt registers today. */
function recordsCurrentAutoLayers(root: string, manifest: StoredNuxtManifest): boolean {
  const recorded =
    manifest.autoRegisteredLayers ??
    (manifest.layers ?? [])
      .filter((layer) => dirname(resolve(root, layer.root)) === join(root, "layers"))
      .map((layer) => basename(resolve(root, layer.root)))
      .sort();
  return JSON.stringify(recorded) === JSON.stringify(autoRegisteredNuxtLayers(root));
}

function isNuxtConfigurationCurrent(
  root: string,
  manifest: StoredNuxtManifest,
  configs: NuxtConfigCache,
): boolean {
  const entries = [
    { root, nuxtConfigMtimeMs: manifest.nuxtConfigMtimeMs },
    ...(manifest.layers ?? []),
  ];
  return entries.every((entry) => {
    const config = readNuxtConfig(resolve(root, entry.root), configs);
    const modifiedAt = config ? configModifiedTime(config.file) : undefined;
    if (entry.nuxtConfigMtimeMs === null) return !config;
    if (Number.isFinite(entry.nuxtConfigMtimeMs)) return entry.nuxtConfigMtimeMs === modifiedAt;
    return modifiedAt === undefined || Date.parse(manifest.generatedAt ?? "") >= modifiedAt;
  });
}

function isSupportedNuxtCompatibility(value: unknown): value is 4 | 5 {
  return value === 4 || value === 5;
}

export function applyRuntimeTarget(
  graph: RuntimeGraph,
  compatibility: NuxtCompatibilityInfo | undefined,
  target: RuntimeTarget | undefined,
  nuxtRoot?: string,
  configs: NuxtConfigCache = new Map(),
): { graph: RuntimeGraph; compatibility: NuxtCompatibilityInfo | undefined } {
  const installedManifest = graph.packages.nuxt?.packageJsonPath;
  const targetsShimCapableBuilder =
    target?.nuxt &&
    graph.packages.h3?.owner === "nitro" &&
    installedManifest &&
    packageDeclaration(readPackageManifest(installedManifest), nuxtNitroV3Builder) !== undefined;
  if (nuxtRoot && (graph.nuxtH3MayBeShimmed || targetsShimCapableBuilder)) {
    const config = readNuxtConfig(nuxtRoot, configs);
    const legacy = config
      ? readExportedNuxtOption(config.file, config.text, "nitroLegacy")
      : undefined;
    const inheritsConfig =
      (config && readExportedNuxtOption(config.file, config.text, "extends") !== undefined) ||
      autoRegisteredNuxtLayers(nuxtRoot).length > 0;
    const compatibilityVersion = target?.nuxtCompatibility ?? compatibility?.version;
    const compatibilityDefault =
      inheritsConfig || compatibilityVersion === undefined ? undefined : compatibilityVersion < 5;
    const booleanOption = (option: Expression | null | undefined, fallback?: boolean) =>
      option === undefined
        ? fallback
        : option?.type === "Literal" && typeof option.value === "boolean"
          ? option.value
          : undefined;
    const legacyOption = (key: string, fallback = compatibilityDefault) => {
      if (legacy?.type !== "ObjectExpression" || !config) return booleanOption(legacy, fallback);
      const option = readExportedNuxtOption(config.file, config.text, "nitroLegacy", key);
      return booleanOption(option, inheritsConfig ? undefined : true);
    };
    const autoImports = config
      ? readExportedNuxtOption(config.file, config.text, "experimental", "nitroAutoImports")
      : undefined;
    const experimentalImports = booleanOption(autoImports, compatibilityDefault);
    const legacyImportsDefault = inheritsConfig
      ? undefined
      : compatibilityDefault === false || experimentalImports === false
        ? false
        : compatibilityDefault && experimentalImports;
    const legacyImports = legacyOption("imports", legacyImportsDefault);
    graph = {
      ...graph,
      nuxtH3MayBeShimmed: legacyOption("h3") === false ? undefined : true,
      nuxtServerAutoImports:
        experimentalImports === true || legacyImports === true
          ? "enabled"
          : experimentalImports === false && legacyImports === false
            ? "disabled"
            : "unknown",
    };
  }
  if (!target) return { graph, compatibility };
  const packages = { ...graph.packages };
  let directH3 = graph.directH3;
  const upgradesNitro =
    packages.nitro?.owner === "nuxt"
      ? Boolean(target.nuxt && packages.nuxt)
      : !target.nuxt || target.standaloneNitro;
  const upgrade = (current: RuntimePackageInstance, version: string): RuntimePackageInstance => ({
    ...current,
    state: "resolved",
    version,
    provenance: "target",
    identity: "exact",
  });
  if (directH3 && target.h3 && target.h3Owner !== "nitro") {
    if (
      !target.h3Owner ||
      !directH3.version ||
      Number(directH3.version.split(".")[0]) < 2 ||
      directH3.state !== "resolved"
    )
      directH3 = upgrade(directH3, target.h3);
  }
  for (const runtime of ["nuxt", "nitro", "h3", "vue"] as const) {
    const version = target[runtime];
    if (!version) continue;
    const current = packages[runtime];
    if (target.h3Owner) {
      if (!current || (runtime === "nitro" && !upgradesNitro)) continue;
      if (runtime === "h3") {
        if (target.h3Owner !== "both" && current.owner !== target.h3Owner) continue;
        if (current.owner === "nitro" && !upgradesNitro) continue;
        if (
          current.owner === "project" &&
          current.state === "resolved" &&
          Number(current.version?.split(".")[0]) >= 2
        )
          continue;
      }
    }
    packages[runtime] = {
      runtime,
      state: "resolved",
      requestedName: runtime,
      name: runtime,
      version,
      owner: current?.owner ?? targetOwner(runtime),
      provenance: "target",
      identity: "exact",
    };
  }
  return {
    graph: {
      ...graph,
      packages,
      ...(directH3 ? { directH3 } : {}),
      edges: graph.edges.map((item) => ({
        ...item,
        state:
          (item.to === "h3" && item.from === "project" && directH3 ? directH3 : packages[item.to])
            ?.state ?? item.state,
      })),
    },
    compatibility:
      target.nuxtCompatibility === undefined
        ? compatibility
        : {
            state: "resolved",
            version: target.nuxtCompatibility,
            provenance: "target",
          },
  };
}

function resolveRuntimePackage(
  runtime: RuntimePackageName,
  ownerManifest: string,
  owner: RuntimePackageInstance["owner"],
  names = packageCandidates[runtime],
): RuntimePackageInstance {
  const ownerPackage = readPackageManifest(ownerManifest);
  const require = createRequire(ownerManifest);
  let lastReason = `No ${runtime} package is resolvable from ${ownerManifest}.`;
  let danglingLink: RuntimePackageInstance["danglingLink"];
  const declaredCandidates = names.filter(
    (name) => packageDeclaration(ownerPackage, name) !== undefined,
  );
  const candidates = declaredCandidates.length ? declaredCandidates : names;

  for (const requestedName of candidates) {
    const declaration = packageDeclaration(ownerPackage, requestedName);
    try {
      const packageJsonPath = resolvePackageJson(require, requestedName);
      const manifest = readPackageManifest(packageJsonPath);
      const name = typeof manifest?.name === "string" ? manifest.name : undefined;
      const version = typeof manifest?.version === "string" ? manifest.version : undefined;
      const identity = packageIdentity(runtime, requestedName, name);
      if (!name || !version || !valid(version)) {
        return unknownRuntime(runtime, requestedName, owner, declaration, {
          name,
          version,
          packageJsonPath,
          reason: `Resolved ${requestedName} has no valid package name and exact semver version.`,
        });
      }
      if (identity === "unknown") {
        return unknownRuntime(runtime, requestedName, owner, declaration, {
          name,
          version,
          packageJsonPath,
          reason: `Resolved ${requestedName} to unrecognized package identity ${name}.`,
        });
      }
      return {
        runtime,
        state: "resolved",
        requestedName,
        name,
        version,
        packageJsonPath,
        resolvedPath: resolvePackageEntry(require, requestedName),
        owner,
        provenance: "node-resolve",
        declaration,
        identity,
      };
    } catch (error) {
      danglingLink ??=
        declaration === undefined ? undefined : findDanglingLink(ownerManifest, requestedName);
      lastReason = danglingLink
        ? danglingLinkReason(danglingLink)
        : error instanceof Error
          ? error.message
          : String(error);
    }
  }

  const requestedName = packageCandidates[runtime][0];
  return unknownRuntime(
    runtime,
    requestedName,
    owner,
    packageDeclaration(ownerPackage, requestedName),
    {
      reason: lastReason,
      danglingLink,
    },
  );
}

type NuxtNitroSelection = 2 | 3 | "vite" | "uncertain";
const nuxtNitroV3Builder = "@nuxt/nitro-v3-server";

function selectNuxtNitro(
  nuxtManifest: string,
  appManifest: string,
  workspaceManifest: string,
): NuxtNitroSelection {
  if (packageDeclaration(readPackageManifest(nuxtManifest), nuxtNitroV3Builder) === undefined)
    return 2;

  const hasBuilder = (manifest: Record<string, unknown> | null, name: string) =>
    packageDeclaration(manifest, name, ["dependencies", "devDependencies"]) !== undefined;
  const app = readPackageManifest(appManifest);
  const workspace =
    workspaceManifest === appManifest ? null : readPackageManifest(workspaceManifest);
  const defaultMajor = hasBuilder(app, "nitro")
    ? 3
    : hasBuilder(app, "nitropack")
      ? 2
      : hasBuilder(workspace, "nitro") && !hasBuilder(workspace, "nitropack")
        ? 3
        : 2;

  const appRoot = dirname(appManifest);
  const config = findNuxtConfig(appRoot);
  const builder = configOption(config, "server", "builder");
  if (builder?.type === "Literal" && builder.value === "vite") return "vite";
  if (builder !== undefined && !(builder?.type === "Literal" && builder.value === "nitro"))
    return "uncertain";
  const major = configOption(config, "_nitroMajor");
  const selection =
    major === undefined ? defaultMajor : major?.type === "Literal" ? major.value : null;
  if (selection !== 2 && selection !== 3) return "uncertain";
  if (
    selection === 3 &&
    (configOption(config, "extends") !== undefined || autoRegisteredNuxtLayers(appRoot).length)
  )
    return "uncertain";
  return selection;
}

/** Nuxt 4.5 moved its Nitro dependency into @nuxt/nitro-server. */
function resolveNuxtNitro(
  nuxtManifest: string,
  selection: Exclude<NuxtNitroSelection, "vite">,
): RuntimePackageInstance {
  if (selection === "uncertain") {
    return unknownRuntime("nitro", "nitro", "nuxt", undefined, {
      reason: "Doctor could not establish which server builder the effective Nuxt config selects.",
    });
  }
  const nuxt = readPackageManifest(nuxtManifest);
  const usesV3Builder = selection === 3;
  const builder = usesV3Builder ? nuxtNitroV3Builder : "@nuxt/nitro-server";
  const serverDeclaration = packageDeclaration(nuxt, builder);
  if (
    !usesV3Builder &&
    (serverDeclaration === undefined ||
      packageCandidates.nitro.some((name) => packageDeclaration(nuxt, name) !== undefined))
  )
    return resolveRuntimePackage("nitro", nuxtManifest, "nuxt");
  let serverManifest: string;
  try {
    serverManifest = resolvePackageJson(createRequire(nuxtManifest), builder);
  } catch (error) {
    const danglingLink = findDanglingLink(nuxtManifest, builder);
    return unknownRuntime("nitro", builder, "nuxt", serverDeclaration, {
      reason: danglingLink
        ? danglingLinkReason(danglingLink)
        : error instanceof Error
          ? error.message
          : String(error),
      danglingLink,
    });
  }
  return resolveRuntimePackage(
    "nitro",
    serverManifest,
    "nuxt",
    usesV3Builder ? ["nitro"] : undefined,
  );
}

function danglingLinkReason(link: NonNullable<RuntimePackageInstance["danglingLink"]>): string {
  return `${link.path} is a dangling symlink to ${link.target}, which does not exist.`;
}

/** Node skips a broken node_modules link silently, so a deleted install target reads as a missing package. */
function findDanglingLink(
  ownerManifest: string,
  name: string,
): RuntimePackageInstance["danglingLink"] {
  for (let directory = dirname(resolve(ownerManifest)); ; directory = dirname(directory)) {
    const path = join(directory, "node_modules", name);
    let entry: Stats | undefined;
    try {
      entry = lstatSync(path);
    } catch {
      // Nothing installed under this name at this level; look one directory up.
    }
    // The nearest entry is what the package manager installed, so an ancestor link is never blamed.
    if (entry) {
      if (!entry.isSymbolicLink()) return undefined;
      try {
        const target = missingLinkTarget(path);
        return target ? { path, target } : undefined;
      } catch {
        return undefined;
      }
    }
    if (directory === dirname(directory)) return undefined;
  }
}

/** A loop or an unreadable target is not a deleted install, so only ENOENT and ENOTDIR count. */
function missingLinkTarget(link: string): string | undefined {
  const seen = new Set<string>();
  let current = link;
  while (!seen.has(current)) {
    seen.add(current);
    const target = resolve(realpathSync(dirname(current)), readlinkSync(current));
    try {
      if (!lstatSync(target).isSymbolicLink()) return undefined;
    } catch (error) {
      const code = errorCode(error);
      return code === "ENOENT" || code === "ENOTDIR" ? target : undefined;
    }
    current = target;
  }
  return undefined;
}

function resolvePackageJson(require: NodeRequire, name: string): string {
  try {
    return require.resolve(`${name}/package.json`);
  } catch {
    const entry = require.resolve(name);
    let current = dirname(entry);
    while (current !== dirname(current)) {
      const candidate = join(current, "package.json");
      const manifest = readPackageManifest(candidate);
      if (manifest?.name) return candidate;
      current = dirname(current);
    }
    throw new Error(`Could not locate package.json for ${name} from ${entry}.`);
  }
}

function resolvePackageEntry(require: NodeRequire, name: string): string | undefined {
  try {
    return require.resolve(name);
  } catch {
    return undefined;
  }
}

function packageIdentity(
  runtime: RuntimePackageName,
  requestedName: string,
  actualName: string | undefined,
): RuntimePackageInstance["identity"] {
  if (!actualName || !acceptedIdentities[runtime].has(actualName)) return "unknown";
  return actualName === requestedName ? "exact" : "alias";
}

function packageDeclaration(
  manifest: Record<string, unknown> | null,
  name: string,
  keys = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"],
): string | undefined {
  for (const key of keys) {
    const dependencies = manifest?.[key];
    const value = isRecord(dependencies) ? dependencies[name] : undefined;
    if (typeof value === "string") return value;
  }
  return undefined;
}

function unknownRuntime(
  runtime: RuntimePackageName,
  requestedName: string,
  owner: RuntimePackageInstance["owner"],
  declaration: string | undefined,
  details: Partial<RuntimePackageInstance>,
): RuntimePackageInstance {
  return {
    runtime,
    state: "unknown",
    requestedName,
    owner,
    provenance: "node-resolve",
    declaration,
    identity: details.identity ?? "unknown",
    ...details,
  };
}

function blockedRuntime(
  runtime: RuntimePackageName,
  owner: RuntimePackageInstance["owner"],
  ownerInstance: RuntimePackageInstance,
): RuntimePackageInstance {
  return unknownRuntime(runtime, packageCandidates[runtime][0], owner, undefined, {
    reason: `Cannot resolve ${runtime} because the owning ${ownerInstance.runtime} package is unresolved.`,
  });
}

function edge(from: "project" | RuntimePackageName, instance: RuntimePackageInstance) {
  return { from, to: instance.runtime, state: instance.state } as const;
}

function targetOwner(runtime: RuntimePackageName): RuntimePackageInstance["owner"] {
  if (runtime === "nitro") return "nuxt";
  if (runtime === "h3") return "nitro";
  return "project";
}

function readNuxtConfig(root: string, configs: NuxtConfigCache): NuxtConfigSource | null {
  const key = resolve(root);
  let config = configs.get(key);
  if (config === undefined) {
    config = findNuxtConfig(root);
    configs.set(key, config);
  }
  return config;
}

function findNuxtConfig(root: string): NuxtConfigSource | null {
  for (const extension of ["ts", "mts", "js", "mjs", "cjs", "cts"]) {
    const file = join(root, `nuxt.config.${extension}`);
    if (!existsSync(file)) continue;
    try {
      return { file, text: readFileSync(file, "utf8") };
    } catch {
      return null;
    }
  }
  return null;
}

function configModifiedTime(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

type CompatibilityValue =
  | { state: "absent" }
  | { state: "resolved"; version: number }
  | { state: "unknown"; reason: string };

function readExportedCompatibilityVersion(file: string, text: string): CompatibilityValue {
  const program = parseScriptResult(file, text).ast;
  if (!program) {
    return /\bfuture\s*:[\s\S]{0,200}\bcompatibilityVersion\s*:/.test(text)
      ? {
          state: "unknown",
          reason: `Doctor found future.compatibilityVersion in ${file} but could not parse the exported Nuxt config safely.`,
        }
      : { state: "absent" };
  }
  const exported = defaultExportOf(program);
  if (!exported) return { state: "absent" };
  const config = exportedConfigObject(exported);
  if (!config) {
    return {
      state: "unknown",
      reason: `The exported Nuxt config in ${file} is computed, so Doctor cannot prove the effective future.compatibilityVersion.`,
    };
  }

  const future = objectProperty(config, "future");
  if (future.state === "absent") return future;
  if (future.state === "unknown") {
    return {
      state: "unknown",
      reason: `A spread in the exported Nuxt config at ${file} may define or override future.compatibilityVersion.`,
    };
  }
  const futureObject = unwrapExpression(future.value, CONFIG_WRAPPERS);
  if (futureObject.type !== "ObjectExpression") {
    return {
      state: "unknown",
      reason: `Nuxt future in ${file} is computed, so Doctor cannot prove the effective compatibilityVersion.`,
    };
  }
  const compatibility = objectProperty(futureObject, "compatibilityVersion");
  if (compatibility.state === "absent") return compatibility;
  if (compatibility.state === "unknown") {
    return {
      state: "unknown",
      reason: `A spread in Nuxt future at ${file} may define or override compatibilityVersion.`,
    };
  }
  const value = unwrapExpression(compatibility.value, CONFIG_WRAPPERS);
  return value.type === "Literal" && (value.value === 4 || value.value === 5)
    ? { state: "resolved", version: value.value }
    : {
        state: "unknown",
        reason: `Nuxt future.compatibilityVersion in ${file} is not a static 4 or 5 literal.`,
      };
}

/** Returns the boolean `ssr` option that the root's exported Nuxt config sets statically. */
export function readNuxtConfigSsr(root: string, configs: NuxtConfigCache): boolean | undefined {
  const ssr = readNuxtConfigHydrationSsr(root, configs, false);
  return ssr ?? undefined;
}

/** `null` means config may override the default but Doctor cannot prove its value. */
export function readNuxtConfigHydrationSsr(
  root: string,
  configs: NuxtConfigCache,
  strict = true,
): boolean | null | undefined {
  const config = readNuxtConfig(root, configs);
  if (!config) return undefined;
  const options = exportedConfig(config);
  if (!options) return null;
  if (
    strict &&
    (options.properties.some((property) => property.type === "Property" && property.computed) ||
      ["extends", ...NUXT_ENVIRONMENT_OVERRIDES].some(
        (key) => objectProperty(options, key).state !== "absent",
      ))
  )
    return null;
  const ssr = objectProperty(options, "ssr");
  if (ssr.state === "absent") return undefined;
  if (ssr.state === "unknown") return null;
  const value = unwrapExpression(ssr.value, CONFIG_WRAPPERS);
  return value.type === "Literal" && typeof value.value === "boolean" ? value.value : null;
}

/**
 * `experimental.granularCachedData` as the root's exported Nuxt config sets it statically: unset
 * when the config leaves it to Nuxt's default, `null` when the config could set it in a way Doctor
 * cannot read.
 */
export function readNuxtConfigGranularCachedData(
  root: string,
  configs: NuxtConfigCache,
): { enabled: boolean; source: "config" } | null | undefined {
  const config = readNuxtConfig(root, configs);
  return config ? readExportedGranularCachedData(config.file, config.text) : undefined;
}

export function readNuxtConfigExperimentalBoolean(
  root: string,
  configs: NuxtConfigCache,
  option: string,
): boolean | null | undefined {
  const config = readNuxtConfig(root, configs);
  if (!config) return undefined;
  const value = readExportedExperimentalOption(config.file, config.text, option);
  if (value === undefined) return undefined;
  return value?.type === "Literal" && typeof value.value === "boolean" ? value.value : null;
}

export function readNuxtConfigImportResolver(
  root: string,
  configs: NuxtConfigCache,
): "configured" | "possible" | undefined {
  const config = readNuxtConfig(root, configs);
  const resolver = configOption(config, "imports", "resolveId");
  if (resolver && resolver.type !== "Literal") return "configured";
  if (autoRegisteredNuxtLayers(root).length) return "possible";
  const modules = new RuleInputs(root).frame().fs.readDir(join(root, "modules"));
  if (modules?.some((entry) => entry.isDirectory() || /\.[cm]?[jt]s$/.test(entry.name)))
    return "possible";
  if (!config) return undefined;
  const mayLoadEntries = (value: Expression | null | undefined) =>
    value !== undefined && !(value?.type === "ArrayExpression" && !value.elements.length);
  const hooks = configOption(config, "hooks");
  if (
    mayLoadEntries(configOption(config, "extends")) ||
    mayLoadEntries(configOption(config, "modules")) ||
    mayLoadEntries(configOption(config, "_modules")) ||
    (hooks !== undefined && !(hooks?.type === "ObjectExpression" && !hooks.properties.length)) ||
    resolver !== undefined
  )
    return "possible";
}

const NUXT_ENVIRONMENT_OVERRIDES = ["$development", "$production", "$test", "$env"];

export function nuxtConfigMayRegisterAutoImport(
  root: string,
  configs: NuxtConfigCache,
  name: string,
): boolean {
  const config = readNuxtConfig(root, configs);
  if (!config) return false;
  const imports = readExportedNuxtOption(config.file, config.text, "imports", "imports");
  if (imports === undefined) return false;
  if (imports?.type !== "ArrayExpression") return true;
  return imports.elements.some((element) => {
    if (!element) return false;
    const entry =
      element.type === "SpreadElement" ? element : unwrapExpression(element, CONFIG_WRAPPERS);
    if (!hasStaticProperties(entry)) return true;
    const alias = objectProperty(entry, "as");
    const exported = alias.state === "absent" ? objectProperty(entry, "name") : alias;
    const value =
      exported.state === "resolved" ? unwrapExpression(exported.value, CONFIG_WRAPPERS) : undefined;
    return value?.type !== "Literal" || typeof value.value !== "string" || value.value === name;
  });
}

/** Without a registry, accept built-in wrappers only when source config leaves providers alone. */
export function readNuxtConfigBuiltinImports(root: string, configs: NuxtConfigCache) {
  const hasAutoLayers = autoRegisteredNuxtLayers(root).length > 0;
  const config = readNuxtConfig(root, configs);
  if (!config) return { autoImport: true, includeWrappers: !hasAutoLayers };
  const options = exportedConfig(config);
  if (
    !hasStaticProperties(options) ||
    ["hooks", ...NUXT_ENVIRONMENT_OVERRIDES].some(
      (key) => objectProperty(options, key).state !== "absent",
    )
  )
    return null;
  const hasLayers = hasAutoLayers || objectProperty(options, "extends").state !== "absent";
  const imports = objectProperty(options, "imports");
  if (imports.state === "absent") return { autoImport: true, includeWrappers: !hasLayers };
  if (imports.state !== "resolved") return null;
  const value = unwrapExpression(imports.value, CONFIG_WRAPPERS);
  if (!hasStaticProperties(value)) return null;
  const includeWrappers =
    !hasLayers &&
    ["imports", "presets", "dirs"].every((key) => objectProperty(value, key).state === "absent");
  const injection = objectProperty(value, "autoImport");
  if (injection.state === "absent") return { autoImport: true, includeWrappers };
  const setting =
    injection.state === "resolved" ? unwrapExpression(injection.value, CONFIG_WRAPPERS) : null;
  if (setting?.type === "Literal" && typeof setting.value === "boolean")
    return { autoImport: setting.value, includeWrappers };
  return null;
}

function readExportedGranularCachedData(
  file: string,
  text: string,
): { enabled: boolean; source: "config" } | null | undefined {
  const value = readExportedExperimentalOption(file, text, "granularCachedData");
  if (!value) return value;
  return value.type === "Literal" && typeof value.value === "boolean"
    ? { enabled: value.value, source: "config" }
    : null;
}

/**
 * The value node of `experimental.<option>` in an exported Nuxt config: unset when the config
 * leaves it to Nuxt's default, `null` when the config could set it in a way Doctor cannot read.
 */
function readExportedExperimentalOption(
  file: string,
  text: string,
  option: string,
): Expression | null | undefined {
  return readExportedNuxtOption(file, text, "experimental", option);
}

export function readExportedNuxtOption(
  file: string,
  text: string,
  option: string,
  nested?: string | readonly string[],
  requireReadableExport = false,
): Expression | null | undefined {
  const nestedPath = typeof nested === "string" ? [nested] : (nested ?? []);
  const leaf = nestedPath.at(-1) ?? option;
  const parsed = parseScriptResult(file, text);
  if (requireReadableExport && (!parsed.ast || parsed.errors.length)) return null;
  const program = parsed.ast;
  if (!program) return new RegExp(`\\b${leaf}\\b`).test(text) ? null : undefined;
  const exported = defaultExportOf(program);
  if (!exported) return requireReadableExport ? null : undefined;
  const config = exportedConfigObject(exported);
  if (!config) return null;
  // An override can set the option for one environment only, which a single answer cannot express.
  for (const name of NUXT_ENVIRONMENT_OVERRIDES) {
    const override = objectProperty(config, name);
    if (override.state === "unknown") return null;
    if (override.state !== "resolved") continue;
    const value = unwrapExpression(override.value, CONFIG_WRAPPERS);
    if (value.type !== "ObjectExpression") return null;
    const source = text.slice(value.start, value.end);
    if (source.includes(leaf) || source.includes("...")) return null;
  }
  let value: Expression = config;
  for (const key of [option, ...nestedPath]) {
    if (value.type !== "ObjectExpression") return null;
    const property = objectProperty(value, key);
    if (property.state === "absent") return undefined;
    if (property.state === "unknown") return null;
    value = unwrapExpression(property.value, CONFIG_WRAPPERS);
  }
  return value;
}

/** Nuxt config reads see through `as` and `satisfies` and parentheses, not through `!` or `<T>`. */
const CONFIG_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);

/** The options object of `export default defineNuxtConfig({...})` or `export default {...}`. */
function exportedConfigObject(
  exported: NonNullable<ReturnType<typeof defaultExportOf>>,
): ObjectExpression | undefined {
  let config: Node | undefined = unwrapExpression(exported, CONFIG_WRAPPERS);
  if (
    config.type === "CallExpression" &&
    config.callee.type === "Identifier" &&
    config.callee.name === "defineNuxtConfig"
  ) {
    const argument = config.arguments.at(0);
    config =
      argument && argument.type !== "SpreadElement"
        ? unwrapExpression(argument, CONFIG_WRAPPERS)
        : undefined;
  }
  return config?.type === "ObjectExpression" ? config : undefined;
}

function exportedConfig(config: NuxtConfigSource): ObjectExpression | undefined {
  const program = parseScriptResult(config.file, config.text).ast;
  const exported = program ? defaultExportOf(program) : undefined;
  return exported ? exportedConfigObject(exported) : undefined;
}

function configOption(
  config: NuxtConfigSource | null,
  name: string,
  nested?: string,
): Expression | null | undefined {
  return config ? readExportedNuxtOption(config.file, config.text, name, nested) : undefined;
}

/** An object literal whose properties are all plain `key: value` entries with static keys. */
function hasStaticProperties(node: Node | undefined): node is ObjectExpression {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (property) => property.type === "Property" && property.kind === "init" && !property.computed,
    )
  );
}

type ObjectPropertyValue =
  | { state: "absent" }
  | { state: "unknown" }
  | { state: "resolved"; value: Expression };

function objectProperty(object: ObjectExpression, name: string): ObjectPropertyValue {
  let result: ObjectPropertyValue = { state: "absent" };
  for (const property of object.properties) {
    if (property.type === "SpreadElement") {
      result = { state: "unknown" };
      continue;
    }
    const key = property.key;
    if (property.computed && key.type !== "Literal") {
      result = { state: "unknown" };
      continue;
    }
    const keyName =
      key.type === "Literal" ? key.value : key.type === "Identifier" ? key.name : undefined;
    if (keyName === name) result = { state: "resolved", value: property.value };
  }
  return result;
}

function readPackageManifest(file: string): Record<string, unknown> | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    return isRecord(manifest) ? manifest : null;
  } catch {
    return null;
  }
}
