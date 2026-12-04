import { originalPositionFor, TraceMap, type SourceMapInput } from "@jridgewell/trace-mapping";
import type { ViteDevServer } from "vite";
import type { RuntimeFrameworkDiagnostic } from "./core/index.js";
import {
  RUNTIME_CALL_SITE,
  VITE_HMR_TIMESTAMP,
  runtimeCallSiteKey,
} from "./core/internal/runtime-call-site.js";

/** The event `nostics/reporters/dev` sends from the browser with `import.meta.hot.send()`. */
const NOSTICS_REPORT = "nostics:report";
// A page that reports in a loop must not grow the dev server's memory or every Doctor Run.
const MAX_REPORTS = 200;
const CODE = /^[A-Za-z][\w-]{0,63}$/;

/**
 * Collects the framework diagnostics a dev server's browser clients report, one per code,
 * message, and call site, until the dev server closes or the reported file is saved.
 */
export class RuntimeDiagnosticReports {
  private readonly reports = new Map<string, RuntimeFrameworkDiagnostic>();
  private readonly invalidatedTransforms = new WeakSet<object>();
  private closed = false;
  private readonly onReport = (payload: unknown) => void this.receive(payload);

  constructor(
    private readonly server: ViteDevServer,
    private readonly reported: (report: RuntimeFrameworkDiagnostic) => void,
  ) {}

  listen() {
    this.server.ws.on(NOSTICS_REPORT, this.onReport);
  }

  close() {
    this.closed = true;
    this.server.ws.off(NOSTICS_REPORT, this.onReport);
  }

  list(): RuntimeFrameworkDiagnostic[] {
    return [...this.reports.values()];
  }

  /** Drops reports located in `file`, since the saved code may no longer report them. */
  forget(file: string): boolean {
    for (const module of clientGraph(this.server).getModulesByFile(file) ?? []) {
      if (module.transformResult) this.invalidatedTransforms.add(module.transformResult);
    }
    let forgot = false;
    for (const [key, report] of this.reports) {
      if (report.location?.file !== file) continue;
      this.reports.delete(key);
      forgot = true;
    }
    return forgot;
  }

  private async receive(payload: unknown) {
    const parsed = parseReport(payload);
    if (!parsed) return;
    const report = {
      ...parsed,
      ...(await locate(this.server, parsed.sources, this.invalidatedTransforms)),
    };
    if (this.closed) return;
    const where = report.location?.line
      ? [report.location.file, report.location.line, report.location.column]
      : [report.location?.file, runtimeCallSiteKey(report.sources[0])];
    const key = JSON.stringify([report.code, report.why, where]);
    if (this.reports.has(key) || this.reports.size >= MAX_REPORTS) return;
    this.reports.set(key, report);
    this.reported(report);
  }
}

/** Accepts only the fields of nostics' `Diagnostic.toJSON()` that Doctor reports. */
function parseReport(payload: unknown): RuntimeFrameworkDiagnostic | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  // Reads the fields as unknown; each one is checked below.
  const { name, why, fix, docs, sources } = payload as Record<string, unknown>;
  if (typeof name !== "string" || !CODE.test(name)) return undefined;
  if (typeof why !== "string" || !why.trim()) return undefined;
  if (fix !== undefined && typeof fix !== "string") return undefined;
  if (docs !== undefined && (typeof docs !== "string" || !/^https?:\/\//.test(docs)))
    return undefined;
  const sourceList: unknown = sources === undefined ? [] : sources;
  if (
    !Array.isArray(sourceList) ||
    !sourceList.every((source): source is string => typeof source === "string")
  )
    return undefined;
  return {
    code: name,
    why,
    fix: fix?.trim() || undefined,
    docs,
    sources: sourceList,
  };
}

/**
 * Maps the first reported call site, a position in the code the dev server served, back to its
 * source file through the client module graph and the module's source map.
 */
async function locate(
  server: ViteDevServer,
  sources: string[],
  invalidatedTransforms: WeakSet<object>,
): Promise<Pick<RuntimeFrameworkDiagnostic, "location" | "locationGap">> {
  const [source] = sources;
  if (!source) return { locationGap: "The runtime reported no call site." };
  const unmapped = `Doctor did not map the call site ${source} to a source file in the dev server's module graph.`;
  const [, at, line, column] = RUNTIME_CALL_SITE.exec(source) ?? [];
  const url = at && servedUrl(at, server.config.base);
  if (!url) return { locationGap: unmapped };
  const module = await clientGraph(server)
    .getModuleByUrl(url)
    .catch(() => undefined);
  const file = module?.file;
  if (!file) return { locationGap: unmapped };
  const partial = (locationGap: string) => ({ location: { file }, locationGap });
  const generatedLine = Number(line);
  const generatedColumn = Number(column);
  if (
    !Number.isSafeInteger(generatedLine) ||
    generatedLine < 1 ||
    !Number.isSafeInteger(generatedColumn) ||
    generatedColumn < 1
  )
    return partial(`The runtime reported invalid coordinates in ${source}.`);

  const transform = module.transformResult;
  const map = transform?.map;
  const timestamp = Number(VITE_HMR_TIMESTAMP.exec(url)?.[1] ?? 0);
  const hmrTimestamp = module.lastHMRTimestamp;
  const invalidationTimestamp = module.lastInvalidationTimestamp;
  if (
    (transform && invalidatedTransforms.has(transform)) ||
    timestamp !== hmrTimestamp ||
    timestamp < invalidationTimestamp
  )
    return partial(
      `Doctor cannot match the call site ${source} to the current dev server transform.`,
    );

  const notMapped = `The dev server's source map for ${source} does not map back to ${file}.`;
  if (!map?.mappings) return partial(notMapped);
  try {
    // Vite's transform map is a Rollup source map, which TraceMap reads; only its types differ.
    const original = originalPositionFor(new TraceMap(map as SourceMapInput, file), {
      line: generatedLine,
      column: generatedColumn - 1,
    });
    if (original.line !== null && original.source && original.source.split("?")[0] === file)
      return { location: { file, line: original.line, column: original.column + 1 } };
  } catch {
    return partial(`Doctor could not read the dev server's source map for ${source}.`);
  }
  return partial(notMapped);
}

/** Vite before 6 has no dev server environments, only the mixed module graph. */
function clientGraph(
  server: Pick<ViteDevServer, "moduleGraph"> & {
    environments?: Partial<ViteDevServer["environments"]>;
  },
) {
  return server.environments?.client?.moduleGraph ?? server.moduleGraph;
}

/** The dev server URL of a reported call site, without the origin and the Vite `base`. */
function servedUrl(at: string, base: string): string | undefined {
  let path: string;
  if (/^https?:\/\//.test(at)) {
    const url = URL.parse(at);
    if (!url) return undefined;
    path = url.pathname + url.search;
  } else if (at.startsWith("/")) path = at;
  else return undefined;
  if (base !== "/" && path.startsWith(base)) path = `/${path.slice(base.length)}`;
  return path;
}
