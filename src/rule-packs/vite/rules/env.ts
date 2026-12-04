import type { SFCDescriptor } from "@vue/compiler-sfc";
import { basename, dirname, isAbsolute, relative, resolve } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import { autoRegisteredNuxtLayers } from "../../../core/internal/nuxt-config.js";
import {
  analyzeScript,
  fileScriptScope,
  perFile,
  scriptScope,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { isRecord } from "../../../core/internal/utils.js";
import { VITE_CONFIG_FILES } from "../../../core/internal/vite-config-file.js";
import { diagnostics } from "../../../diagnostics.js";
import {
  NUXT_CONFIG_FILES,
  readNuxtAppSourceDirectory,
} from "../../nuxt/rules/nuxt/app-source-directory.js";
import { excludesRuntime, scriptParents } from "../../nuxt/rules/nuxt/runtime-branches.js";
import {
  clientDefineObjects,
  objectProperties,
  resolveConst,
  staticConfig,
} from "./static-config.js";
import {
  hasTypeDeclaration,
  isLikelySsrFile,
  isViteConfigFile,
  looksLikeSecretName,
  memberPath,
  readViteConfigFacts,
} from "./shared.js";
import {
  memberName,
  parentOf,
  staticString,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

export const noUntypedEnv = createRule({
  meta: {
    id: "vite/env/no-untyped-env",
    title: "Type Vite environment variables",
    category: "types",
    severity: "warn",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/env-and-mode#intellisense-for-typescript",
    requires: { script: true },
  },
  create(ctx) {
    return {
      MemberExpression(node) {
        const name = importMetaEnvKey(node);
        if (!name || builtInEnvKeys.has(name)) return;
        // Declaring a key Vite never exposes would type a value that is always undefined.
        const contract = clientEnvContract(ctx, node);
        if (contract && !contract.exposes(name)) return;
        if (hasTypeDeclaration(ctx, name, true)) return;
        ctx.report(
          diagnostics.VITE0011({
            why: `import.meta.env.${name} is used but not declared on ImportMetaEnv.`,
            fix: `Add ${name} to the global ImportMetaEnv interface in a .d.ts file included in this file's TypeScript project.`,
          }),
          {
            ruleId: "vite/env/no-untyped-env",
            severity: ctx.severity,
            category: "types",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const noClientSecretPattern = createRule({
  meta: {
    id: "vite/env/no-client-secret-pattern",
    title: "Do not read secret-looking env vars in client code",
    category: "security",
    severity: "error",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/guide/env-and-mode#env-variables",
    requires: { script: true },
  },
  create(ctx) {
    const exposure = envExposureEvidence(ctx.project.runtimeEvidence?.vite, ctx.project.root);
    return {
      MemberExpression(node) {
        const name = importMetaEnvKey(node);
        if (!name || !looksLikeSecretName(name)) return;
        if (
          exposure &&
          !exposure.hasObjectDefine &&
          !exposure.defineKeys.includes(name) &&
          !exposure.prefixes.some((prefix) => name.startsWith(prefix))
        )
          return;
        ctx.report(
          diagnostics.VITE0009({
            why: `import.meta.env.${name} looks like a secret and may be exposed to the browser.`,
            fix: "Read secrets only in server-only code and expose deliberate public values.",
          }),
          {
            ruleId: "vite/env/no-client-secret-pattern",
            severity: ctx.severity,
            category: "security",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

interface EnvExposureEvidence {
  root: string;
  prefixes: string[];
  defineKeys: string[];
  hasObjectDefine: boolean;
}

function envExposureEvidence(runtime: unknown, root: string): EnvExposureEvidence | undefined {
  if (!isRecord(runtime)) return;
  const evidence = runtime.envExposure;
  if (!isRecord(evidence)) return;
  const { root: owner, prefixes, defineKeys, hasObjectDefine } = evidence;
  if (
    owner !== root ||
    !Array.isArray(prefixes) ||
    ![...prefixes].every((prefix) => typeof prefix === "string") ||
    !Array.isArray(defineKeys) ||
    ![...defineKeys].every((key) => typeof key === "string") ||
    typeof hasObjectDefine !== "boolean"
  )
    return;
  return { root, prefixes, defineKeys, hasObjectDefine };
}

export const preferDirectImportMetaEnvAccess = createRule({
  meta: {
    id: "vite/env/prefer-direct-import-meta-env-access",
    title: "Prefer direct import.meta.env access",
    category: "configuration",
    severity: "info",
    confidence: "proven",
    docsUrl: "https://vite.dev/guide/env-and-mode#env-variables",
    requires: { script: true },
  },
  create(ctx) {
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        if (memberPath(node.init) !== "import.meta.env") return;
        ctx.report(
          diagnostics.VITE0012({
            why: "Destructuring import.meta.env hides individual compile-time env reads.",
            fix: "Read Vite env values directly as import.meta.env.VITE_NAME.",
          }),
          {
            ruleId: "vite/env/prefer-direct-import-meta-env-access",
            severity: ctx.severity,
            category: "configuration",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

export const noEmptyEnvPrefix = createRule({
  meta: {
    id: "vite/env/no-empty-env-prefix",
    title: "Do not set an empty env prefix",
    description:
      'Reports envPrefix: "" in Vite config, which Vite rejects when it resolves the config.',
    category: "configuration",
    severity: "error",
    confidence: "heuristic-medium",
    execution: "workspace",
    docsUrl: "https://vite.dev/config/shared-options.html#envprefix",
    requires: { crossFile: true },
  },
  async create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const config of await readViteConfigFacts(ctx)) {
          for (const prefix of config.envPrefixes) {
            if (prefix.value !== "") continue;
            ctx.report(
              diagnostics.VITE0010({
                why: 'Vite throws while resolving a config whose envPrefix contains "", so vite dev and vite build stop before loading any env variable.',
                fix: 'Remove "" from envPrefix and keep the default VITE_ prefix or a narrow public prefix.',
              }),
              {
                ruleId: "vite/env/no-empty-env-prefix",
                severity: ctx.severity,
                category: "configuration",
                file: config.file,
                range: prefix.range,
              },
            );
          }
        }
      },
    };
  },
});

export const noBroadEnvPrefix = createRule({
  meta: {
    id: "vite/env/no-broad-env-prefix",
    title: "Avoid broad Vite env prefixes",
    description: "Keep Vite client env prefixes narrow enough to avoid accidental exposure.",
    category: "security",
    severity: "warn",
    confidence: "heuristic-medium",
    execution: "workspace",
    docsUrl: "https://vite.dev/config/shared-options.html#envprefix",
    requires: { crossFile: true },
  },
  async create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const config of await readViteConfigFacts(ctx)) {
          for (const prefix of config.envPrefixes) {
            // VITE0010 owns "", which Vite rejects instead of exposing anything.
            if (prefix.value === "" || !isBroadPrefix(prefix.value)) continue;
            ctx.report(
              diagnostics.VITE0008({
                why: `Vite envPrefix "${prefix.value}" is broad enough to expose unrelated variables.`,
                fix: "Use a narrow public prefix and keep secret names outside client env prefixes.",
              }),
              {
                ruleId: "vite/env/no-broad-env-prefix",
                severity: ctx.severity,
                category: "security",
                file: config.file,
                range: prefix.range,
              },
            );
          }
        }
      },
    };
  },
});

const builtInEnvKeys = new Set(["MODE", "BASE_URL", "PROD", "DEV", "SSR"]);
// Vitest exposes process.env as import.meta.env and sets these, so app code reads them to detect a
// test run and expects them to be undefined in the browser.
const vitestEnvKeys = new Set([
  "TEST",
  "VITEST",
  "VITEST_MODE",
  "VITEST_POOL_ID",
  "VITEST_WORKER_ID",
]);

function importMetaEnvKey(node: Node): string | undefined {
  if (node.type !== "MemberExpression" || memberPath(node.object) !== "import.meta.env") return;
  return memberName(node, TYPE_AND_PARENS);
}

function isBroadPrefix(value: string): boolean {
  return value.length <= 1 || value === "APP_" || value === "PUBLIC_";
}

export const noUnprefixedClientEnv = createRule({
  meta: {
    id: "vite/env/no-unprefixed-client-env",
    title: "Read only exposed env variables in client code",
    description:
      "Reports import.meta.env reads of keys that Vite never exposes because they miss every envPrefix and no define sets them.",
    category: "configuration",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/env-and-mode#env-variables",
    requires: { script: true },
    prefilter: { names: ["env"] },
  },
  create(ctx) {
    return {
      MemberExpression(node) {
        const name = importMetaEnvKey(node);
        if (!name || builtInEnvKeys.has(name) || isAssignmentTarget(node)) return;
        const contract = clientEnvContract(ctx, node);
        if (!contract || contract.exposes(name)) return;
        if (vitestEnvKeys.has(name) && owningProjectUsesVitest(ctx)) return;
        // Without host evidence VITE0009 reports secret-looking names as possibly exposed.
        if (contract.source === "config" && looksLikeSecretName(name)) return;
        const prefixes =
          contract.prefixes.map((prefix) => `"${prefix}"`).join(", ") || "none configured";
        const serverOnly = `Read ${name} in server-only code.`;
        const publicPrefix = contract.prefixes[0];
        ctx.report(
          diagnostics.VITE0030({
            why: `import.meta.env.${name} is undefined at runtime: Vite exposes only env variables whose names start with an envPrefix (${prefixes}) and keys set through define.`,
            fix:
              !publicPrefix || looksLikeSecretName(name)
                ? serverOnly
                : `If ${name} is public, rename it with the ${publicPrefix} prefix in both the .env file and the code. Otherwise, read it in server-only code.`,
          }),
          {
            ruleId: "vite/env/no-unprefixed-client-env",
            severity: ctx.severity,
            category: "configuration",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

interface ClientEnvContract {
  source: "host" | "config";
  prefixes: string[];
  exposes(name: string): boolean;
}

// Frameworks that load env into import.meta.env themselves, or set envPrefix from plugin hooks
// Doctor cannot read without the host config.
const ENV_OWNING_PACKAGES = new Set([
  "nuxt",
  "nitropack",
  "nitro",
  "astro",
  "@sveltejs/kit",
  "vike",
  "vite-plugin-ssr",
  "@analogjs/platform",
  "@builder.io/qwik-city",
  "@qwik.dev/router",
  "@solidjs/start",
  "@tanstack/react-start",
  "@tanstack/solid-start",
  "@react-router/dev",
  "@remix-run/dev",
  "@storybook/builder-vite",
  "electron-vite",
]);
const ENV_PLUGIN_RE =
  /import-meta-env|env-compatible|runtime-env|vite-plugin-(?:[\w-]*-)?env(?:ironment)?(?:-|$)/;
// Keys that published plugins set through their own config hook, such as @vitejs/plugin-legacy.
const PLUGIN_ENV_KEYS = new Set(["LEGACY"]);
const NUXT_CONFIG_CANDIDATES = [
  ...NUXT_CONFIG_FILES,
  ...["json", "jsonc", "json5", "yaml", "yml", "toml"].map(
    (extension) => `nuxt.config.${extension}`,
  ),
];
const NUXT_ENVIRONMENT_OVERRIDES = ["$development", "$production", "$test", "$env"];
const NON_CLIENT_PATH_RE =
  /(?:^|\/)(?:server|api|scripts|\.storybook)\/|\.stories\.[cm]?[jt]sx?$|\.server\.[cm]?[jt]sx?$/;

/**
 * What Vite puts on import.meta.env for the current client file, or null when Doctor cannot know:
 * the file is not client code, a framework owns env, or the config computes envPrefix or define.
 */
function clientEnvContract(ctx: RuleContext, node: Node): ClientEnvContract | null {
  const contract = fileClientEnvContract(ctx);
  if (contract && ctx.project.nuxt && nuxtServerOnlyEnvReads(ctx).has(node.start)) return null;
  return contract;
}

function fileClientEnvContract(ctx: RuleContext): ClientEnvContract | null {
  const path = ctx.file.relativePath;
  if (isViteConfigFile(path) || isLikelySsrFile(path) || NON_CLIENT_PATH_RE.test(path)) return null;
  if (ctx.project.framework === "nitro") return null;
  const nuxt = ctx.project.nuxt;
  if (ctx.project.framework === "nuxt" && !nuxt) return null;
  // Runtime evidence is untyped JSON from the Vite plugin; each field is checked before use.
  const runtime = ctx.project.runtimeEvidence?.vite as
    | { clientEnvAvailable?: unknown; nuxtAppSource?: { root?: unknown; appDir?: unknown } }
    | undefined;
  if (runtime?.clientEnvAvailable === false) return null;
  const nuxtRoot = nuxt && resolve(ctx.project.root, owningWorkspacePackage(ctx)?.root ?? ".");
  let appDir: string | undefined;
  if (nuxtRoot) {
    appDir = nuxtRoot === ctx.project.root ? nuxt.resolvedAppDir : undefined;
    const source = runtime?.nuxtAppSource;
    if (
      source?.root === nuxtRoot &&
      typeof source.appDir === "string" &&
      isAbsolute(source.appDir)
    ) {
      appDir ??= source.appDir;
    }
    appDir ??= staticNuxtEntry(ctx, nuxtRoot)?.appDir;
    if (!appDir || !isNuxtClientSource(ctx, appDir, nuxtRoot)) return null;
  }
  const exposure =
    envExposureEvidence(runtime, nuxtRoot ?? ctx.project.root) ??
    (appDir ? envExposureEvidence(runtime, appDir) : undefined);
  if (exposure) {
    if (exposure.hasObjectDefine) return null;
    return {
      source: "host",
      prefixes: exposure.prefixes,
      exposes: (name) =>
        exposure.defineKeys.includes(name) ||
        exposure.prefixes.some((prefix) => name.startsWith(prefix)),
    };
  }
  const configFile = nuxtRoot ? staticNuxtEntry(ctx, nuxtRoot)?.file : projectViteConfig(ctx);
  if (!configFile) return null;
  const key = `vite:client-env-contract:${configFile}`;
  let facts = ctx.cache.get<StaticEnvFacts | null>(key);
  if (facts === undefined) {
    facts = readStaticEnvFacts(ctx, configFile, nuxt ? appDir : undefined);
    ctx.cache.set(key, facts);
  }
  if (!facts) return null;
  const { prefixes, defineKeys } = facts;
  return {
    source: "config",
    prefixes,
    exposes: (name) =>
      PLUGIN_ENV_KEYS.has(name) ||
      defineKeys.includes(name) ||
      prefixes.some((prefix) => name.startsWith(prefix)),
  };
}

function staticNuxtEntry(ctx: RuleContext, root: string) {
  type Entry = { file?: string; appDir?: string } | null;
  const key = `vite:nuxt-config:${root}`;
  const cached = ctx.cache.get<Entry>(key);
  if (cached !== undefined) return cached;
  const files = NUXT_CONFIG_CANDIDATES.map((name) => resolve(root, name)).filter((file) =>
    ctx.fs.stat(file)?.isFile(),
  );
  let entry: Entry = null;
  if (!files.length) entry = { appDir: readNuxtAppSourceDirectory(ctx, root) };
  else if (files.length === 1 && NUXT_CONFIG_FILES.includes(basename(files[0]))) {
    const file = files[0];
    const text = ctx.fs.readText(file);
    if (text !== undefined)
      entry = { file, appDir: readNuxtAppSourceDirectory(ctx, root, { file, text }) };
  }
  ctx.cache.set(key, entry);
  return entry;
}

function nuxtServerOnlyEnvReads(ctx: RuleContext): Set<number> {
  return perFile(ctx, "vite:nuxt-server-env-reads", () => {
    // `ctx.sfc.descriptor` is typed `unknown` in core; it is the compiler-sfc descriptor.
    const descriptor = ctx.sfc?.descriptor as SFCDescriptor | undefined;
    const blocks = [descriptor?.script, descriptor?.scriptSetup].filter((block) => !!block);
    const scripts = blocks.length
      ? blocks.map((block) => ({
          scope: scriptScope(
            ctx,
            block.content,
            /^(?:jsx|tsx)$/i.test(block.lang ?? "") ? "tsx" : "ts",
          ),
          offset: block.loc.start.offset,
        }))
      : [{ scope: fileScriptScope(ctx), offset: 0 }];
    const serverOnly = new Set<number>();
    for (const { scope, offset } of scripts) {
      if (!scope) continue;
      const parents = scriptParents(scope);
      for (const node of parents.keys()) {
        if (
          importMetaEnvKey(node) &&
          excludesRuntime(parents, node, scope, "client", () => false)
        ) {
          serverOnly.add(offset + node.start);
        }
      }
    }
    return serverOnly;
  });
}

function isNuxtClientSource(ctx: RuleContext, appDir: string, root: string): boolean {
  if (ctx.file.sourceKind !== "app") return false;
  const path = relative(appDir, ctx.file.path);
  if (!path || path === ".." || path.startsWith("../") || path.endsWith(".server.vue"))
    return false;
  if (appDir !== root) return true;
  return (
    path.endsWith(".vue") ||
    /\.client\.[cm]?[jt]sx?$/.test(path) ||
    /^(?:components|composables|layouts|middleware|pages|plugins|utils)\//.test(path)
  );
}

function owningWorkspacePackage(ctx: RuleContext) {
  const { root, workspacePackages } = ctx.project;
  const path = relative(root, ctx.file.path);
  return (workspacePackages ?? [])
    .filter(({ root }) => root !== "." && path.startsWith(`${root}/`))
    .sort((left, right) => right.root.length - left.root.length)
    .at(0);
}

function owningProjectUsesVitest(ctx: RuleContext): boolean {
  const owner = owningWorkspacePackage(ctx);
  const projectRoot = ctx.project.root;
  const root = owner ? resolve(projectRoot, owner.root) : projectRoot;
  const key = `vite:uses-vitest:${root}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const localConfig = findConfig(ctx, root, VITEST_CONFIG_FILES);
  const usesVitest =
    declaresDependency(ctx, root, "vitest") ||
    (localConfig !== undefined && vitestConfigRoot(ctx, localConfig) === root) ||
    ((declaresDependency(ctx, root, "vite-plus") ||
      (root !== projectRoot && declaresDependency(ctx, projectRoot, "vite-plus"))) &&
      readTestConfig(ctx, root, VITE_CONFIG_FILES)?.test !== undefined) ||
    (root !== projectRoot && selectsVitestProject(ctx, projectRoot, root));
  ctx.cache.set(key, usesVitest);
  return usesVitest;
}

const VITEST_CONFIG_FILES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `vitest.config.${extension}`,
);
const VITEST_ROOT_CONFIG_FILES = [
  ...VITEST_CONFIG_FILES,
  ...VITEST_CONFIG_FILES.map((name) => name.replace("vitest.", "vite.")),
];

function declaresDependency(ctx: RuleContext, root: string, name: string): boolean {
  const manifest = ctx.fs.readJson(resolve(root, "package.json"));
  if (isRecord(manifest)) {
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = manifest[field];
      if (deps && typeof deps === "object" && Object.hasOwn(deps, name)) return true;
    }
  }
  return false;
}

function findConfig(ctx: RuleContext, dir: string, names: readonly string[]) {
  return names.map((name) => resolve(dir, name)).find((file) => ctx.fs.stat(file)?.isFile());
}

function readTestConfig(ctx: RuleContext, dir: string, names: readonly string[]) {
  const file = findConfig(ctx, dir, names);
  return file ? readVitestConfig(ctx, file) : undefined;
}

function readVitestConfig(ctx: RuleContext, file: string) {
  const text = ctx.fs.readText(file);
  const scope = text === undefined ? null : analyzeScript(text, "ts");
  if (!scope) return;
  const config = staticConfig(scope, "vitest");
  if (!config) return;
  const test = config.has("test") ? objectProperties(scope, config.get("test")) : undefined;
  if (test !== null) return { scope, config, test };
}

function vitestRootOption({
  scope,
  config,
  test,
}: NonNullable<ReturnType<typeof readVitestConfig>>) {
  const testRoot = test?.get("root");
  if (testRoot) {
    const path = staticString(resolveConst(scope, testRoot), TYPE_AND_PARENS);
    if (path !== "") return path;
  }
  const root = config.get("root");
  return root ? staticString(resolveConst(scope, root), TYPE_AND_PARENS) : ".";
}

function vitestConfigRoot(ctx: RuleContext, file: string): string | undefined {
  const config = readVitestConfig(ctx, file);
  const path = config && vitestRootOption(config);
  if (typeof path === "string") return resolve(dirname(file), path);
}

function selectedVitestRoot(ctx: RuleContext, path: string): string | undefined {
  const stat = ctx.fs.stat(path);
  if (stat?.isDirectory()) {
    const config = findConfig(ctx, path, VITEST_ROOT_CONFIG_FILES);
    return config ? vitestConfigRoot(ctx, config) : path;
  }
  if (stat?.isFile() && /^vite(?:st)?(?:\.[\w-]+)?\.config\./.test(basename(path))) {
    return vitestConfigRoot(ctx, path);
  }
}

function selectsVitestProject(ctx: RuleContext, dir: string, ownerRoot: string): boolean {
  const testConfig = readTestConfig(ctx, dir, VITEST_ROOT_CONFIG_FILES);
  if (!testConfig?.test) return false;
  const { scope, test } = testConfig;
  const rootPath = vitestRootOption(testConfig);
  if (rootPath === undefined) return false;
  const root = resolve(dir, rootPath);
  const projects = resolveConst(scope, test.get("projects"));
  if (projects?.type !== "ArrayExpression") return false;

  const entries = projects.elements.map((element) => resolveConst(scope, element));
  const paths = entries.flatMap((entry) => {
    const path = staticString(entry, TYPE_AND_PARENS);
    return path === undefined ? [] : [path.replace("<rootDir>", () => root)];
  });
  const exclude = [
    "**/node_modules/**",
    ...paths.filter((path) => path.startsWith("!")).map((path) => path.slice(1)),
  ];
  const matchesOwner = (path: string) => selectedVitestRoot(ctx, path) === ownerRoot;
  return (
    paths.some((path) => {
      if (path.startsWith("!")) return false;
      if (!/[*?{[()]/.test(path)) return matchesOwner(resolve(root, path));
      return ctx.fs.glob(path, { cwd: root, exclude }).some(matchesOwner);
    }) ||
    entries.some((entry) => {
      const project = objectProperties(scope, entry);
      const options = project && objectProperties(scope, project.get("test"));
      const path = staticString(
        resolveConst(scope, options?.get("root") ?? project?.get("root")),
        TYPE_AND_PARENS,
      );
      return path !== undefined && resolve(root, path) === ownerRoot;
    })
  );
}

function projectViteConfig(ctx: RuleContext): string | undefined {
  const { root } = ctx.project;
  const path = relative(root, ctx.file.path);
  if (path === ".." || path.startsWith("../")) return;
  const owner = owningWorkspacePackage(ctx);
  if (owner && owner.framework !== "vite" && owner.framework !== "vue") return;
  const configRoot = owner ? resolve(root, owner.root) : root;
  return findConfig(ctx, configRoot, VITE_CONFIG_FILES);
}

interface StaticEnvFacts {
  prefixes: string[];
  defineKeys: string[];
}

function readStaticEnvFacts(
  ctx: RuleContext,
  configFile: string,
  nuxtAppDir: string | undefined,
): StaticEnvFacts | null {
  const nuxt = nuxtAppDir !== undefined;
  for (const dir of new Set([dirname(configFile), ctx.project.root])) {
    const manifest = ctx.fs.readJson(resolve(dir, "package.json"));
    if (!isRecord(manifest)) continue;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = manifest[field];
      if (!deps || typeof deps !== "object") continue;
      if (
        Object.keys(deps).some(
          (name) =>
            (ENV_OWNING_PACKAGES.has(name) && !(nuxt && name === "nuxt")) ||
            ENV_PLUGIN_RE.test(name),
        )
      )
        return null;
    }
  }
  const text = ctx.fs.readText(configFile);
  if (text === undefined) return null;
  const scope = analyzeScript(text, "ts");
  if (!scope) return null;
  const exported = staticConfig(scope, nuxt ? "nuxt" : "vite");
  if (!exported) return null;
  if (nuxtAppDir !== undefined) {
    if (
      [
        "extends",
        "_extends",
        "_layers",
        "theme",
        "hooks",
        "rootDir",
        ...NUXT_ENVIRONMENT_OVERRIDES,
      ].some((key) => exported.has(key)) ||
      hasUnresolvedNuxtComposition(ctx, scope, exported, dirname(configFile), nuxtAppDir)
    )
      return null;
    if (exported.has("builder")) {
      const builder = staticString(resolveConst(scope, exported.get("builder")), TYPE_AND_PARENS);
      if (builder !== "vite" && builder !== "@nuxt/vite-builder") return null;
    }
  }
  const config = nuxt
    ? exported.has("vite")
      ? objectProperties(scope, exported.get("vite"))
      : new Map<string, Node>()
    : exported;
  if (!config || config.has("root") || (nuxt && config.has("$client"))) return null;
  for (const node of scope.ast.body) {
    if (node.type === "ImportDeclaration" && String(node.source.value).startsWith(".")) {
      const local = readRelativeModule(ctx, configFile, String(node.source.value));
      if (local === undefined || /\benvPrefix\b|\bdefine\b|import\.meta\.env\b/.test(local))
        return null;
    }
  }
  const prefixes = config.has("envPrefix")
    ? staticStrings(resolveConst(scope, config.get("envPrefix")))
    : ["VITE_"];
  const defines = clientDefineObjects(scope, config);
  if (!prefixes || prefixes.includes("") || !defines) return null;
  const defineKeys: string[] = [];
  for (const define of defines) {
    const entries = objectProperties(scope, define);
    if (!entries) return null;
    for (const name of entries.keys()) {
      if (name === "import.meta.env" || name === "import.meta") return null;
      if (name.startsWith("import.meta.env.")) defineKeys.push(name.slice(16));
    }
  }
  return { prefixes: [...new Set(prefixes)], defineKeys };
}

function hasUnresolvedNuxtComposition(
  ctx: RuleContext,
  scope: ScriptScope,
  config: Map<string, Node>,
  root: string,
  appDir: string,
): boolean {
  if (ctx.fs.exists(resolve(root, ".nuxtrc")) || autoRegisteredNuxtLayers(root, ctx.fs).length)
    return true;
  for (const key of ["modules", "_modules"]) {
    if (!config.has(key)) continue;
    const modules = resolveConst(scope, config.get(key));
    if (modules?.type !== "ArrayExpression" || modules.elements.length) return true;
  }
  const dirs = config.has("dir") ? objectProperties(scope, config.get("dir")) : undefined;
  if (dirs === null) return true;
  const modulesDir = dirs?.has("modules")
    ? staticString(resolveConst(scope, dirs.get("modules")), TYPE_AND_PARENS)
    : "modules";
  if (!modulesDir) return true;
  return [root, appDir].some((base) => {
    const path = resolve(base, modulesDir);
    const entries = ctx.fs.readDir(path);
    return entries ? entries.length > 0 : ctx.fs.exists(path);
  });
}

function readRelativeModule(ctx: RuleContext, from: string, specifier: string) {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [
    base,
    ...["ts", "mts", "js", "mjs"].flatMap((extension) => [
      `${base}.${extension}`,
      `${base}/index.${extension}`,
    ]),
  ]) {
    if (ctx.fs.stat(candidate)?.isFile()) return ctx.fs.readText(candidate);
  }
}

function staticStrings(node: Node | null | undefined): string[] | null {
  const value = staticString(node, TYPE_AND_PARENS);
  if (value !== undefined) return [value];
  if (node?.type !== "ArrayExpression") return null;
  const values = node.elements.map((element) => staticString(element, TYPE_AND_PARENS));
  return values.every((item) => item !== undefined) ? values : null;
}

function isAssignmentTarget(node: Node): boolean {
  const parent = parentOf(node);
  return (
    (parent?.type === "AssignmentExpression" && parent.left === node) ||
    (parent?.type === "UpdateExpression" && parent.argument === node) ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  );
}
