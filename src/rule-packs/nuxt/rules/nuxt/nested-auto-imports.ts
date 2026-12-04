import { basename, dirname, join, relative, resolve } from "pathe";
import type { AutoImportEntry, RuleContext, SourceRange } from "../../../../core/index.js";
import {
  isTransformedAppScript,
  isTransformedNitroFile,
} from "../../../../core/internal/auto-import-edges.js";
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
  type NuxtAppSource,
} from "./file-classification.js";
import { sourceAutoImportScan } from "./nested-auto-import-scan.js";

const SCRIPT_EXTENSION = /\.[cm]?[jt]sx?$/;
const LOOKUP_EXTENSIONS = ["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];

interface ExportName {
  name: string;
  type: boolean;
}

interface Assumption {
  file: string;
  related: Array<{ file: string; range: SourceRange; message: string }>;
}

export async function nestedAutoImportAssumptions(
  ctx: RuleContext,
  kind: "imports" | "shared",
): Promise<Assumption[]> {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return [];
  const exports = await candidateExports(ctx, nuxt, kind);
  if (!exports) return [];
  const registry = autoImportRegistry(ctx, nuxt, kind, exports);
  const findings = new Map<string, Assumption>();
  for (const consumer of exports.files)
    await addConsumerFindings(ctx, kind, exports, registry, consumer, findings);
  return [...findings.values()];
}

type NuxtInfo = NonNullable<RuleContext["project"]["nuxt"]>;
type Registry = ReturnType<typeof autoImportRegistry>;

interface CandidateExports {
  root: string;
  sources: NuxtAppSource[];
  files: string[];
  scripts: Set<string>;
  /** The one candidate file that exports each key, or null when several do. */
  candidates: Map<string, string | null>;
  names: string[];
}

/** Names that nested composables or shared files export, which Nuxt might not auto-import. */
async function candidateExports(
  ctx: RuleContext,
  nuxt: NuxtInfo,
  kind: "imports" | "shared",
): Promise<CandidateExports | undefined> {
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
    const text = ctx.fs.readText(file);
    if (!text || isGeneratedSource(relative(ctx.project.root, file), text)) continue;
    for (const entry of exportedNames(ctx, file, scripts, new Set())) {
      if (kind === "imports" && (entry.type || !/^use[A-Z]/.test(entry.name))) continue;
      const key = exportKey(entry);
      const other = candidates.get(key);
      candidates.set(key, other === undefined || other === file ? file : null);
    }
  }

  const names = [...candidates].filter(([, file]) => file !== null).map(([key]) => key.slice(2));
  if (!names.length) return undefined;
  return { root, sources, files, scripts, candidates, names };
}

/** What Nuxt and Nitro auto-import, from the manifest when current or else from the config. */
function autoImportRegistry(
  ctx: RuleContext,
  nuxt: NuxtInfo,
  kind: "imports" | "shared",
  { root, sources, scripts }: CandidateExports,
) {
  const nitro = nuxt.nitroAutoImports;
  const currentManifest = nuxt.manifest?.isCurrent ? nuxt.manifest : undefined;
  const resolvedApp = nuxt.autoImportsAuthoritative;
  const resolvedNitro = nitro?.authoritative && nitro.entries !== undefined;
  const generatedAt = Date.parse(currentManifest?.generatedAt ?? "");
  const scan = sourceAutoImportScan(ctx, root, sources);
  const appNames = resolvedApp
    ? registryKeys(
        nuxt.runtimeAutoImportEntries
          ? [
              ...nuxt.runtimeAutoImportEntries,
              ...(nuxt.autoImportEntries ?? []).filter((entry) => entry.type),
            ]
          : (nuxt.autoImportEntries ?? nuxt.autoImports.values()),
      )
    : new Set(
        defaultAppImports
          .split(/\s+/)
          .filter(Boolean)
          .map((name) => (name.startsWith("type:") ? `t:${name.slice(5)}` : `v:${name}`)),
      );
  const nitroNames = registryKeys(nitro?.authoritative ? (nitro.entries ?? []) : []);
  const uncertainAppNames = new Set<string>();
  const uncertainNitroNames = new Set<string>();
  for (const file of scripts) {
    const app = scan.appScans(file);
    const server = kind === "shared" && scan.nitroScans(file);
    const appScanHint =
      scan.appScanEnabled &&
      nuxt.manifest?.hasManifest &&
      isExplicitlyScannedByNuxt(ctx, "imports", file);
    const legacySharedHint =
      !resolvedApp &&
      scan.appScanEnabled &&
      nuxt.manifest?.hasManifest &&
      kind === "shared" &&
      isExplicitlyScannedByNuxt(ctx, "shared", file);
    if (!app && !server && !appScanHint && !legacySharedHint) continue;
    const newer =
      Number.isFinite(generatedAt) && Math.floor(ctx.fs.stat(file)?.mtimeMs ?? 0) > generatedAt;
    if (resolvedApp && (!server || resolvedNitro) && !newer) continue;
    for (const entry of exportedNames(ctx, file, scripts, new Set())) {
      const key = exportKey(entry);
      if (!resolvedApp && app) appNames.add(key);
      else if (
        (newer && (app || appScanHint)) ||
        (!resolvedApp && (appScanHint || legacySharedHint))
      )
        uncertainAppNames.add(key);
      if (server) {
        if (!resolvedNitro) nitroNames.add(key);
        else if (newer) uncertainNitroNames.add(key);
      }
    }
  }
  return {
    appNames,
    nitroNames,
    uncertainAppNames,
    uncertainNitroNames,
    appDisabled: resolvedApp ? !nuxt.autoImportEnabled : scan.appDisabled,
    appTransform: resolvedApp ? currentManifest?.autoImportTransform : scan.appTransform,
    appMarkers: resolvedApp ? currentManifest?.autoImportCommentsDisable : scan.appCommentsDisable,
    appKnown: resolvedApp || scan.appKnown,
    nitroDisabled: currentManifest && nitro ? !nitro.enabled : scan.nitroDisabled,
    nitroTransform: resolvedNitro ? nitro.transform : scan.nitroTransform,
    nitroKnown: resolvedNitro ? nitro.customResolver !== true : scan.nitroKnown,
    /** Whether a name missing from `nitroNames` can still be a Nitro auto-import. */
    nitroOpen: !resolvedNitro || nitro.customResolver,
    nitroResolutionIncomplete: currentManifest?.nitroRegistrationResolutionIncomplete,
    registeredNitroFiles: new Set([
      ...(currentManifest?.resolvedServerHandlers ?? []).map(({ file }) => file),
      ...(currentManifest ? (nitro?.plugins ?? []) : []),
    ]),
  };
}

/** Adds the unbound references in `consumer` to candidate names Nuxt does not auto-import. */
async function addConsumerFindings(
  ctx: RuleContext,
  kind: "imports" | "shared",
  { sources, scripts, candidates, names }: CandidateExports,
  registry: Registry,
  consumer: string,
  findings: Map<string, Assumption>,
) {
  const vue = consumer.endsWith(".vue");
  if (!vue && !scripts.has(consumer)) return;
  const server =
    registry.registeredNitroFiles.has(consumer) ||
    sources.some(({ serverDir }) => consumer.startsWith(`${serverDir}/`));
  if (server && kind === "imports") return;
  const text = ctx.fs.readText(consumer);
  if (!text || (!text.includes("\\u") && !names.some((name) => text.includes(name)))) return;
  const disabled = server ? registry.nitroDisabled : registry.appDisabled;
  const registryKnown = server ? registry.nitroKnown : registry.appKnown;
  if (!disabled && !registryKnown) return;
  const { nitroTransform } = registry;
  const descriptor = vue ? (await parseSfcFile(consumer, text)).descriptor : undefined;
  const script = descriptor ? createVueScriptForParsing(descriptor, text) : undefined;
  const scriptText = script?.text ?? text;
  const eligible = disabled
    ? false
    : server
      ? nitroTransform && isTransformedNitroFile(consumer, scriptText, nitroTransform)
      : isTransformedAppScript(
          consumer,
          descriptor,
          registry.appTransform,
          scriptText,
          registry.appMarkers,
        );
  const registered = server ? registry.nitroNames : registry.appNames;
  const changedProviders = server ? registry.uncertainNitroNames : registry.uncertainAppNames;
  const couldBeNitro = !server && kind === "shared" && registry.nitroResolutionIncomplete;
  const scope = analyzeScript(
    scriptText,
    scopeDialect(consumer, script?.lang === "tsx" || script?.lang === "jsx"),
  );
  if (!scope) return;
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
    if (
      !file ||
      file === consumer ||
      (eligible !== false && (registered.has(key) || changedProviders.has(key))) ||
      (couldBeNitro &&
        !registry.nitroDisabled &&
        (registry.nitroOpen ||
          registry.nitroNames.has(key) ||
          registry.uncertainNitroNames.has(key)) &&
        (!nitroTransform || isTransformedNitroFile(consumer, scriptText, nitroTransform)))
    )
      continue;
    let finding = findings.get(file);
    if (!finding) {
      finding = { file, related: [] };
      findings.set(file, finding);
    }
    finding.related.push({
      file: consumer,
      range: ctx.helpers.rangeFromOffsets(consumer, text, start, end),
      message: `Unbound reference to ${name}.`,
    });
  }
}

function registryKeys(entries: Iterable<AutoImportEntry>) {
  return new Set(
    Array.from(entries, (entry) =>
      exportKey({ name: entry.as ?? entry.name, type: entry.type === true }),
    ),
  );
}

const defaultAppImports = `
  $fetch abortNavigation addRouteMiddleware callOnce clearError clearNuxtData clearNuxtState
  createError createUseFetch defineAsyncComponent defineComponent defineNuxtComponent
  defineNuxtLink defineNuxtPlugin defineNuxtRouteMiddleware definePageMeta definePayloadPlugin
  definePayloadReducer definePayloadReviver defineUseFetchAddon isNuxtError isPrerendered
  loadPayload navigateTo onBeforeRouteLeave onBeforeRouteUpdate onNuxtReady onPrehydrate
  preloadComponents preloadPayload prefetchComponents preloadRouteComponents prerenderRoutes
  refreshCookie refreshNuxtData reloadNuxtApp setPageLayout setResponseStatus showError
  tryUseNuxtApp useAnnouncer useAppConfig useAsyncData useCookie useError useFetch useHead
  useHeadSafe useHydration useLazyAsyncData useLazyFetch useLoadingIndicator useNuxtApp useNuxtData
  useRequestEvent useRequestFetch useRequestHeader useRequestHeaders useRequestURL useResponseHeader
  useRoute useRouteAnnouncer useRouter useRuntimeConfig useRuntimeHook useSeoMeta useServerHead
  useServerHeadSafe useServerSeoMeta useState usePreviewMode useLayout
  computed customRef effect effectScope getCurrentInstance getCurrentScope h hasInjectionContext
  inject isProxy isReactive isReadonly isRef isShallow markRaw nextTick onActivated onBeforeMount
  onBeforeUnmount onBeforeUpdate onDeactivated onErrorCaptured onMounted onRenderTracked
  onRenderTriggered onScopeDispose onServerPrefetch onUnmounted onUpdated onWatcherCleanup
  provide proxyRefs reactive readonly ref resolveComponent shallowReactive shallowReadonly shallowRef
  toRaw toRef toRefs toValue triggerRef unref useAttrs useCssModule useCssVars useId useModel
  useShadowRoot useSlots useTemplateRef useTransitionState watch watchEffect watchPostEffect
  watchSyncEffect withCtx withDirectives withKeys withMemo withModifiers withScopeId
  type:Component type:ComponentPublicInstance type:ComputedRef type:DirectiveBinding
  type:ExtractDefaultPropTypes type:ExtractPropTypes type:ExtractPublicPropTypes type:InjectionKey
  type:MaybeRef type:MaybeRefOrGetter type:Ref type:ShallowRef type:VNode type:WritableComputedRef
`;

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
