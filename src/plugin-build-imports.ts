import { isAbsolute } from "pathe";
import { isBuiltin } from "node:module";
import type { HostImportResolver } from "./core/internal/host-imports.js";
import type { HookContext, HookParameters, PluginState } from "./plugin-build.js";
import { hookEnvironment } from "./plugin-surface.js";

export type CachedResolution = { id: string; external: boolean | "absolute" | "relative" };
export type BuildImports = Map<string, Map<string, string | CachedResolution | undefined>>;
export type BuildContext = HookContext<"buildEnd">;

export function buildImportResolver(
  context: BuildContext,
  observed: BuildImports,
): HostImportResolver {
  const modules = new Map<string, Map<string, string | undefined>>();
  function edges(id: string) {
    let imports = modules.get(id);
    if (imports) return imports;
    modules.set(id, (imports = new Map()));
    const info = context.getModuleInfo(id);
    if (!info?.code) return imports;
    const sources = new Set<string>();
    let program: ReturnType<BuildContext["parse"]>;
    try {
      program = context.parse(info.code);
    } catch {
      return imports;
    }
    for (const statement of program.body) {
      if (
        (statement.type === "ImportDeclaration" ||
          statement.type === "ExportNamedDeclaration" ||
          statement.type === "ExportAllDeclaration") &&
        typeof statement.source?.value === "string"
      )
        sources.add(statement.source.value);
    }
    const resolutions = info.importedIds;
    const recorded = observed.get(id);
    for (const source of sources) {
      const observation = recorded?.get(source);
      const resolved =
        typeof observation === "string"
          ? observation
          : observation &&
              !observation.external &&
              "importedIdResolutions" in info &&
              Array.isArray(info.importedIdResolutions) &&
              info.importedIdResolutions.includes(observation)
            ? observation.id
            : undefined;
      imports.set(
        source,
        resolved && resolutions.includes(resolved) && context.getModuleInfo(resolved)?.code != null
          ? resolved
          : undefined,
      );
    }
    return imports;
  }

  return async (source, importer) => {
    const candidates = [importer];
    if (importer.endsWith(".vue")) {
      for (const id of context.getModuleInfo(importer)?.importedIds ?? []) {
        if (vueScriptOwner(id) === importer) candidates.push(id);
      }
    }
    const matches = new Set<string | undefined>();
    for (const id of candidates) {
      const imports = edges(id);
      if (imports.has(source)) matches.add(imports.get(source));
    }
    if (matches.size === 1) return matches.values().next().value;
  };
}

function vueScriptOwner(id: string) {
  const queryStart = id.indexOf("?");
  if (queryStart < 0) return;
  const file = id.slice(0, queryStart);
  if (!file.endsWith(".vue")) return;
  const query = new URLSearchParams(id.slice(queryStart + 1));
  if (query.has("vue") && query.get("type") === "script" && !query.has("src")) return file;
}

export async function resolveId(
  state: PluginState,
  context: HookContext<"resolveId">,
  ...[source, importer, resolveContext]: HookParameters<"resolveId">
) {
  const env = hookEnvironment(context);
  const key = env ?? state.config;
  const imports = key && state.buildImports.get(key);
  const observeImport =
    imports &&
    importer &&
    isAbsolute(importer) &&
    (!/[?#\0]/.test(importer) || vueScriptOwner(importer)) &&
    !importer.split("/").includes("node_modules") &&
    (!("kind" in resolveContext) || resolveContext.kind === "import-statement");
  const inspectStub =
    state.inspectBuild &&
    context.meta.rolldownVersion &&
    env?.config.consumer === "client" &&
    env.config.command === "build" &&
    importer &&
    isBuiltin(source);
  if (!importer || (!observeImport && !inspectStub)) return;
  const resolution = await context.resolve(source, importer, { ...resolveContext, skipSelf: true });
  if (observeImport) {
    let sources = imports.get(importer);
    if (!sources) imports.set(importer, (sources = new Map()));
    const id = resolution && !resolution.external ? resolution.id : undefined;
    const previous = sources.get(source);
    if (!sources.has(source) || (previous && typeof previous !== "string")) {
      sources.set(source, id);
    } else if (previous !== id) {
      sources.set(source, undefined);
    }
  }
  if (inspectStub && resolution && !resolution.external) {
    let resolutions = state.stubResolutions.get(env);
    if (!resolutions) state.stubResolutions.set(env, (resolutions = new Map()));
    resolutions.set(`${importer}\0${source}`, resolution.id);
  }
  return resolution;
}
