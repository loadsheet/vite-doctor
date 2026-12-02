import { basename, dirname, isAbsolute, relative, resolve } from "pathe";
import { subset, validRange } from "semver";
import type { RuleContext, TemplateAstNode, TemplateRootNode } from "../../../../core/index.js";
import { loadVueCompilerSfc } from "../../../../core/internal/lazy-parsers.js";
import { createVueScriptForParsing, parseVueScriptsResult } from "../../../../core/internal/sfc.js";
import {
  SFC_TEMPLATE_PARSE_OPTIONS,
  TemplateNodeType,
  findTemplateAttribute,
  findTemplateDirective,
  templateAstFromDescriptor,
  walkTemplate,
} from "../../../../core/internal/template.js";
import { parseScriptScope, type ScriptScope } from "../../../../core/internal/script-scope.js";
import {
  autoRegisteredNuxtLayers,
  readExportedNuxtOption,
} from "../../../../core/internal/runtime-graph.js";
import { owningWorkspacePackage } from "../../../../core/internal/workspace-packages.js";
import {
  findLocalStateWrites,
  stateCollections,
} from "../../../../core/internal/shared-state-writes.js";
import { propertyName, unwrapTs, vueApiCall } from "./vue-api.js";
import { camelize } from "./component-usage.js";
import { collectTemplateNames } from "./template-reads.js";
import { walkScriptLocal, type AnyNode } from "./shared.js";

/** What Doctor read about the local state one component instance keeps. */
export type ComponentState =
  | { kind: "stateful"; file: string; evidence: string }
  | { kind: "unknown"; file?: string; evidence: string }
  | { kind: "stateless"; file: string };

const STATE_APIS = new Set([
  "ref",
  "shallowRef",
  "reactive",
  "shallowReactive",
  "customRef",
  "defineModel",
]);
const FORM_CONTROLS = new Set(["input", "textarea", "select"]);
const STATELESS_INPUT_TYPES = new Set(["hidden", "button", "submit", "reset", "image"]);
const STATEFUL_BUILT_INS = new Set([
  "Transition",
  "transition",
  "TransitionGroup",
  "transition-group",
  "KeepAlive",
  "keep-alive",
]);
// Words in a component name that promise input, selection or open state, such as UInput or
// SelectMenu. Doctor reports components it cannot read only when their name says this.
const STATEFUL_NAME_WORDS = new Set([
  "Input",
  "Textarea",
  "Select",
  "Checkbox",
  "Radio",
  "Switch",
  "Toggle",
  "Slider",
  "Editor",
  "Combobox",
  "Autocomplete",
  "Accordion",
  "Collapsible",
  "Disclosure",
  "Details",
  "Tabs",
  "Form",
]);
const LAYOUT_NAME_SUFFIXES = new Set(["Label", "Wrapper"]);
const MAX_DEPTH = 4;

/** Whether a native element is a form control that keeps typed text, a choice, or focus. */
export function isStatefulControl(element: AnyNode): boolean {
  if (element.tagType !== 0 || !FORM_CONTROLS.has(element.tag)) return false;
  if (element.tag !== "input") return true;
  const type = findTemplateAttribute(element, "type")?.value?.content.trim().toLowerCase();
  return !type || !STATELESS_INPUT_TYPES.has(type);
}

/** Whether a native element keeps state of its own, such as typed text or an open `<details>`. */
function nativeElementState(element: AnyNode): string | undefined {
  if (element.tagType !== 0) return undefined;
  if (isStatefulControl(element)) return `<${element.tag}>`;
  if (element.tag === "details") return "<details>";
  if (findTemplateAttribute(element, "contenteditable")) return "contenteditable";
  return undefined;
}

/** Whether a component name promises state, for components whose source Doctor cannot read. */
export function nameSuggestsState(tag: string): boolean {
  const words = pascalCase(tag).match(/[A-Z][a-z0-9]*/g) ?? [];
  const suffix = words.at(-1);
  if (!suffix || LAYOUT_NAME_SUFFIXES.has(suffix)) return false;
  if (suffix === "Group" && words.at(-2) === "Input") return false;
  return words.some((word) => STATEFUL_NAME_WORDS.has(word));
}

/**
 * The SFC a template tag renders, through a relative `.vue` import of `program` or the Nuxt
 * component registry, or `undefined` when Doctor cannot tell.
 */
export function resolveComponentFile(
  ctx: RuleContext,
  program: AnyNode,
  fromFile: string,
  tag: string,
): string | undefined {
  const candidates = new Set([tag, camelize(tag), pascalCase(tag)]);
  for (const statement of program?.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const source = statement.source?.value;
    const specifier = (statement.specifiers ?? []).find((item: AnyNode) =>
      candidates.has(item.local?.name),
    );
    if (!specifier) continue;
    if (specifier.type !== "ImportDefaultSpecifier") return undefined;
    if (typeof source !== "string" || !source.endsWith(".vue")) return undefined;
    if (source.startsWith(".")) return resolve(dirname(fromFile), source);
    return isAbsolute(source) ? source : undefined;
  }
  if (!/^[A-Z]|-/.test(tag)) return undefined;
  const name = pascalCase(tag).replace(/^Lazy(?=[A-Z])/, "");
  for (const entry of ctx.project.nuxt?.components.values() ?? []) {
    if (typeof entry?.name !== "string" || typeof entry.file !== "string") continue;
    if (pascalCase(entry.name) !== name || !entry.file.endsWith(".vue")) continue;
    return isAbsolute(entry.file) ? entry.file : resolve(ctx.project.root, entry.file);
  }
  return undefined;
}

/**
 * The local state one instance of the SFC keeps: Vue state in `<script setup>` or `setup()`,
 * Options API `data`, `defineModel()`, `v-model`, native controls, `<details>`, transitions, or a
 * child component that keeps state. A ref the template binds as `ref="name"` is a DOM handle, not
 * state, and refs in a plain `<script>` are shared by every instance.
 */
export function componentState(
  ctx: RuleContext,
  file: string,
  seen: Set<string> = new Set(),
): ComponentState {
  // Both the remaining depth and cycle exclusions affect recursive conclusions.
  const key = `vue/component-state:${JSON.stringify([file, [...seen].sort()])}`;
  const cached = ctx.cache.get<ComponentState>(key);
  if (cached) return cached;
  if (seen.has(file) || seen.size >= MAX_DEPTH) return { kind: "stateless", file };
  seen.add(file);
  const state = readComponentState(ctx, file, seen);
  seen.delete(file);
  ctx.cache.set(key, state);
  return state;
}

function readComponentState(ctx: RuleContext, file: string, seen: Set<string>): ComponentState {
  const name = basename(file);
  const text = ctx.fs.readText(file);
  if (text === undefined)
    return { kind: "unknown", file, evidence: `Doctor could not read ${name}` };
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  const scripts = parseVueScriptsResult(file, descriptor, text);
  const template = templateAstFromDescriptor(descriptor);
  if (errors.length || scripts.incomplete || (descriptor.template && !template))
    return { kind: "unknown", file, evidence: `Doctor could not parse ${name}` };

  const templateRefs = new Set<string>();
  if (template)
    walkTemplate(template as TemplateAstNode, (node) => {
      if (node.type !== TemplateNodeType.ELEMENT) return;
      const ref = findTemplateAttribute(node, "ref")?.value?.content;
      if (ref) templateRefs.add(ref);
    });

  const script = createVueScriptForParsing(descriptor, text);
  const scope = parseScriptScope(script.text, {
    sourceType: "module",
    dialect: script.lang === "tsx" || script.lang === "jsx" ? script.lang : "ts",
  });
  const scriptEvidence = scriptState(ctx, file, text, scope, descriptor, templateRefs, template);
  if (scriptEvidence) return { kind: "stateful", file, evidence: scriptEvidence };

  let unknown: string | undefined;
  let stateful: string | undefined;
  if (template)
    walkTemplate(template as TemplateAstNode, (node) => {
      if (stateful || node.type !== TemplateNodeType.ELEMENT) return;
      if (findTemplateDirective(node, "model")) {
        stateful = "v-model";
        return;
      }
      const native = nativeElementState(node);
      if (native) {
        stateful = native;
        return;
      }
      if (node.tagType !== 1) return;
      if (STATEFUL_BUILT_INS.has(node.tag)) {
        stateful = `<${node.tag}>`;
        return;
      }
      const child = resolveComponentFile(ctx, scripts.ast, file, node.tag);
      if (!child) {
        if (nameSuggestsState(node.tag))
          unknown ??= `<${node.tag}>, which Doctor could not read and whose name says it holds input or open state`;
        return;
      }
      const state = componentState(ctx, child, seen);
      if (state.kind === "stateful")
        stateful = `<${node.tag}>, which keeps it in ${state.evidence}`;
      else if (state.kind === "unknown") unknown ??= `<${node.tag}>: ${state.evidence}`;
    });
  if (stateful) return { kind: "stateful", file, evidence: stateful };
  if (unknown) return { kind: "unknown", file, evidence: unknown };
  return { kind: "stateless", file };
}

function scriptState(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  descriptor: AnyNode,
  templateRefs: Set<string>,
  template: TemplateRootNode | null,
): string | undefined {
  const setup = descriptor.scriptSetup?.loc;
  const inSetupBlock = (node: AnyNode) =>
    !!setup && node.start >= setup.start.offset && node.end <= setup.end.offset;
  let templateWrites: ReturnType<typeof collectTemplateNames>["writes"] | undefined;
  const hasTemplateWrite = (name: string) =>
    (templateWrites ??= collectTemplateNames(template).writes).has(name);
  let propsDestructure: { value: boolean | undefined } | undefined;
  // An unknown compiler setting cannot prove that a destructured prop read is a snapshot.
  const hasReactivePropsDestructure = () =>
    (propsDestructure ??= { value: reactivePropsDestructure(ctx, file) }).value !== false;
  let evidence: string | undefined;
  const visit = (node: AnyNode, parent: AnyNode, perInstance: boolean) => {
    if (evidence || !node || typeof node.type !== "string") return;
    if (
      node.type === "Property" &&
      !node.computed &&
      ["setup", "data"].includes(node.key?.name ?? node.key?.value) &&
      isFunction(node.value)
    ) {
      if ((node.key.name ?? node.key.value) === "data" && !inSetupBlock(node)) {
        evidence = "data()";
        return;
      }
      perInstance = true;
    }
    const api =
      node.type === "CallExpression" ? vueApiCall(scope, node.callee, STATE_APIS) : undefined;
    if (
      api &&
      (perInstance || inSetupBlock(node)) &&
      !isTemplateRef(node, parent, templateRefs, api) &&
      !(
        api === "reactive" &&
        inSetupBlock(node) &&
        isDerivedContainer(
          ctx,
          file,
          text,
          scope,
          node,
          parent,
          inSetupBlock,
          hasTemplateWrite,
          hasReactivePropsDestructure,
        )
      )
    ) {
      evidence = `${api}()`;
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key.startsWith("_")) continue;
      for (const child of Array.isArray(value) ? value : [value])
        if (child && typeof child === "object") visit(child, node, perInstance);
    }
  };
  visit(scope.ast, undefined, false);
  return evidence;
}

const DERIVED_REFS = new Set(["computed", "useTemplateRef"]);
const PROPS_MACROS = new Set(["defineProps", "withDefaults"]);

/**
 * `true` when destructured props compile to live reads, `false` when the project provably compiles
 * them to setup-time snapshots, and `undefined` when the effective compiler setting is unknown.
 */
function reactivePropsDestructure(ctx: RuleContext, file: string): boolean | undefined {
  const { project } = ctx;
  const packages = project.workspacePackages ?? [];
  const owner = owningWorkspacePackage(packages, relative(project.root, file));
  const ownerPackage = packages.find((item) => item.root === owner);
  const workspaceNuxt = project.workspaceNuxt?.find((item) => item.root === owner);
  const ownsProjectRuntime = owner === (project.runtimeGraphRoot ?? ".");
  const graph =
    project.workspaceRuntimeGraphs?.[owner] ??
    workspaceNuxt?.runtimeGraph ??
    (ownsProjectRuntime ? project.runtimeGraph : undefined);
  const vue = graph?.packages.vue;
  const version = vue?.version ?? ownerPackage?.packages.vue ?? vue?.declaration;
  const vueDefault =
    !version || !validRange(version)
      ? undefined
      : subset(version, ">=3.5.0 <4")
        ? true
        : subset(version, "<3.5.0")
          ? false
          : undefined;

  const key = `vue/reactive-props-destructure:${owner}`;
  const cached = ctx.cache.get<{ value: boolean | undefined }>(key);
  if (cached) return cached.value;
  const value = combineSettings(
    [".", ...(owner === "." ? [] : [owner])].map((root) => {
      const cwd = resolve(project.root, root);
      const nuxtConfigs = ctx.fs.glob("nuxt.config.{js,mjs,ts,cjs,mts,cts}", { cwd });
      const nuxt = graph?.packages.nuxt;
      const nuxtVersion = nuxt?.version ?? ownerPackage?.packages.nuxt ?? nuxt?.declaration;
      if (
        nuxtConfigs.length ||
        (root === owner &&
          (nuxt || nuxtVersion || workspaceNuxt || (ownsProjectRuntime && project.nuxt)))
      ) {
        const nuxtDefault =
          !nuxtVersion || !validRange(nuxtVersion)
            ? undefined
            : subset(nuxtVersion, "<3.13.2")
              ? false
              : subset(nuxtVersion, ">=3.13.2 <5")
                ? true
                : undefined;
        // Nuxt passes its own Vue options to Vite and ignores a standalone Vite config.
        return nuxtPropsDestructure(ctx, cwd, nuxtConfigs, nuxtDefault);
      }
      const viteConfigs = ctx.fs.glob("vite.config.{js,mjs,ts,cjs,mts,cts}", { cwd });
      if (!viteConfigs.length) return vueDefault;
      return combineSettings(
        viteConfigs.map((path) => vitePropsDestructure(ctx.fs.readText(path), vueDefault)),
      );
    }),
  );
  ctx.cache.set(key, { value });
  return value;
}

/** A proven opt-out anywhere wins; otherwise any unknown setting leaves the result unknown. */
function combineSettings(settings: (boolean | undefined)[]): boolean | undefined {
  if (settings.includes(false)) return false;
  return settings.includes(undefined) ? undefined : true;
}

function literalSetting(value: AnyNode): boolean | undefined {
  const node = unwrapTs(value);
  return node?.type === "Literal" && typeof node.value === "boolean" ? node.value : undefined;
}

function vitePropsDestructure(
  source: string | undefined,
  vueDefault: boolean | undefined,
): boolean | undefined {
  if (source === undefined) return undefined;
  try {
    // @vitejs/plugin-vue prefers `features.propsDestructure` over `script.propsDestructure`.
    const features: (boolean | undefined)[] = [];
    const others: (boolean | undefined)[] = [];
    const owners = new Map<AnyNode, string | undefined>();
    walkScriptLocal(parseScriptScope(source, { sourceType: "module" }).ast, (node) => {
      if (node.type !== "Property") return;
      const value = unwrapTs(node.value);
      if (value?.type === "ObjectExpression")
        for (const child of value.properties) owners.set(child, propertyName(node.key));
      if (propertyName(node.key) === "propsDestructure")
        (owners.get(node) === "features" ? features : others).push(literalSetting(node.value));
    });
    if (features.length) return combineSettings(features);
    return others.length ? combineSettings(others) : vueDefault;
  } catch {
    return undefined;
  }
}

/**
 * Nuxt deep-merges the app config over its auto-registered layers (a later layer name wins), then
 * resolves Vite's `features.propsDestructure` from `vue.script.propsDestructure ??
 * vue.propsDestructure` unless the feature flag is set. `vite.$client` and `vite.$server` override
 * it per build only without the Environment API. Modules, hooks, and extended layers can still change the result, so with any of
 * them present only an explicit setting is conclusive.
 */
const NUXT_PROPS_DESTRUCTURE_PATHS = [
  ["vite", "$client", "vue", "features", "propsDestructure"],
  ["vite", "$server", "vue", "features", "propsDestructure"],
  ["vite", "vue", "features", "propsDestructure"],
  ["vue", "script", "propsDestructure"],
  ["vue", "propsDestructure"],
] as const;

function nuxtPropsDestructure(
  ctx: RuleContext,
  root: string,
  configs: string[],
  nuxtDefault: boolean | undefined,
): boolean | undefined {
  const app = configs.map((file) => nuxtConfigPropsDestructure(ctx, file, false));
  const layers = autoRegisteredNuxtLayers(root, ctx.fs)
    .sort((a, b) => b.localeCompare(a))
    .flatMap((layer) =>
      ctx.fs
        .glob("nuxt.config.{js,mjs,ts,cjs,mts,cts}", { cwd: resolve(root, "layers", layer) })
        .map((file) => nuxtConfigPropsDestructure(ctx, file, true)),
    );
  const modules = ctx.fs.readDir(resolve(root, "modules"));
  const extensible =
    [...app, ...layers].some((config) => !config || config.extensible) ||
    modules?.some((entry) => entry.isDirectory() || /\.[cm]?[jt]s$/.test(entry.name));
  // Other builders resolve these options in a different order.
  if ([...app, ...layers].some((config) => !config || config.builder)) return undefined;
  const effective = (...indexes: number[]) => {
    for (const index of [...indexes, 2, 3, 4]) {
      const value = [...app, ...layers]
        .map((config) => config?.values[index])
        .find((value) => value !== undefined);
      if (value !== undefined) return value ?? undefined;
    }
    return extensible ? undefined : nuxtDefault;
  };
  const shared = effective();
  const environmentApi = nuxtEnvironmentApi([...app, ...layers], extensible);
  if (environmentApi) return shared;
  const client = effective(0);
  const server = effective(1);
  if (environmentApi === false) return client === server ? client : undefined;
  return client === shared && server === shared ? shared : undefined;
}

/**
 * With `experimental.viteEnvironmentApi`, which defaults on for `future.compatibilityVersion` 5,
 * Nuxt builds one Vue plugin from the shared options; without it, each build gets its own
 * `$client` or `$server` options. `undefined` means Doctor cannot tell which.
 */
function nuxtEnvironmentApi(
  configs: (NuxtPropsDestructureConfig | undefined)[],
  extensible: boolean | undefined,
): boolean | undefined {
  const first = (key: "environmentApi" | "compatibilityVersion") =>
    configs.map((config) => config?.[key]).find((value) => value !== undefined);
  if (extensible) return undefined;
  const explicit = first("environmentApi");
  if (explicit !== undefined) return typeof explicit === "boolean" ? explicit : undefined;
  const version = first("compatibilityVersion");
  if (version === undefined) return false;
  return typeof version === "number" ? version >= 5 : undefined;
}

type NuxtPropsDestructureConfig = {
  values: (boolean | null | undefined)[];
  extensible: boolean;
  builder: boolean;
  environmentApi: boolean | null | undefined;
  compatibilityVersion: number | null | undefined;
};

/**
 * Reads each path in `NUXT_PROPS_DESTRUCTURE_PATHS`: a boolean literal, `null` when the value is
 * not a literal, or `undefined` when it is absent. Returns `undefined` when the config is unreadable.
 */
function nuxtConfigPropsDestructure(
  ctx: RuleContext,
  file: string,
  isLayer: boolean,
): NuxtPropsDestructureConfig | undefined {
  const source = ctx.fs.readText(file);
  if (source === undefined) return undefined;
  const option = (name: string, ...path: string[]) =>
    readExportedNuxtOption(file, source, name, path, true);
  const values = NUXT_PROPS_DESTRUCTURE_PATHS.map(([name, ...path]) => {
    const value = option(name, ...path);
    if (value === undefined) return undefined;
    const node = value && unwrapTs(value);
    return node?.type === "Literal" && typeof node.value === "boolean" ? node.value : null;
  });
  const extensible =
    ["extends", "modules", "_modules"].some((name) => {
      const value = option(name);
      return value !== undefined && !(value?.type === "ArrayExpression" && !value.elements.length);
    }) ||
    option("hooks") !== undefined ||
    (!isLayer && option("dir", "modules") !== undefined);
  const builder = option("builder");
  const builderName = builder && unwrapTs(builder);
  const viteBuilder =
    builderName?.type === "Literal" &&
    (builderName.value === "vite" || builderName.value === "@nuxt/vite-builder");
  const literal = (value: AnyNode, type: "boolean" | "number") => {
    if (value === undefined) return undefined;
    const node = value && unwrapTs(value);
    return node?.type === "Literal" && typeof node.value === type ? node.value : null;
  };
  return {
    values,
    extensible,
    builder: builder !== undefined && !viteBuilder,
    environmentApi: literal(option("experimental", "viteEnvironmentApi"), "boolean"),
    compatibilityVersion: literal(option("future", "compatibilityVersion"), "number"),
  };
}

function isDerivedGetter(
  scope: ScriptScope,
  getter: AnyNode,
  inSetupBlock: (node: AnyNode) => boolean,
  hasReactivePropsDestructure: () => boolean,
  seen = new Set<AnyNode>(),
): boolean {
  if (!isFunction(getter) || seen.has(getter)) return false;
  const functionScope = scope.scopeManager.acquire(getter, true);
  if (!functionScope) return false;
  if (
    getter.params.some((param: AnyNode) => param.type !== "Identifier") ||
    functionScope.set.get("arguments")?.references.some((reference) => reference.isRead()) ||
    scope.scopeManager
      .getDeclaredVariables(getter)
      .some(
        (variable) =>
          variable.defs.some((def) => def.type === "Parameter") &&
          variable.references.some((reference) => reference.isRead()),
      )
  )
    return false;
  seen.add(getter);
  const derived = functionScope.through.every((reference) => {
    const binding = reference.resolved;
    if (!reference.isValueReference || !binding) return true;
    const def = binding.defs.find((def) => def.type !== "ImportBinding" && inSetupBlock(def.node));
    if (!def) return true;
    if (def.type !== "Variable" || def.parent.kind !== "const") return false;
    const initial = unwrapTs(def.node.init);
    if (def.node.id.type === "ObjectPattern") {
      return (
        binding.scope.type === "module" &&
        initial?.type === "CallExpression" &&
        initial.callee.type === "Identifier" &&
        initial.callee.name === "defineProps" &&
        vueApiCall(scope, initial.callee, PROPS_MACROS) === "defineProps" &&
        def.node.id.properties.some((prop: AnyNode) => {
          if (prop.type !== "Property") return false;
          const local = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
          return local === def.name;
        }) &&
        hasReactivePropsDestructure()
      );
    }
    if (def.node.id.type !== "Identifier") return false;
    if (initial?.type === "Literal") return true;
    if (initial?.type !== "CallExpression") return false;
    const macro = vueApiCall(scope, initial.callee, PROPS_MACROS);
    if (macro === "defineProps") return true;
    if (macro === "withDefaults") {
      const props = unwrapTs(initial.arguments[0]);
      return (
        props?.type === "CallExpression" &&
        vueApiCall(scope, props.callee, PROPS_MACROS) === "defineProps"
      );
    }
    return (
      vueApiCall(scope, initial.callee, DERIVED_REFS) === "computed" &&
      isDerivedGetter(
        scope,
        unwrapTs(initial.arguments[0]),
        inSetupBlock,
        hasReactivePropsDestructure,
        seen,
      )
    );
  });
  seen.delete(getter);
  return derived;
}

function isDerivedContainer(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  call: AnyNode,
  parent: AnyNode,
  inSetupBlock: (node: AnyNode) => boolean,
  hasTemplateWrite: (name: string) => boolean,
  hasReactivePropsDestructure: () => boolean,
): boolean {
  const initial = unwrapTs(call.arguments[0]);
  if (
    initial?.type !== "ObjectExpression" ||
    !initial.properties.length ||
    parent?.type !== "VariableDeclarator" ||
    parent.id?.type !== "Identifier"
  )
    return false;
  const [binding] = scope.scopeManager.getDeclaredVariables(parent);
  if (
    binding?.scope.type !== "module" ||
    binding.references.some((reference) => reference.isWrite() && !reference.init)
  )
    return false;
  if (
    !initial.properties.every((prop: AnyNode) => {
      if (prop.type !== "Property" || prop.kind !== "init" || prop.computed) return false;
      const value = unwrapTs(prop.value);
      if (value?.type !== "CallExpression") return false;
      const api = vueApiCall(scope, value.callee, DERIVED_REFS);
      if (api === "computed")
        return isDerivedGetter(
          scope,
          unwrapTs(value.arguments[0]),
          inSetupBlock,
          hasReactivePropsDestructure,
        );
      if (api === "useTemplateRef") return true;
      const imported = scope.references.get(value.callee)?.resolved?.defs[0];
      return (
        imported?.type === "ImportBinding" &&
        (imported.parent as AnyNode).source.value === "@vueuse/core" &&
        (imported.node as AnyNode).type === "ImportSpecifier" &&
        (imported.node as AnyNode).imported.name === "templateRef"
      );
    })
  )
    return false;
  return (
    !hasTemplateWrite(binding.name) &&
    !findLocalStateWrites(
      ctx,
      file,
      text,
      scope,
      binding,
      "reactive",
      stateCollections(scope, initial),
    ).length
  );
}

// `const root = ref<HTMLElement>()` with `<div ref="root">` holds the element, not item state.
function isTemplateRef(
  call: AnyNode,
  parent: AnyNode,
  templateRefs: Set<string>,
  api: string,
): boolean {
  if (api !== "ref" && api !== "shallowRef") return false;
  const initial = call.arguments?.[0];
  const empty =
    !initial ||
    (initial.type === "Literal" && initial.value === null) ||
    (initial.type === "Identifier" && initial.name === "undefined");
  return (
    empty &&
    parent?.type === "VariableDeclarator" &&
    parent.id?.type === "Identifier" &&
    templateRefs.has(parent.id.name)
  );
}

function isFunction(node: AnyNode): boolean {
  return node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression";
}

function pascalCase(tag: string): string {
  const camel = camelize(tag);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}
