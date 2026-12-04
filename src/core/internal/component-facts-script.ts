// Reads what a component's scripts declare: imports, macros, options and attrs readers.
import type { SFCBlock, SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";

import { scopeNode, TYPE_AND_PARENS, unwrapExpression } from "../ast.js";
import type { Node, NodeOf } from "../ast.js";
import type { ComponentFacts } from "../primitives.js";
import type { RangeOf } from "./component-facts.js";
import {
  componentOptions,
  findOption,
  localComponentRegistry,
  optionKey,
  plainKey,
  readDoctorOption,
  readOption,
} from "./component-facts-options.js";
import type { OptionLookup } from "./component-facts-options.js";
import { callsIdentifier, readMacroStatement } from "./component-facts-props.js";
import type { IsGlobal, TypeTable } from "./component-facts-props.js";
import { patternNames } from "./script-index.js";
import { analyzeScriptProgram } from "./script-scope.js";

/** Calls that read the attrs of the current component. */
export const VUE_ATTRS_READERS = new Set(["useAttrs", "getCurrentInstance"]);
const OPTION_KEYS_WITHOUT_LOGIC = new Set(["name", "inheritAttrs"]);

type ImportFacts = ComponentFacts["imports"];
/** An options object: `null` when unreadable, `undefined` when the component has none. */
type OptionsNode = Node | null | undefined;

/** What the statements of a component's scripts add up to. */
interface ScriptScan {
  /** Value imports of the normal `<script>`. */
  normalImports: ImportFacts;
  declaresProps: boolean;
  declaresEmits: boolean;
  /** Whether the normal `<script>` has code besides options without logic. */
  plainScriptCode: boolean;
  normalOptions: OptionsNode;
  setupOptions: OptionsNode;
}

/** Script lookup calls: `const Dyn = resolveComponent("Dyn")` in `<script setup>`. */
export function setupComponentLookups(descriptor: SFCDescriptor, program: Program | null) {
  const lookups = new Map<string, { id: NodeOf<"Identifier">; offset: number }>();
  const setup = blockRange(descriptor.scriptSetup);
  if (!setup || descriptor.script?.src) return lookups;
  for (const statement of program?.body ?? []) {
    if (
      statement.type !== "VariableDeclaration" ||
      statement.kind !== "const" ||
      statement.start < setup[0] ||
      statement.end > setup[1]
    )
      continue;
    for (const { id, init } of statement.declarations) {
      if (
        id.type === "Identifier" &&
        init?.type === "CallExpression" &&
        callsIdentifier(init, "resolveComponent")
      )
        lookups.set(id.name, { id, offset: init.start });
    }
  }
  return lookups;
}

/** Sets `readsAttrs` or `nuxtAttrsReferences` from the script's references to attrs readers. */
export function readAttrsReferences(
  facts: ComponentFacts,
  program: Program | null,
  names: Set<string>,
  namespaceReaders: Set<Node>,
): void {
  if (!program) return;
  const vueImports = new Set<Node>();
  const nuxtImports = new Map<Node, string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (
        (specifier.type === "ImportSpecifier" && specifier.importKind === "type") ||
        !names.has(specifier.local.name)
      )
        continue;
      if (statement.source.value === "vue" && specifier.type === "ImportNamespaceSpecifier") {
        if (namespaceReaders.size) vueImports.add(specifier);
      } else if (specifier.type === "ImportSpecifier") {
        const imported = importedName(specifier);
        if (statement.source.value === "vue" && VUE_ATTRS_READERS.has(imported))
          vueImports.add(specifier);
        if (statement.source.value === "#imports") nuxtImports.set(specifier, imported);
      }
    }
  }
  if (
    !vueImports.size &&
    !nuxtImports.size &&
    ![...VUE_ATTRS_READERS].some((name) => names.has(name))
  )
    return;
  const { scopes } = analyzeScriptProgram(program, "module");
  const explicit = new Set<string>();
  const implicit = new Set<string>();
  for (const scope of scopes) {
    for (const reference of scope.references) {
      if (!reference.isValueReference || !reference.isRead()) continue;
      const { identifier, resolved } = reference;
      if (!resolved?.isValueVariable) {
        if (VUE_ATTRS_READERS.has(identifier.name)) implicit.add(identifier.name);
        continue;
      }
      for (const definition of resolved.defs) {
        const node = scopeNode(definition.node);
        if (
          vueImports.has(node) &&
          (node.type === "ImportSpecifier" || namespaceReaders.has(scopeNode(identifier)))
        ) {
          facts.readsAttrs = true;
          return;
        }
        const name = nuxtImports.get(node);
        if (name) explicit.add(name);
      }
    }
  }
  facts.nuxtAttrsReferences = [
    ...[...explicit].map((name) => ({ name, explicit: true })),
    ...[...implicit].map((name) => ({ name, explicit: false })),
  ];
}

/** Reads imports, macros, options and ownership of code from the scripts of one component. */
export function readScriptDeclarations(
  facts: ComponentFacts,
  descriptor: SFCDescriptor,
  program: Program | null,
  rangeOf: RangeOf,
): void {
  const body = program?.body ?? [];
  const scan: ScriptScan = {
    normalImports: [],
    declaresProps: false,
    declaresEmits: false,
    plainScriptCode: false,
    // A script Doctor cannot read has options it cannot read either.
    normalOptions: descriptor.script?.src || (descriptor.script && !program) ? null : undefined,
    setupOptions: descriptor.scriptSetup && !program ? null : undefined,
  };
  scanScriptStatements(
    scan,
    facts,
    body,
    blockRange(descriptor.scriptSetup),
    uniqueTypeDeclarations(body),
    rangeOf,
    globalChecker(descriptor, program),
  );
  readOptions(facts, program, scan, rangeOf);
}

/** Whether `name` refers to a global, that is, the file declares no binding of that name. */
function globalChecker(descriptor: SFCDescriptor, program: Program | null): IsGlobal {
  let boundNames: Set<string> | undefined;
  return (name) => {
    if (descriptor.script?.src || !program) return false;
    boundNames ??= new Set(
      analyzeScriptProgram(program, "module")
        .scopes.filter((scope) => scope.type === "global" || scope.type === "module")
        .flatMap((scope) => scope.variables.filter((variable) => variable.isValueVariable))
        .map((variable) => variable.name),
    );
    return !boundNames.has(name);
  };
}

function uniqueTypeDeclarations(body: readonly Node[]): TypeTable {
  const types: TypeTable = new Map();
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      declaration?.type === "TSInterfaceDeclaration" ||
      declaration?.type === "TSTypeAliasDeclaration"
    )
      types.set(declaration.id.name, types.has(declaration.id.name) ? undefined : declaration);
  }
  return types;
}

/** Reads each statement into `facts` and `scan`. */
function scanScriptStatements(
  scan: ScriptScan,
  facts: ComponentFacts,
  body: readonly Node[],
  setup: [number, number] | undefined,
  types: TypeTable,
  rangeOf: RangeOf,
  isGlobal: IsGlobal,
): void {
  for (const statement of body) {
    const inSetup = setup !== undefined && statement.start >= setup[0] && statement.end <= setup[1];
    if (isTypeOnlyStatement(statement)) continue;
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind !== "type")
        readImport(inSetup ? facts.imports : scan.normalImports, statement);
      continue;
    }
    if (!inSetup) {
      if (statement.type === "ExportDefaultDeclaration")
        scan.normalOptions = componentOptions(statement.declaration);
      if (!isOptionsWithoutLogic(statement)) facts.ownLogic = scan.plainScriptCode = true;
      continue;
    }
    if (statement.type === "VariableDeclaration")
      for (const declaration of statement.declarations)
        patternNames(declaration.id, facts.setupBindings);
    else if ("id" in statement && statement.id?.type === "Identifier")
      facts.setupBindings.push(statement.id.name);
    if (isMacroCall(statement, "defineProps")) scan.declaresProps = true;
    if (isMacroCall(statement, "defineEmits")) scan.declaresEmits = true;
    if (statement.type === "ExpressionStatement") {
      const call = statement.expression;
      if (call.type === "CallExpression" && callsIdentifier(call, "defineOptions"))
        scan.setupOptions = call.arguments.at(0) ?? scan.setupOptions;
    }
    if (!readMacroStatement(facts, statement, types, rangeOf, isGlobal)) facts.ownLogic = true;
  }
}

/** Reads `name`, `inheritAttrs`, `components`, `doctor` and the delegating options. */
function readOptions(
  facts: ComponentFacts,
  program: Program | null,
  scan: ScriptScan,
  rangeOf: RangeOf,
): void {
  const { normalOptions, setupOptions } = scan;
  const option = (name: string) => {
    const fromSetup = setupOptions === undefined ? "absent" : readOption(setupOptions, name);
    return fromSetup === "absent" && normalOptions !== undefined
      ? readOption(normalOptions, name)
      : fromSetup;
  };
  const inherit = option("inheritAttrs");
  const components = option("components");
  const registry =
    components === "absent" || components === "unknown"
      ? undefined
      : localComponentRegistry(program, unwrapExpression(components.value, TYPE_AND_PARENS));
  const name = option("name");
  if (
    name !== "absent" &&
    name !== "unknown" &&
    name.value.type === "Literal" &&
    typeof name.value.value === "string"
  )
    facts.runtimeComponentName = name.value.value;
  const delegated = option("mixins") !== "absent" || option("extends") !== "absent";
  facts.localComponentLookupKnown =
    !delegated &&
    (name === "absent" || facts.runtimeComponentName !== undefined) &&
    (components === "absent" ||
      registry?.properties.every((property) => plainKey(property) !== undefined) === true);
  if (registry) {
    facts.localComponents = registry.properties
      .map((property) => plainKey(property))
      .filter((key) => key !== undefined);
    readRegistrations(facts, registry, scan.normalImports);
  }
  facts.inheritAttrs =
    inherit === "absent"
      ? true
      : inherit !== "unknown" &&
          inherit.value.type === "Literal" &&
          typeof inherit.value.value === "boolean"
        ? inherit.value.value
        : undefined;
  readDoctor(facts, scan, rangeOf);
  if (delegated) {
    facts.props = undefined;
    facts.emits = undefined;
  } else {
    if (!scan.declaresProps && !scan.plainScriptCode && option("props") === "absent")
      facts.props = [];
    if (!scan.declaresEmits && !scan.plainScriptCode && option("emits") === "absent")
      facts.emits = [];
  }
}

/** The `doctor` option; a later spread or computed key may replace it. */
function readDoctor(facts: ComponentFacts, scan: ScriptScan, rangeOf: RangeOf): void {
  const lookup = (options: OptionsNode): OptionLookup =>
    options === undefined ? {} : findOption(options, "doctor");
  const normalDoctor = lookup(scan.normalOptions);
  const setupDoctor = lookup(scan.setupOptions);
  const declaredDoctor = setupDoctor.value ?? normalDoctor.value;
  const overwrite = setupDoctor.unknown ?? (setupDoctor.value ? undefined : normalDoctor.unknown);
  if (!declaredDoctor) return;
  const range = rangeOf(declaredDoctor.start, declaredDoctor.end);
  facts.doctorOption = overwrite
    ? {
        range,
        unreadable: rangeOf(overwrite.start, overwrite.end),
        cause: setupDoctor.unknown && !setupDoctor.value ? "overridden-by-setup" : "overridden",
      }
    : readDoctorOption(declaredDoctor, rangeOf);
}

/** The imports a `components` registry exposes under their registered names. */
function readRegistrations(
  facts: ComponentFacts,
  registry: NodeOf<"ObjectExpression">,
  normalImports: ImportFacts,
): void {
  const registrations = new Map<string, ImportFacts[number] | undefined>();
  for (const property of registry.properties) {
    const key = optionKey(property);
    if (property.type === "SpreadElement" || key === undefined) {
      for (const name of registrations.keys()) registrations.set(name, undefined);
      continue;
    }
    const value = unwrapExpression(property.value, TYPE_AND_PARENS);
    const binding =
      property.kind === "init" && value.type === "Identifier"
        ? (normalImports.find(({ local }) => local === value.name) ??
          facts.imports.find(({ local }) => local === value.name))
        : undefined;
    registrations.set(key, binding);
  }
  facts.registeredComponentNames = [...registrations.keys()];
  for (const [local, binding] of registrations) {
    if (binding) facts.registeredComponentImports.push({ ...binding, local });
  }
}

function isMacroCall(statement: Node, name: string): boolean {
  if (statement.type === "VariableDeclaration")
    return statement.declarations.some((declarator) => isMacroInitializer(declarator.init, name));
  return statement.type === "ExpressionStatement" && isMacroInitializer(statement.expression, name);
}

/** Whether `initializer` is `name(...)`, or `withDefaults(name(...), ...)`. */
function isMacroInitializer(initializer: Node | null | undefined, name: string): boolean {
  const call: Node | null | undefined =
    initializer?.type === "CallExpression" && callsIdentifier(initializer, "withDefaults")
      ? initializer.arguments.at(0)
      : initializer;
  return call?.type === "CallExpression" && callsIdentifier(call, name);
}

/** The start and end offset of a block's content in the file. */
function blockRange(block: SFCBlock | null | undefined): [number, number] | undefined {
  return block ? [block.loc.start.offset, block.loc.end.offset] : undefined;
}

function isTypeOnlyStatement(statement: Node): boolean {
  if (statement.type === "ExportNamedDeclaration" && !statement.declaration)
    return statement.exportKind === "type";
  const declaration =
    statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
  return (
    declaration?.type === "TSInterfaceDeclaration" ||
    declaration?.type === "TSTypeAliasDeclaration" ||
    (declaration?.type === "TSModuleDeclaration" && declaration.declare)
  );
}

/** Whether the statement only sets `name` or `inheritAttrs` to a literal. */
function isOptionsWithoutLogic(statement: Node): boolean {
  if (statement.type !== "ExportDefaultDeclaration") return false;
  const options = componentOptions(statement.declaration);
  return (
    options?.type === "ObjectExpression" &&
    options.properties.every(
      (property) =>
        property.type === "Property" &&
        !property.computed &&
        property.key.type === "Identifier" &&
        OPTION_KEYS_WITHOUT_LOGIC.has(property.key.name) &&
        property.value.type === "Literal",
    )
  );
}

function importedName(specifier: NodeOf<"ImportSpecifier">): string {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}

function readImport(imports: ImportFacts, statement: NodeOf<"ImportDeclaration">): void {
  const source = statement.source.value;
  for (const specifier of statement.specifiers) {
    if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
    const imported =
      specifier.type === "ImportDefaultSpecifier"
        ? "default"
        : specifier.type === "ImportNamespaceSpecifier"
          ? "*"
          : importedName(specifier);
    imports.push({ local: specifier.local.name, imported, source });
  }
}
