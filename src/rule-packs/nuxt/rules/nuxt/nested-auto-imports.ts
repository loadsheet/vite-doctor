import { basename, dirname, join, relative, resolve } from "pathe";
import type { RuleContext, SourceRange } from "../../../../core/index.js";
import { parseScriptSync } from "../../../../core/internal/script.js";
import {
  analyzeScript,
  scopeDialect,
  unresolvedScriptReferences,
} from "../../../../core/internal/script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../../core/internal/sfc.js";
import { workspaceNuxtRoots } from "../../../../core/internal/workspace-nuxt.js";
import {
  isExplicitlyScannedByNuxt,
  isGeneratedSource,
  nuxtAppSources,
  nuxtInventoryRoot,
} from "./file-classification.js";

const SCRIPT_EXTENSION = /\.[cm]?[jt]sx?$/;
const LOOKUP_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];

interface ExportName {
  name: string;
  type: boolean;
}

interface Assumption {
  file: string;
  name: string;
  consumer: string;
  range: SourceRange;
}

export async function nestedAutoImportAssumptions(
  ctx: RuleContext,
  kind: "imports" | "shared",
): Promise<Assumption[]> {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return [];
  const root = nuxtInventoryRoot(ctx);
  const ownRoots = new Set([
    root,
    ...nuxt.layers.map((layer) => resolve(ctx.project.root, layer.root)),
  ]);
  const otherRoots = workspaceNuxtRoots(ctx.project)
    .map((path) => resolve(ctx.project.root, path))
    .filter((path) => !ownRoots.has(path));
  const sources = nuxtAppSources(ctx).filter((source) => ownRoots.has(source.root));
  const composables = sources.map(({ srcDir }) => join(srcDir, "composables"));
  const shared = sources.flatMap(({ root }) =>
    ["utils", "types"].map((dir) => join(root, "shared", dir)),
  );
  const scanDirs = new Set([
    ...composables,
    ...shared,
    ...sources.flatMap(({ srcDir }) => ["utils", "types"].map((dir) => join(srcDir, dir))),
  ]);
  const candidateDirs = kind === "imports" ? composables : shared;
  const runRoots = [...ownRoots];
  const files = (await ctx.inventory.sourcePaths()).filter(
    (file) =>
      runRoots.some((dir) => file.startsWith(`${dir}/`)) &&
      !otherRoots.some((dir) => file.startsWith(`${dir}/`)),
  );
  const scripts = new Set(files.filter((file) => SCRIPT_EXTENSION.test(file)));
  const candidates = new Map<string, string | null>();
  for (const file of scripts) {
    if (!candidateDirs.some((dir) => dirname(file).startsWith(`${dir}/`))) continue;
    if (isExplicitlyScannedByNuxt(ctx, kind, file)) continue;
    const text = ctx.fs.readText(file);
    if (!text || isGeneratedSource(relative(ctx.project.root, file), text)) continue;
    for (const entry of exportedNames(ctx, file, scripts, new Set())) {
      if (kind === "imports" && (entry.type || !/^use[A-Z]/.test(entry.name))) continue;
      const key = exportKey(entry);
      const other = candidates.get(key);
      candidates.set(key, other === undefined || other === file ? file : null);
    }
  }

  if (!candidates.size) return [];

  const available = new Set<string>();
  if (!nuxt.manifest?.hasManifest || nuxt.manifest.isCurrent) {
    for (const entry of nuxt.autoImports.values())
      available.add(exportKey({ name: entry.as ?? entry.name, type: entry.type === true }));
  }
  for (const file of scripts) {
    if (!scanDirs.has(dirname(file))) continue;
    for (const entry of exportedNames(ctx, file, scripts, new Set()))
      available.add(exportKey(entry));
  }

  for (const key of available) candidates.delete(key);
  const names = [...candidates].filter(([, file]) => file !== null).map(([key]) => key.slice(2));
  if (!names.length) return [];

  const findings = new Map<string, Assumption>();
  for (const consumer of files) {
    const vue = consumer.endsWith(".vue");
    if (!vue && !scripts.has(consumer)) continue;
    if (kind === "imports" && sources.some(({ serverDir }) => consumer.startsWith(`${serverDir}/`)))
      continue;
    const text = ctx.fs.readText(consumer);
    if (!text || (!text.includes("\\u") && !names.some((name) => text.includes(name)))) continue;
    const descriptor = vue ? (await parseSfcFile(consumer, text)).descriptor : undefined;
    const script = descriptor ? createVueScriptForParsing(descriptor, text) : undefined;
    const scope = analyzeScript(
      script?.text ?? text,
      scopeDialect(consumer, script?.lang === "tsx" || script?.lang === "jsx"),
    );
    if (!scope) continue;
    const setup = descriptor?.script && descriptor.scriptSetup?.loc;
    for (const reference of unresolvedScriptReferences(
      scope,
      setup ? [setup.start.offset, setup.end.offset] : undefined,
    )) {
      if (!reference.isRead()) continue;
      const {
        name,
        range: [start, end],
      } = reference.identifier;
      const key = exportKey({ name, type: !reference.isValueReference });
      const file = candidates.get(key);
      if (!file || file === consumer || findings.has(file)) continue;
      findings.set(file, {
        file,
        name,
        consumer,
        range: ctx.helpers.rangeFromOffsets(consumer, text, start, end),
      });
    }
  }
  return [...findings.values()];
}

function exportKey(entry: ExportName) {
  return `${entry.type ? "t" : "v"}:${entry.name}`;
}

function* exportedNames(
  ctx: RuleContext,
  file: string,
  scripts: ReadonlySet<string>,
  seen: Set<string>,
): Generator<ExportName> {
  if (seen.has(file)) return;
  seen.add(file);
  const source = ctx.fs.readText(file);
  if (!source || !source.includes("export")) return;
  const parsed = parseScriptSync(file, source, { sourceType: "module" });
  if (parsed.errors.some((error) => error.severity === "Error")) return;
  for (const { entries } of parsed.module.staticExports) {
    for (const entry of entries) {
      const type = entry.isType || /\.d\.[cm]?ts$/.test(file);
      if (entry.exportName.kind === "Default") {
        const stem = basename(file).replace(SCRIPT_EXTENSION, "");
        const name = (stem === "index" ? basename(dirname(file)) : stem).replace(
          /[-_.](\w)/g,
          (_, letter: string) => letter.toUpperCase(),
        );
        yield { name, type };
      } else if (entry.exportName.name) {
        yield { name: entry.exportName.name, type };
      } else if (
        entry.importName.kind === "AllButDefault" &&
        entry.moduleRequest?.value.startsWith(".")
      ) {
        const target = resolve(dirname(file), entry.moduleRequest.value);
        const resolved = [
          target,
          ...LOOKUP_EXTENSIONS.flatMap((ext) => [`${target}.${ext}`, join(target, `index.${ext}`)]),
        ].find((candidate) => scripts.has(candidate));
        if (resolved) {
          for (const nested of exportedNames(ctx, resolved, scripts, seen))
            yield { name: nested.name, type: type || nested.type };
        }
      }
    }
  }
}
