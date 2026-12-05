// File, component and import graph facts. `primitives.ts` re-exports them.
import type { SfcBlockHashes } from "./syntax-types.js";
import type { SourceFileHandle, SourceRange } from "./primitives.js";

export interface ImportFact {
  source: string;
  specifiers: string[];
  kind: "value" | "type" | "mixed";
  range?: SourceRange;
}

export interface ExportFact {
  name: string;
  kind: "value" | "type" | "mixed";
  localName?: string;
  source?: string;
  range?: SourceRange;
}

export interface ReExportFact {
  source: string;
  typeOnly: boolean;
  range?: SourceRange;
}

export interface DynamicImportFact {
  source: string | null;
  range?: SourceRange;
}

interface CallFact {
  name: string;
  range?: SourceRange;
}

interface MacroFact {
  name: string;
  range?: SourceRange;
}

export interface TemplateFact {
  name: string;
  value?: string;
  range?: SourceRange;
}

/** What one file adds to the report's `metrics`. Counts the file has none of are left out. */
export interface FileMetrics {
  any?: number;
  assertions?: number;
  nonNull?: number;
  constantCatches?: number;
  /** Names of the `type X = any` aliases the file declares. */
  anyAliases?: string[];
  /** Uses of each bare type name, so alias uses are counted across files. */
  typeRefs?: Record<string, number>;
  longestFunction?: { lines: number; line: number; name: string };
  /** Named function definitions with the hash of their normalized body, for clone copies. */
  definitions?: Array<[name: string, hash: string]>;
}

export interface FileFacts {
  fileId: number;
  path: string;
  relativePath: string;
  sourceKind: SourceFileHandle["sourceKind"];
  moduleName?: string;
  lang: "ts" | "tsx" | "js" | "jsx" | "vue" | "md" | "mdc" | "unknown";
  fileHash: string;
  sfc?: SfcBlockHashes;
  imports: ImportFact[];
  exports: ExportFact[];
  reExports: ReExportFact[];
  dynamicImports: DynamicImportFact[];
  calls: CallFact[];
  templateRefs: TemplateFact[];
  macros: MacroFact[];
  diagnosticsHints: string[];
  /** Component facts of a Vue SFC with a script or template. */
  component?: ComponentFacts;
  /** Set for a file with a script. */
  metrics?: FileMetrics;
}

/** A component a Vue SFC template renders, and what the template passes to it. */
export interface ComponentUsageFact {
  /** The tag as written, such as `UserCard` or `user-card`. */
  tag: string;
  /** The tag name in the start tag. */
  range: SourceRange;
  /** Static attributes, named as written. */
  attributes: Array<{ name: string; value?: string; range: SourceRange }>;
  /**
   * `:name` bindings with a static argument, named as written. `v-model` lands here as
   * `modelValue` and `v-model:name` as `name`, both with `model: true`.
   */
  bindings: Array<{
    name: string;
    /** Original directive name for static `v-bind` arguments, including shorthand and modifiers. */
    rawName?: string;
    /** The static key Vue compiles into the component VNode. */
    vnodeKey: string;
    expression: string;
    model?: boolean;
    modifiers?: boolean;
    modifiersKey?: string;
    range: SourceRange;
  }>;
  /** Object spreads, `v-bind="attrs"` and `v-on="handlers"`, and dynamic arguments such as `:[name]`. */
  spreads: Array<{ directive: "bind" | "on"; expression: string; range: SourceRange }>;
  /** `@event` listeners with a static argument, named as written. */
  listeners: Array<{
    event: string;
    modifiers: string[];
    vnodeKey: string;
    expression?: string;
    range: SourceRange;
  }>;
  /** Other directives on the element, such as `if`, `show`, `slot`, `for`, or a custom directive. */
  directives: string[];
  /** Whether the component is passed non-whitespace template children. */
  hasSlotContent: boolean;
  /**
   * The nearest enclosing element in the same template, skipping `<template>` wrappers such as
   * `v-if`, `v-for`, and slot templates. `element` is false for a component, a built-in such as
   * `<Transition>`, or a `<slot>` outlet, whose rendered parent element is elsewhere. Absent at
   * the template root.
   */
  parent?: { tag: string; element: boolean; foreign?: true };
  /**
   * Tags of the components, built-ins such as `<Transition>`, and `<slot>` outlets that enclose
   * the usage in the same template, outermost first.
   */
  wrappers: Array<{
    tag: string;
    renderTag: string;
    offset: number;
    defaultSlot: boolean;
    shadowed: boolean;
  }>;
  /** Names that an enclosing `v-for` or `v-slot` introduces, or a `v-for` on this element. */
  scope: string[];
  /** Whether this element or an ancestor has `v-for`. */
  inFor: boolean;
  /**
   * Whether this element or an ancestor may not render or may render hidden: it has `v-if`,
   * `v-else-if`, `v-else`, or `v-show`, sits in `<slot>` fallback content, fills a built-in's named
   * slot such as `<Suspense>`'s `#fallback`, or sits in a native `<dialog>` or `<details>`, on an
   * element with a `hidden` or `popover` attribute, a `hidden`, `sr-only`, or `<variant>:hidden`
   * class, or a class or `v-bind` spread Doctor cannot read.
   */
  conditional: boolean;
  /**
   * The nearest enclosing component usage in the same template, as an index into `usages`, and
   * the slot it fills there. `slot` is null for a dynamic slot name such as `#[name]`. Absent when
   * no component usage encloses it.
   */
  host?: ComponentSlotHost;
  /**
   * Vue built-in components that enclose it in the same template, such as `Teleport` or a
   * dynamic `component`, as written.
   */
  builtInHosts: string[];
}

/** Where a usage or `<slot>` outlet sits inside an enclosing component usage of the same template. */
export interface ComponentSlotHost {
  /** Index into the template's `usages`. */
  usage: number;
  /** The slot name, such as `default` or `footer`; null when the name is dynamic. */
  slot: string | null;
}

/** A `<slot>` outlet in a Vue SFC template. */
export interface ComponentSlotOutletFact {
  /** The slot name, `default` when unnamed; null when `:name` is bound. */
  name: string | null;
  /** Whether the outlet or an ancestor may not render, as for `ComponentUsageFact.conditional`. */
  conditional: boolean;
  /** Whether the outlet or an ancestor has `v-for`. */
  inFor: boolean;
  /** The nearest enclosing component usage in the same template, as for `ComponentUsageFact.host`. */
  host?: ComponentSlotHost;
  /** Vue built-in components that enclose it in the same template, as written. */
  builtInHosts: string[];
  range: SourceRange;
}

export interface ComponentPropFact {
  name: string;
  /** What Vue supplies when no caller passes the prop, if the declaration establishes it. */
  omittedValue?: "default" | "false" | "undefined";
  /** Whether the declaration gives the prop a default value. */
  default: boolean;
  /** The default value when the declaration writes it as a string literal. */
  defaultValue?: string;
  /** Whether a local destructuring binding applies a fallback independently of the prop default. */
  localFallback?: boolean;
  range?: SourceRange;
}

/** One root node of a component template. */
export interface ComponentRootFact {
  /** One entry for an unconditional root, or one per branch of a `v-if` chain. */
  branches: ComponentRootBranch[];
}

/**
 * What a root, or one branch of a root `v-if` chain, renders: an HTML or SVG `element`, a
 * `component` (built-ins such as `<Transition>` included), a `<slot>` outlet, a `fragment`
 * (a `<template>` branch or a root `v-for`), or `text`. `tag` is set for elements and components.
 */
export interface ComponentRootBranch {
  kind: "element" | "component" | "slot" | "fragment" | "text";
  tag?: string;
  range: SourceRange;
}

/** What a Vue SFC declares in `<script setup>` and renders in its template. */
export interface ComponentFacts {
  /** A Nuxt inline route rule might disable SSR. */
  inlineRouteRulesMayDisableSsr: boolean;
  dynamicRenders: Array<{
    wrappers: ComponentUsageFact["wrappers"];
    binding?: string;
    name?: string;
  }>;
  /** Script lookup calls whose result is only used as a dynamic template component. */
  templateOnlyDynamicLookups?: Array<{ binding: string; offset: number }>;
  /** Names declared in a static Options API or defineOptions components registry. */
  localComponents?: string[];
  /** Whether Doctor knows the local runtime lookup keys. */
  localComponentLookupKnown: boolean;
  /** A name explicitly supplied to Vue's runtime component lookup. */
  runtimeComponentName?: string;
  /** Props `<script setup>` declares, or `undefined` when they cannot be read statically. */
  props?: ComponentPropFact[];
  /** The name `const props = defineProps()` binds. */
  propsBinding?: string;
  /** Destructured props, local name to prop name. */
  propAliases?: Record<string, string>;
  /** Events `<script setup>` declares, or `undefined` when they cannot be read statically. */
  emits?: string[];
  /** The name `const emit = defineEmits()` binds. */
  emitBinding?: string;
  /** `defineModel()` declarations, with the prop name each one adds. */
  models: Array<{ name: string; binding?: string; default: boolean; range?: SourceRange }>;
  /** Value imports in `<script setup>`, which its template can render as tags. */
  imports: Array<{ local: string; imported: string; source: string }>;
  /** Imported components exposed under their local registration names. */
  registeredComponentImports: ComponentFacts["imports"];
  /** Other top-level value bindings declared in `<script setup>`. */
  setupBindings: string[];
  /** Names explicitly registered in the Options API `components` object. */
  registeredComponentNames: string[];
  /**
   * Whether the component runs code of its own: `<script setup>` statements other than imports,
   * type declarations, and macro declarations, macro defaults included, or any `<script>` code.
   */
  ownLogic: boolean;
  /**
   * Whether the template renders or controls something besides component usages, `<slot>`
   * outlets, and slot templates: an element, text, an interpolation, or a built-in component.
   */
  ownMarkup: boolean;
  /**
   * Template root nodes as Vue renders them: a `v-if`/`v-else-if`/`v-else` chain is one root, and
   * comments and whitespace are not roots. Development builds keep root comments, but Vue still
   * passes fallthrough attributes to a single element among them.
   */
  rootNodes: number;
  /** What each of the `rootNodes` roots renders, in source order. */
  roots: ComponentRootFact[];
  /**
   * The `inheritAttrs` option: `false` when the component sets `inheritAttrs: false`, `undefined`
   * when Doctor cannot read the option statically.
   */
  inheritAttrs?: boolean;
  /** Whether the component reads `$attrs` or references a known Vue attrs reader. */
  readsAttrs: boolean;
  /** Script references whose identity must be checked against the Nuxt auto-import inventory. */
  nuxtAttrsReferences: Array<{ name: string; explicit: boolean }>;
  /** Equality comparisons between two member paths as written, such as `id === props.activeId`. */
  comparisons: Array<{ left: string; right: string; in: "script" | "template" }>;
  /** Components the template renders, in source order. */
  usages: ComponentUsageFact[];
  /** `<slot>` outlets in the template, in source order. */
  slotOutlets: ComponentSlotOutletFact[];
  /** Imported names the component references outside a template tag, in script code or template expressions. */
  bindingReferences: string[];
  /**
   * The component's `doctor` option, from `defineOptions()` or the `<script>` default export.
   * `value` is the JSON it spells when every part is a literal; otherwise `unreadable` is the range
   * of the first part Doctor cannot evaluate statically, or of a later spread or computed key that
   * can replace it. Undefined when the component sets none.
   */
  doctorOption?: DoctorComponentOption;
}

/** A component's `doctor` option as Doctor read it statically. */
export type DoctorComponentOption =
  | { range: SourceRange; value: unknown }
  | {
      range: SourceRange;
      unreadable: SourceRange;
      cause: "computed" | "overridden" | "overridden-by-setup";
    };

/** A component usage in an SFC template, resolved to the SFC it renders when Doctor can prove it. */
export interface ComponentUsageEdge {
  /** The SFC whose template contains the usage. */
  from: string;
  usage: ComponentUsageFact;
  /** The rendered SFC. */
  target?: string;
  /** How Doctor resolved `target`. */
  resolvedBy?: "import" | "nuxt-components";
  /** Mode applied by Nuxt to this auto-import or `#components` binding, not to direct imports. */
  nuxtMode?: "client" | "server" | "all";
  /** The strategy prop declared by Nuxt's generated lazy hydration wrapper. */
  nuxtLazyHydration?: { prop: string };
  /** Nuxt supplies an import or a global binding, rather than only a possible registry match. */
  nuxtRuntimeBinding?: true;
  /** This usage is inside a recognized client-only default slot. */
  clientOnlySlot?: true;
  /** The server render of this Nuxt slot could not be established. */
  unknownSsrSlot?: true;
  /** A Nuxt auto-import name that could not be resolved to an SFC. */
  unresolvedNuxtName?: string;
}

export interface ComponentNode {
  file: string;
  relativePath: string;
  sourceKind: SourceFileHandle["sourceKind"];
  facts: ComponentFacts;
  /** Usages in this component's template. */
  renders: ComponentUsageEdge[];
  /** Resolved usages of this component in other templates. */
  callers: ComponentUsageEdge[];
  /** Resolved dynamic renders, separate from static usages and their prop contracts. */
  dynamicRenders?: Array<
    Pick<ComponentUsageEdge, "clientOnlySlot" | "unknownSsrSlot" | "nuxtMode"> & { target: string }
  >;
  /** A dynamic component outside a recognized client-only default slot may render other SFCs. */
  hasUnresolvedDynamicRender?: true;
  unresolvedDynamicNames?: string[];
  /** A reference can render this SFC on the server outside the tracked static and dynamic usages. */
  hasUntrackedImporter?: true;
  /**
   * Files that can use this SFC outside the static template `callers`, in any runtime.
   */
  indirectImporters: string[];
  /** Local registrations backed by imports and `<script setup>` imports, including unresolved targets. */
  importedComponents: ReadonlyMap<string, string | undefined>;
}

/** Project Inventory of which Vue SFCs render which components, built from File Facts. */
export interface ComponentUsageGraph {
  /** Every Vue SFC in the Doctor Run with component facts, keyed by absolute path. */
  components: ReadonlyMap<string, ComponentNode>;
  /**
   * Usages Doctor cannot resolve to an SFC in the run: globally registered or auto-imported
   * components without a known registry entry, package components, and namespaced tags.
   */
  unresolved: ComponentUsageEdge[];
}

/** An import graph edge whose specifier resolved to a file in the Doctor Run. */
export type ResolvedImportGraphEdge = ImportGraphEdge & { to: string };

/** A module dependency written in a source file of the Doctor Run. */
export interface ImportGraphEdge {
  /** The importing file, as an absolute path. */
  from: string;
  /** The imported file, when the specifier resolves to a source file in the Doctor Run. */
  to?: string;
  /**
   * The specifier as written, such as `./b` or `~/utils/format`. For an `auto-import` edge, the
   * auto-imported identifier, such as `useCart`.
   */
  specifier: string;
  /**
   * `import` declarations, `export ... from` re-exports, `import()` with a string literal, or a
   * script reference to a project-owned auto-import (including a named runtime import from `#imports`).
   */
  kind: "import" | "re-export" | "dynamic-import" | "auto-import";
  /** The runtime registry that resolves an auto-import or a named `#imports` binding. */
  autoImportBundle?: "nuxt" | "nitro";
  /** Nuxt client participation; absent when unknown or not applicable. */
  clientReachable?: boolean;
  /** A written TypeScript auto-import with no value read in the script. */
  requiresVerbatimModuleSyntax?: boolean;
  /** Whether TypeScript erases the dependency: `import type` or `export type ... from`. */
  typeOnly: boolean;
  /**
   * The import or re-export declaration, the `import()` call, or the file's first
   * unshadowed reference to the auto-imported identifier (or its imported name in `#imports`).
   */
  range?: SourceRange;
}

/** Files that evaluate each other through static runtime imports and Nuxt auto-imports. */
export interface ImportCycle {
  /** The bundle view used to find this group, when not shared across views. */
  autoImportBundle?: ImportGraphEdge["autoImportBundle"];
  /** Every file in the strongly connected group, as sorted absolute paths. */
  files: readonly string[];
  /**
   * One shortest loop through the group, starting at the first file in `files` that lies on one:
   * each edge starts where the previous one ends, and the last edge leads back to the first. It
   * can visit fewer files than `files` holds.
   */
  path: readonly ResolvedImportGraphEdge[];
}

/** Project Inventory of which source files import or auto-import which, built from File Facts. */
export interface ImportGraph {
  /** Every source file in the Doctor Run with File Facts, as absolute paths. */
  files: readonly string[];
  /**
   * Every import, re-export, literal dynamic import, and project-owned Nuxt auto-import. Each
   * file's written edges come in source order, followed by its auto-import edges.
   */
  edges: readonly ImportGraphEdge[];
  /** Edges written in `file`, an absolute path. */
  importsOf(file: string): readonly ImportGraphEdge[];
  /** Edges that resolve to `file`, an absolute path. */
  importersOf(file: string): readonly ImportGraphEdge[];
  /**
   * Groups of two or more files joined by static imports, re-exports, and auto-imports, which Nuxt
   * compiles to static imports. Nuxt app and Nitro auto-imports are analyzed independently.
   * Type-only edges are erased and dynamic imports run later, so neither forms a cycle.
   */
  cycles: readonly ImportCycle[];
}
