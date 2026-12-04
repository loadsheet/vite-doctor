import { parseSync, type Expression, type ObjectExpression, type Program } from "oxc-parser";
import { dirname, isAbsolute, join, resolve } from "pathe";
import {
  createRule,
  defineRulePack,
  type DoctorRule,
  type RuleContext,
  type RuleFileSystem,
  type TemplateRootNode,
} from "../../../core/index.js";
import { loadVueCompilerSfc } from "../../../core/internal/lazy-parsers.js";
import { splitByCase } from "../../../core/internal/split-by-case.js";
import { TemplateNodeType, walkTemplate } from "../../../core/rule-authoring.js";
import { propertyIdentifier, propertyName, type Node } from "../../../core/ast.js";
import { diagnostics } from "../diagnostics.js";

export const requireUAppRoot = createRule({
  meta: {
    id: "nuxt-ui/require-uapp-root",
    title: "Use UApp when Nuxt UI app services are used",
    category: "ui",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://ui.nuxt.com/docs/components/app#usage",
    requires: { script: true, nuxt: true },
    prefilter: { calls: ["useToast", "useOverlay"] },
  },
  create(ctx) {
    const usesAppService = /\b(useToast|useOverlay)\s*\(/.test(ctx.file.text);
    if (!usesAppService || isPackageModuleRuntimeFile(ctx)) return;
    const layers = shellLayers(ctx);
    const { pascalTag, matches } = appProviderTags(ctx.fs, layers);
    if (projectHasUAppRoot(ctx, layers, matches) || hasUAppProvider(ctx.file.templateAst, matches))
      return;
    let reported = false;
    return {
      CallExpression(node) {
        if (
          reported ||
          (!ctx.helpers.isCall(node, "useToast") && !ctx.helpers.isCall(node, "useOverlay"))
        )
          return;
        reported = true;
        ctx.report(
          diagnostics.NUXT0015({
            why: "Nuxt UI toast and overlay services require the Nuxt UI App component as a root provider.",
            fix: pascalTag
              ? `Wrap the app shell with <${pascalTag}> before using useToast() or useOverlay().`
              : "Wrap the app shell with the Nuxt UI App component using the configured prefix.",
          }),
          {
            ruleId: "nuxt-ui/require-uapp-root",
            severity: "warn",
            category: "ui",
            file: ctx.file.path,
            range: ctx.range(node),
          },
        );
      },
    };
  },
});

const rules: DoctorRule[] = [requireUAppRoot];

export const nuxtUiRulePack = defineRulePack({
  name: "vite-doctor/nuxt-ui",
  version: "0.0.0",
  activation: { nuxt: ">=4", packages: ["@nuxt/ui"], modules: ["@nuxt/ui"] },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});

const NUXT_CONFIG_FILES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `nuxt.config.${extension}`,
);
const EXTENDS_ALIASES = ["~~", "@@", "~", "@"];

type ProviderTag = (tag: string) => boolean;

function appProviderTags(
  fs: RuleFileSystem,
  layers: ShellLayer[],
): {
  pascalTag?: string;
  matches: ProviderTag;
} {
  const prefix = uiPrefix(fs, layers);
  if (prefix === null)
    return {
      matches: (tag) => /^(?:App|app|\p{Lu}[\p{L}\p{N}_]*App|[\p{L}\p{N}_-]+-app)$/u.test(tag),
    };
  const segments = splitByCase(prefix).filter((part) => !/^\(.*\)$/.test(part.trim()));
  const last = segments.at(-1);
  if (last?.toLowerCase() === "app") {
    segments.pop();
    if (segments.at(-1) === last) segments.pop();
  }
  segments.push("App");
  const pascalTag = segments.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
  const kebabTag = segments.join("-").toLowerCase();
  return { pascalTag, matches: (tag) => tag === pascalTag || tag === kebabTag };
}

/** Inline options override merged `ui` options; Nuxt registers modules from layers in reverse priority. */
function uiPrefix(fs: RuleFileSystem, layers: ShellLayer[]): string | null {
  const options = layers.map((layer) =>
    layer === "unresolved" ? null : (layer.config ?? readLayerConfig(fs, layer.root)),
  );
  for (const config of options.toReversed()) {
    if (!config || config.inlineUi === null) return null;
    if (config.inlineUi) {
      if (config.inlineUi.prefix !== undefined) return config.inlineUi.prefix;
      break;
    }
  }
  for (const config of options) {
    if (!config) return null;
    if (config.uiPrefix !== undefined) return config.uiPrefix;
  }
  return "U";
}

function isPackageModuleRuntimeFile(ctx: RuleContext): boolean {
  const file = resolve(ctx.project.root, ctx.file.path);
  return (ctx.project.nuxtModuleDefinitions ?? []).some(
    ({ kind, runtimeDir }) =>
      kind === "package" && runtimeDir !== undefined && file.startsWith(`${resolve(runtimeDir)}/`),
  );
}

/** One Nuxt layer and its source directories, or a layer Doctor cannot read. */
type ShellLayer = { root: string; dirs: string[]; config?: LayerConfig } | "unresolved";

/** Statically readable layer options; `null` marks a value Doctor cannot evaluate. */
interface LayerConfig {
  srcDir: string | undefined | null;
  extends: string[] | null;
  uiPrefix?: string | null;
  inlineUi?: { prefix: string | undefined | null } | null;
}

/**
 * True when the app shell Nuxt resolves across the project's layers renders UApp, or when a layer
 * or shell file that could supply it cannot be read, because a provider there would be invisible.
 */
function projectHasUAppRoot(ctx: RuleContext, layers: ShellLayer[], tags: ProviderTag): boolean {
  const app = findShellFile(ctx, layers, "app.vue");
  if (app === "unresolved") return true;
  if (app) {
    const source = ctx.fs.readText(app);
    if (source === undefined || hasUAppTemplate(source, tags)) return true;
    if (/<NuxtLayout\b/i.test(source)) {
      const layout = findShellFile(ctx, layers, "layouts/default.vue");
      if (layout === "unresolved") return true;
      if (layout) {
        const layoutSource = ctx.fs.readText(layout);
        if (layoutSource === undefined || hasUAppTemplate(layoutSource, tags)) return true;
      }
    }
    return false;
  }
  const layout = findShellFile(ctx, layers, "layouts/default.vue");
  if (layout === "unresolved") return true;
  if (!layout) return false;
  const source = ctx.fs.readText(layout);
  return source === undefined || hasUAppTemplate(source, tags);
}

function findShellFile(
  ctx: RuleContext,
  layers: ShellLayer[],
  file: string,
): string | "unresolved" | undefined {
  for (const layer of layers) {
    if (layer === "unresolved") return "unresolved";
    const path = layer.dirs
      .map((dir) => join(dir, file))
      .find((candidate) => ctx.fs.exists(candidate));
    if (path) return path;
  }
  return undefined;
}

function shellLayers(ctx: RuleContext): ShellLayer[] {
  const resolved = ctx.project.nuxt?.layers ?? [];
  // Manifest layers come from Nuxt's own resolution, in priority order with their srcDir.
  if (resolved.some((layer) => layer.srcDir))
    return [...resolved]
      .sort((a, b) => a.priority - b.priority)
      .map((layer) => {
        const root = resolve(ctx.project.root, layer.root);
        if (!ctx.fs.exists(root)) return "unresolved";
        return { root, dirs: [resolve(ctx.project.root, layer.srcDir ?? layer.root)] };
      });
  return staticLayers(ctx.fs, resolve(ctx.project.root, resolved[0]?.root ?? "."));
}

/**
 * Nuxt's layer order without a manifest: the project, its `layers/*` (Z before A, but those named
 * in `extends` first and in that order), then the remaining `extends`. Each layer is followed by
 * the layers it extends.
 */
function staticLayers(fs: RuleFileSystem, projectRoot: string): ShellLayer[] {
  const layers: ShellLayer[] = [];
  const seen = new Set<string>();
  const visit = (root: string, config = readLayerConfig(fs, root)) => {
    if (seen.has(root)) return;
    seen.add(root);
    layers.push(shellLayer(root, config));
    for (const layer of extendedLayers(fs, projectRoot, root, config)) {
      if (layer) visit(layer);
      else layers.push("unresolved");
    }
  };
  const config = readLayerConfig(fs, projectRoot);
  seen.add(projectRoot);
  layers.push(shellLayer(projectRoot, config));
  const local = (fs.readDir(join(projectRoot, "layers")) ?? [])
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(projectRoot, "layers", entry.name))
    .sort((a, b) => b.localeCompare(a));
  for (const layer of local) visit(layer);
  const extended = extendedLayers(fs, projectRoot, projectRoot, config);
  for (const layer of extended) {
    if (layer) visit(layer);
    else layers.push("unresolved");
  }
  const listed = extended.filter((layer) => layer !== undefined);
  const slots = layers.flatMap((layer, index) =>
    layer !== "unresolved" && local.includes(layer.root) ? [index] : [],
  );
  const rank = (layer: ShellLayer) => {
    const index = layer === "unresolved" ? -1 : listed.indexOf(layer.root);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const ordered = slots.map((slot) => layers[slot]).sort((a, b) => rank(a) - rank(b));
  slots.forEach((slot, index) => {
    layers[slot] = ordered[index];
  });
  return layers;
}

function shellLayer(root: string, config: LayerConfig | null): ShellLayer {
  if (!config || config.srcDir === null) return "unresolved";
  return {
    root,
    dirs: config.srcDir ? [resolve(root, config.srcDir)] : [join(root, "app"), root],
    config,
  };
}

/** Roots of the layers a config extends; an entry Doctor cannot resolve is `undefined`. */
function extendedLayers(
  fs: RuleFileSystem,
  projectRoot: string,
  root: string,
  config: LayerConfig | null,
): Array<string | undefined> {
  if (!config || !config.extends) return [undefined];
  return config.extends.map((entry) => resolveLayer(fs, projectRoot, root, entry));
}

function readLayerConfig(fs: RuleFileSystem, root: string): LayerConfig | null {
  for (const name of NUXT_CONFIG_FILES) {
    const file = join(root, name);
    const text = fs.readText(file);
    if (text === undefined) {
      if (fs.exists(file)) return null;
      continue;
    }
    const config = configObject(file, text);
    if (!config) return null;
    const srcDir = configOption(config, "srcDir");
    const extended = configOption(config, "extends");
    const entries: Array<string | null> =
      extended === undefined
        ? []
        : extended?.type === "ArrayExpression"
          ? extended.elements.map(stringValue)
          : [stringValue(extended)];
    const hasEnvironmentOverrides = ["$env", "$development", "$production", "$test"].some(
      (key) => configOption(config, key) !== undefined,
    );
    return {
      srcDir: srcDir === undefined ? undefined : stringValue(srcDir),
      extends: entries.every((entry): entry is string => entry !== null) ? entries : null,
      uiPrefix: hasEnvironmentOverrides ? null : prefixOption(configOption(config, "ui")),
      inlineUi: hasEnvironmentOverrides ? null : inlineUiOptions(configOption(config, "modules")),
    };
  }
  return { srcDir: undefined, extends: [] };
}

function prefixOption(ui: Node | null | undefined): string | undefined | null {
  if (ui === undefined || (ui?.type === "Literal" && ui.value === null)) return undefined;
  if (ui?.type !== "ObjectExpression") return null;
  const prefix = configOption(ui, "prefix");
  if (prefix === undefined || (prefix?.type === "Literal" && prefix.value === null))
    return undefined;
  return stringValue(prefix);
}

function inlineUiOptions(modules: Expression | null | undefined): LayerConfig["inlineUi"] {
  if (modules === undefined) return undefined;
  if (modules?.type !== "ArrayExpression") return null;
  for (const entry of modules.elements) {
    if (!entry || (entry.type === "Literal" && !entry.value)) continue;
    const tuple = entry.type === "ArrayExpression";
    const name = stringValue(tuple ? entry.elements[0] : entry);
    if (name === null) return null;
    if (name === "@nuxt/ui") return { prefix: prefixOption(tuple ? entry.elements[1] : undefined) };
  }
  return undefined;
}

/** The object passed to `defineNuxtConfig()` or exported directly. */
function configObject(file: string, text: string): ObjectExpression | null {
  let program: Program;
  try {
    const parsed = parseSync(file, text, { sourceType: "module", lang: "ts" });
    if (parsed.errors.length) return null;
    program = parsed.program;
  } catch {
    return null;
  }
  for (const statement of program.body) {
    let node: Node | undefined =
      statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement.type === "ExpressionStatement" &&
            statement.expression.type === "AssignmentExpression" &&
            statement.expression.left.type === "MemberExpression" &&
            statement.expression.left.object.type === "Identifier" &&
            statement.expression.left.object.name === "module" &&
            propertyIdentifier(statement.expression.left) === "exports"
          ? statement.expression.right
          : undefined;
    if (!node) continue;
    while (
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "ParenthesizedExpression"
    )
      node = node.expression;
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "defineNuxtConfig" &&
      node.arguments.length === 1
    )
      node = node.arguments[0];
    return node.type === "ObjectExpression" ? node : null;
  }
  return null;
}

/** A top-level option value, `undefined` when absent, or `null` when a spread could set it. */
function configOption(config: ObjectExpression, key: string): Expression | null | undefined {
  let value: Expression | undefined;
  let dynamic = false;
  for (const property of config.properties) {
    if (property.type !== "Property" || property.computed) {
      // A later spread or computed key may override an earlier explicit value.
      // Keep the option unresolved until a subsequent explicit assignment wins.
      value = undefined;
      dynamic = true;
    } else if (propertyName(property) === key) {
      value = property.value;
      dynamic = false;
    }
  }
  return value ?? (dynamic ? null : undefined);
}

function stringValue(node: Node | null | undefined): string | null {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length)
    return node.quasis.at(0)?.value.cooked ?? null;
  return null;
}

function resolveLayer(
  fs: RuleFileSystem,
  projectRoot: string,
  root: string,
  entry: string,
): string | undefined {
  // Nuxt resolves these aliases in `extends` against the project root.
  const alias = EXTENDS_ALIASES.find((name) => entry === name || entry.startsWith(`${name}/`));
  const local = alias
    ? join(projectRoot, entry.slice(alias.length + 1))
    : entry.startsWith(".") || isAbsolute(entry)
      ? resolve(root, entry)
      : undefined;
  if (local) return fs.exists(local) ? local : undefined;
  if (/^[a-z][\w+.-]*:/i.test(entry)) return undefined;
  for (let dir = root; ; dir = dirname(dir)) {
    const layer = join(dir, "node_modules", entry);
    if (fs.exists(join(layer, "package.json"))) return layer;
    if (dirname(dir) === dir) return undefined;
  }
}

function hasUAppTemplate(source: string | undefined, tags: ProviderTag): boolean {
  if (source === undefined) return false;
  return hasUAppProvider(
    // Boundary: compiler-sfc's RootNode is the tree core's TemplateRootNode describes.
    loadVueCompilerSfc().parse(source).descriptor.template?.ast as TemplateRootNode | undefined,
    tags,
  );
}

function hasUAppProvider(root: TemplateRootNode | null | undefined, tags: ProviderTag): boolean {
  let found = false;
  if (root)
    walkTemplate(root, (node) => {
      found ||= node.type === TemplateNodeType.ELEMENT && node.tagType === 1 && tags(node.tag);
    });
  return found;
}
