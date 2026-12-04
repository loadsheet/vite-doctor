import type { ImportGraph, RuleContext, SourceRange } from "../primitives.js";
import {
  declaredVariables,
  isFunctionNode,
  isNode,
  parentOf as linkedParentOf,
  scopeNode,
  TYPE_AND_PARENS,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../ast.js";
import type { ScopeVariable, ScriptScope } from "./script-scope.js";
import {
  isModuleVariable,
  isTypeOrParenWrapper,
  loadSource,
  moduleValueNames,
  NUXT_IMPORTS,
  parentIndex,
  scanImports,
  unresolvedIds,
  usesAutoImport,
  type Entry,
  type ExportSlot,
  type ImportedRoot,
  type LoadedSource,
  type ParentLookup,
} from "./shared-state-sources.js";
import {
  templateAstFromDescriptor,
  templateExpressionReferences,
  walkTemplateExpressions,
} from "./template.js";

/** Shared reactive state exported by a module, as other files import it. */
export interface SharedStateBinding {
  /** The module that declares the state, as an absolute path. */
  file: string;
  /** The name the module exports it under, `default` included. */
  exportName: string;
  /** `ref` state is written through `.value` in script; templates unwrap it. */
  shape: "reactive" | "ref";
  /** `call`: importers write to what calling the export returns, as with Pinia's `useStore()`. */
  access?: "value" | "call";
  /** Known collection initializers, indexed by path relative to the unwrapped state. */
  collectionAt?: CollectionAt;
  /**
   * Public names that may reach this binding, and the evidence for each reference kind.
   * An explicit `#imports` specifier is independent of Nuxt's implicit transform.
   */
  autoImports?: {
    names: (file: string) => Iterable<string>;
    resolve: (
      file: string,
      name: string,
      kind: "implicit" | "explicit",
    ) => "resolved" | "by-name" | undefined;
  };
}

export interface SharedStateWrite {
  /** The writing file, as an absolute path. */
  file: string;
  range: SourceRange;
  kind: "assignment" | "update" | "delete" | "mutating-call" | "v-model";
  in: "script" | "template";
  /** The written expression as source text, such as `store.count` or `items.value`. */
  target: string;
  /** The written property path relative to the unwrapped state; `null` marks a computed key. */
  path: PropertyPath;
  /** Known source keys of a root Object.assign write, kept together at one location. */
  assignedKeys?: readonly string[];
  byName?: boolean;
}

/** An assignment or the head of a `for (x in y)` and `for (x of y)` loop: what writes its `left`. */
type Assignment = NodeOf<"AssignmentExpression" | "ForInStatement" | "ForOfStatement">;

export interface LocalStateWrite extends SharedStateWrite {
  node: Node;
  targetNode: Node;
  assignment?: Assignment;
  enclosingFunction?: FunctionNode;
}

export type PropertyPath = readonly (string | null)[];
type CollectionAt = (path: PropertyPath) => "array" | "map" | "set" | undefined;
type Identifier = NodeOf<"Identifier">;
type IsGlobal = (id: Identifier) => boolean;

const ARRAY_MUTATORS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
const MAP_MUTATORS = new Set(["set", "delete", "clear"]);
const SET_MUTATORS = new Set(["add", "delete", "clear"]);
/**
 * Direct writes to `binding` in the files that import it, following unambiguous re-exports: assignments,
 * `++`/`--`, `delete`, known collection mutations, and builtin `Object.assign`, in script and in
 * `<script setup>` templates (`v-model` included). Reads, calls into the state's own methods, and
 * writes through aliases such as `const s = store` are not writes. Sorted by file, then offset.
 */
export async function findSharedStateWrites(
  ctx: RuleContext,
  graph: ImportGraph,
  binding: SharedStateBinding,
): Promise<SharedStateWrite[]> {
  const writes = new Map<string, SharedStateWrite>();
  const sources = new Map<string, Promise<LoadedSource | undefined>>();
  const sourceOf = (file: string) => {
    let loading = sources.get(file);
    if (!loading) sources.set(file, (loading = loadSource(ctx, file)));
    return loading;
  };
  for (const write of await writesThroughImports(ctx, graph, binding, sourceOf))
    writes.set(`${write.file}:${write.range.start}`, write);
  const { autoImports } = binding;
  if (autoImports) {
    for (const file of graph.files) {
      if (file === binding.file) continue;
      const candidates = [...autoImports.names(file)];
      if (!candidates.length) continue;
      const text = ctx.fs.readText(file);
      const names = candidates.filter((name) => text?.includes(name));
      if (!names.length) continue;
      const source = await sourceOf(file);
      if (source) addAutoImportWrites(ctx, source, names, binding, autoImports, writes);
    }
  }
  return [...writes.values()].sort((a, b) =>
    a.file === b.file ? a.range.start - b.range.start : a.file < b.file ? -1 : 1,
  );
}

/** The writes in the files that import `binding`, following re-exports through their slots. */
async function writesThroughImports(
  ctx: RuleContext,
  graph: ImportGraph,
  binding: SharedStateBinding,
  sourceOf: (file: string) => Promise<LoadedSource | undefined>,
): Promise<SharedStateWrite[]> {
  const slots = new Map<string, ExportSlot>();
  const pending: ExportSlot[] = [];
  const exportSlot = (file: string, name: string) => {
    const key = JSON.stringify([file, name]);
    let slot = slots.get(key);
    if (!slot) {
      slots.set(key, (slot = { file, name, origins: [] }));
      pending.push(slot);
    }
    return slot;
  };
  const owner = exportSlot(binding.file, binding.exportName);
  const consumers: Array<() => SharedStateWrite[]> = [];
  const importers = new Map<string, Map<string, Set<string>>>();
  for (let target = pending.pop(); target; target = pending.pop()) {
    let byImporter = importers.get(target.file);
    if (!byImporter) {
      importers.set(target.file, (byImporter = new Map()));
      for (const edge of graph.importersOf(target.file)) {
        if (edge.typeOnly || edge.kind === "dynamic-import") continue;
        let specifiers = byImporter.get(edge.from);
        if (!specifiers) byImporter.set(edge.from, (specifiers = new Set()));
        specifiers.add(edge.specifier);
      }
    }
    for (const [file, specifiers] of byImporter) {
      const source = await sourceOf(file);
      if (!source) continue;
      const scan = scanImports(
        source,
        specifiers,
        target,
        binding.access === "call",
        (name, namespace) => exportSlot(file, name).origins.push({ slot: target, namespace }),
      );
      if (file !== binding.file && scan.length)
        consumers.push(() => writesInFile(ctx, source, scan, owner, binding));
    }
  }
  return consumers.flatMap((collect) => collect());
}

/** Writes through the names Nuxt auto-imports, added to `writes` unless a precise write exists. */
function addAutoImportWrites(
  ctx: RuleContext,
  source: LoadedSource,
  names: readonly string[],
  binding: SharedStateBinding,
  autoImports: NonNullable<SharedStateBinding["autoImports"]>,
  writes: Map<string, SharedStateWrite>,
): void {
  const { file } = source;
  for (const name of names) {
    const implicit =
      usesAutoImport(source, name, "implicit") && autoImports.resolve(file, name, "implicit");
    const explicit =
      usesAutoImport(source, name, "explicit") && autoImports.resolve(file, name, "explicit");
    if (!implicit && !explicit) continue;
    const alias: ExportSlot = { file: NUXT_IMPORTS, name, origins: [] };
    const imported = explicit
      ? scanImports(source, new Set([NUXT_IMPORTS]), alias, binding.access === "call", () => {})
      : [];
    const found = writesInFile(ctx, source, imported, alias, binding, implicit ? name : undefined);
    for (const write of found) {
      const key = `${write.file}:${write.range.start}`;
      if (implicit === "by-name") {
        if (!writes.has(key)) writes.set(key, { ...write, byName: true });
      } else writes.set(key, write);
    }
  }
}

/** An identifier that no declaration in `scope` binds, so it reads a global. */
function isUnbound(scope: ScriptScope, id: Node): boolean {
  return !scope.references.get(id)?.resolved?.defs.length;
}

function isGlobalIn(scope: ScriptScope): IsGlobal {
  return (id) => isUnbound(scope, id);
}

/** Direct writes through `this` in `fn`, outside nested functions that rebind it. */
export function findThisWrites(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  fn: FunctionNode,
  collectionAt: CollectionAt,
): SharedStateWrite[] {
  const parents = parentIndex(scope);
  const isGlobal = isGlobalIn(scope);
  return thisExpressions(fn.body, scope.visitorKeys).flatMap((self) => {
    const write = classifyWrite(self, parents, "reactive", false, collectionAt, isGlobal);
    return write ? [toWrite(ctx, file, text, write, "script")] : [];
  });
}

/**
 * Direct writes to `variable` inside its own module, such as the mutators that sit next to
 * exported state, including writes through `this` in the methods of a `reactive({ ... })` literal.
 */
export function findLocalStateWrites(
  ctx: RuleContext,
  file: string,
  text: string,
  scope: ScriptScope,
  variable: ScopeVariable,
  shape: SharedStateBinding["shape"],
  collectionAt: CollectionAt,
): LocalStateWrite[] {
  const parents = parentIndex(scope);
  const isGlobal = isGlobalIn(scope);
  const writes: LocalStateWrite[] = [];
  const add = (write: ClassifiedWrite | undefined) => {
    if (!write) return;
    let enclosing = parents(write.node);
    while (enclosing && !isFunctionNode(enclosing)) {
      if (enclosing.type === "PropertyDefinition" || enclosing.type === "ClassBody") return;
      enclosing = parents(enclosing);
    }
    writes.push({
      ...toWrite(ctx, file, text, write, "script"),
      node: write.node,
      targetNode: write.target,
      assignment: write.assignment,
      enclosingFunction: enclosing,
    });
  };
  for (const reference of variable.references) {
    if (reference.init) continue;
    add(
      classifyWrite(scopeNode(reference.identifier), parents, shape, false, collectionAt, isGlobal),
    );
  }
  if (shape !== "reactive") return writes;
  for (const definition of variable.defs) {
    const declarator = scopeNode(definition.node);
    if (declarator.type !== "VariableDeclarator") continue;
    const init = unwrapExpression(declarator.init, TYPE_AND_PARENS);
    if (init?.type !== "CallExpression" && init?.type !== "NewExpression") continue;
    const literal = unwrapExpression(init.arguments.at(0), TYPE_AND_PARENS);
    if (literal?.type !== "ObjectExpression") continue;
    for (const property of literal.properties) {
      if (property.type !== "Property" || property.value.type !== "FunctionExpression") continue;
      for (const self of thisExpressions(property.value.body, scope.visitorKeys))
        add(classifyWrite(self, parents, "reactive", false, collectionAt, isGlobal));
    }
  }
  return writes;
}

/** `this` in a function body, outside nested functions that rebind it. */
function thisExpressions(
  body: Node | null,
  keys: ScriptScope["visitorKeys"],
): NodeOf<"ThisExpression">[] {
  const found: NodeOf<"ThisExpression">[] = [];
  const stack: Node[] = body ? [body] : [];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.type === "ThisExpression") found.push(node);
    if (rebindsThis(node)) continue;
    for (const key of keys[node.type] ?? []) {
      const value: unknown = Reflect.get(node, key);
      for (const child of Array.isArray(value) ? value : [value])
        if (isNode(child)) stack.push(child);
    }
  }
  return found;
}

export function rebindsThis(node: Node): boolean {
  return (
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration" ||
    node.type === "ClassBody"
  );
}

/** Only literal initializers and unshadowed collection constructors establish a receiver kind. */
export function stateCollections(
  scope: ScriptScope,
  initialValue: Node | null | undefined,
): CollectionAt {
  return (path) => {
    let value: Node | null | undefined = unwrapExpression(initialValue, TYPE_AND_PARENS);
    for (const key of path) {
      if (key === null) return undefined;
      if (value?.type === "ArrayExpression" && /^(0|[1-9]\d*)$/.test(key)) {
        if (value.elements.some((item) => item?.type === "SpreadElement")) return undefined;
        value = unwrapExpression(value.elements.at(Number(key)), TYPE_AND_PARENS);
        continue;
      }
      if (value?.type !== "ObjectExpression") return undefined;
      let propertyValue: Node | undefined;
      for (const property of value.properties) {
        const name =
          property.type === "Property" ? propertyName(property.key, property.computed) : null;
        if (property.type !== "Property" || name === null) propertyValue = undefined;
        else if (name === key)
          propertyValue = property.kind === "init" ? property.value : undefined;
      }
      value = unwrapExpression(propertyValue, TYPE_AND_PARENS);
    }
    if (value?.type === "ArrayExpression") return "array";
    if (value?.type !== "NewExpression" || value.callee.type !== "Identifier") return undefined;
    if (!isUnbound(scope, value.callee)) return undefined;
    switch (value.callee.name) {
      case "Array":
        return "array";
      case "Map":
        return "map";
      case "Set":
        return "set";
      default:
        return undefined;
    }
  };
}

function writesInFile(
  ctx: RuleContext,
  source: LoadedSource,
  imported: ImportedRoot[],
  owner: ExportSlot,
  binding: SharedStateBinding,
  implicitName?: string,
): SharedStateWrite[] {
  const { script, setup, text, file } = source;
  const writes: SharedStateWrite[] = [];
  const templateNames = new Map<string, Entry>();
  const scriptNames = moduleValueNames(script);
  const setupNames = moduleValueNames(setup);
  const hoistedSetupNames = new Set<string>();
  for (const statement of setup?.ast.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const specifier of statement.specifiers)
      if (specifier.type !== "ImportSpecifier" || specifier.importKind !== "type")
        hoistedSetupNames.add(specifier.local.name);
  }
  const collectionAt = binding.collectionAt ?? (() => undefined);

  const visitReference = (id: Node, entry: Entry, scope: ScriptScope) => {
    const parents = parentIndex(scope);
    const match = rootFrom(id, entry, parents, owner);
    if (!match) return;
    const { root } = match;
    const isGlobal: IsGlobal = (name) =>
      isUnbound(scope, name) && !(scope === setup ? scriptNames : hoistedSetupNames).has(name.name);
    const write = classifyWrite(root, parents, binding.shape, false, collectionAt, isGlobal);
    if (write) writes.push(toWrite(ctx, file, text, write, "script"));
    if (!entry.call) return;
    const declarator = parents(root);
    if (declarator?.type !== "VariableDeclarator" || declarator.init !== root) return;
    const declaration = parents(declarator);
    if (declarator.id.type !== "Identifier" || declaration?.type !== "VariableDeclaration") return;
    if (declaration.kind !== "const") return;
    for (const derived of declaredVariables(scope, declarator))
      visitRoots(derived, { call: false }, scope);
  };

  const visitRoots = (variable: ScopeVariable, entry: Entry, scope: ScriptScope) => {
    if (setup && isModuleVariable(variable)) {
      if (scope === setup || !setupNames.has(variable.name)) {
        templateNames.set(variable.name, entry);
        if (scope !== setup)
          for (const id of unresolvedIds(setup, variable.name)) visitReference(id, entry, setup);
      }
      if (script && scope === setup && hoistedSetupNames.has(variable.name))
        for (const id of unresolvedIds(script, variable.name)) visitReference(id, entry, script);
    }
    for (const reference of variable.references)
      if (!reference.init) visitReference(scopeNode(reference.identifier), entry, scope);
  };

  if (implicitName) {
    const call = binding.access === "call";
    for (const scope of [script, setup]) {
      if (!scope || (scope === setup && scriptNames.has(implicitName))) continue;
      for (const id of unresolvedIds(scope, implicitName)) visitReference(id, { call }, scope);
    }
  }

  for (const { variable, entry, scope } of imported) visitRoots(variable, entry, scope);

  if (templateNames.size && source.descriptor)
    writes.push(
      ...templateWrites(
        ctx,
        source,
        templateNames,
        owner,
        binding.shape,
        collectionAt,
        new Set([...scriptNames, ...setupNames]),
      ),
    );
  return writes;
}

function templateWrites(
  ctx: RuleContext,
  source: LoadedSource,
  names: ReadonlyMap<string, Entry>,
  owner: ExportSlot,
  shape: SharedStateBinding["shape"],
  collectionAt: CollectionAt,
  scriptNames: ReadonlySet<string>,
): SharedStateWrite[] {
  const writes: SharedStateWrite[] = [];
  walkTemplateExpressions(templateAstFromDescriptor(source.descriptor), (ast, locals, mode) => {
    const shadowed = mode === "handler" ? new Set([...locals, "$event"]) : locals;
    const references = templateExpressionReferences(ast).map(({ id }) => id);
    const globals = new Set<Node>(references);
    const isGlobal: IsGlobal = (id) =>
      !shadowed.has(id.name) && !scriptNames.has(id.name) && globals.has(id);
    for (const id of references) {
      const entry = names.get(id.name);
      if (!entry || shadowed.has(id.name)) continue;
      const match = rootFrom(id, entry, linkedParentOf, owner);
      if (!match) continue;
      const write = classifyWrite(
        match.root,
        linkedParentOf,
        shape,
        match.direct,
        collectionAt,
        isGlobal,
        mode === "model" ? ast : undefined,
      );
      if (write) writes.push(toWrite(ctx, source.file, source.text, write, "template"));
    }
  });
  return writes;
}

interface ClassifiedWrite {
  kind: SharedStateWrite["kind"];
  node: Node;
  target: Node;
  path: PropertyPath;
  assignment?: Assignment;
  assignedKeys?: readonly string[];
}

/**
 * Whether the member chain that starts at `root` is written. `unwrapped` is true in templates,
 * where a ref reads without `.value`.
 */
function classifyWrite(
  root: Node,
  parents: ParentLookup,
  shape: SharedStateBinding["shape"],
  unwrapped: boolean,
  collectionAt: CollectionAt,
  isGlobal: IsGlobal,
  modelTarget?: Node,
): ClassifiedWrite | undefined {
  const segments: Array<string | null> = [];
  let node = root;
  let lastMember: NodeOf<"MemberExpression"> | undefined;
  let parent: Node | undefined;
  for (;;) {
    parent = parents(node);
    while (parent && isTypeOrParenWrapper(parent)) {
      node = parent;
      parent = parents(node);
    }
    if (parent?.type !== "MemberExpression" || parent.object !== node) break;
    segments.push(memberName(parent));
    lastMember = parent;
    node = parent;
  }
  let depth = segments.length;
  if (shape === "ref" && !unwrapped) {
    if (segments[0] !== "value") return undefined;
    depth -= 1;
  }
  // A reactive object is written through its properties; a ref also through its own value.
  const writable = depth >= (shape === "reactive" ? 1 : 0);
  const path = segments.slice(segments.length - depth);
  if (modelTarget && node === modelTarget && writable)
    return { kind: "v-model", node, target: node, path };
  const assignment = writable ? assignmentOf(node, parents) : undefined;
  if (assignment)
    return {
      kind: "assignment",
      node: parent === assignment ? assignment : node,
      target: node,
      path,
      assignment,
    };
  if (parent?.type === "UpdateExpression" && parent.argument === node && writable)
    return { kind: "update", node: parent, target: node, path };
  if (
    parent?.type === "UnaryExpression" &&
    parent.operator === "delete" &&
    parent.argument === node &&
    depth >= 1
  )
    return { kind: "delete", node: parent, target: node, path };
  if (parent?.type === "CallExpression" && parent.callee === node && lastMember) {
    const method = segments.at(-1);
    if (depth >= 1 && method) {
      const collection = collectionAt(segments.slice(segments.length - depth, -1));
      if (
        (collection === "array" && ARRAY_MUTATORS.has(method)) ||
        (collection === "map" && MAP_MUTATORS.has(method)) ||
        (collection === "set" && SET_MUTATORS.has(method))
      )
        return {
          kind: "mutating-call",
          node: parent,
          target: lastMember.object,
          path: path.slice(0, -1),
        };
    }
  }
  if (
    parent?.type === "CallExpression" &&
    parent.arguments.at(0) === node &&
    parent.arguments.length > 1 &&
    depth >= 0 &&
    isObjectAssign(parent.callee, isGlobal)
  )
    return {
      kind: "mutating-call",
      node: parent,
      target: node,
      path,
      assignedKeys: path.length
        ? undefined
        : [...new Set(parent.arguments.slice(1).flatMap(objectLiteralKeys))],
    };
  return undefined;
}

/** What writes `node` when it is an assignment target, directly or inside a destructuring pattern. */
export function assignmentOf(node: Node, parents: ParentLookup): Assignment | undefined {
  let target = node;
  for (let parent = parents(target); parent; parent = parents(target)) {
    if (
      parent.type === "AssignmentExpression" ||
      parent.type === "ForInStatement" ||
      parent.type === "ForOfStatement"
    )
      return parent.left === target ? parent : undefined;
    if (
      (parent.type === "AssignmentPattern" && parent.left === target) ||
      (parent.type === "RestElement" && parent.argument === target) ||
      (parent.type === "ArrayPattern" && parent.elements.some((element) => element === target)) ||
      (parent.type === "Property" &&
        parent.value === target &&
        parents(parent)?.type === "ObjectPattern") ||
      (parent.type === "ObjectPattern" && parent.properties.some((property) => property === target))
    )
      target = parent;
    else return undefined;
  }
  return undefined;
}

/** Match export slots against the reference's actual member chain, not all possible paths. */
function rootFrom(
  id: Node,
  entry: Entry,
  parents: ParentLookup,
  owner: ExportSlot,
): { root: Node; direct: boolean } | undefined {
  const memberOf = (node: Node, name: string) => {
    const parent = parents(node);
    return parent?.type === "MemberExpression" &&
      parent.object === node &&
      memberName(parent) === name
      ? parent
      : undefined;
  };
  const finish = (node: Node) => {
    const direct = node === id;
    if (!entry.call) return { root: node, direct };
    const call = parents(node);
    return call?.type === "CallExpression" && call.callee === node
      ? { root: call, direct }
      : undefined;
  };
  if (!entry.slot) return finish(id);
  const first = entry.namespace ? memberOf(id, entry.slot.name) : id;
  if (!first) return undefined;
  if (entry.slot === owner) return finish(first);

  const pending: Array<{ slot: ExportSlot; node: Node }> = [{ slot: entry.slot, node: first }];
  const visited = new Map<Node, Set<ExportSlot>>();
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { slot, node } = next;
    if (slot === owner) {
      const match = finish(node);
      if (match) return match;
      continue;
    }
    let slots = visited.get(node);
    if (!slots) visited.set(node, (slots = new Set()));
    if (slots.has(slot)) continue;
    slots.add(slot);
    for (const origin of slot.origins) {
      const member = origin.namespace ? memberOf(node, origin.slot.name) : node;
      if (member) pending.push({ slot: origin.slot, node: member });
    }
  }
  return undefined;
}

function toWrite(
  ctx: RuleContext,
  file: string,
  source: string,
  write: ClassifiedWrite,
  location: SharedStateWrite["in"],
): SharedStateWrite {
  const [start, end] = offsetsOf(write.node);
  const [targetStart, targetEnd] = offsetsOf(write.target);
  return {
    file,
    range: ctx.helpers.rangeFromOffsets(file, source, start, end),
    kind: write.kind,
    in: location,
    target: source.slice(targetStart, targetEnd),
    path: write.path,
    ...(write.assignedKeys?.length && { assignedKeys: write.assignedKeys }),
  };
}

// Script nodes come from typescript-estree and carry `range`; template expressions come from oxc.
function offsetsOf(node: Node): [number, number] {
  return node.range ?? [node.start, node.end];
}

function isObjectAssign(callee: Node, isGlobal: IsGlobal): boolean {
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Object" &&
    isGlobal(callee.object) &&
    memberName(callee) === "assign"
  );
}

/**
 * The name a member access spells, such as `b` for `a.b`, `a["b"]` and `a[0]` (as `"0"`). Unlike
 * core/ast `memberName`, a number key has a name and a template literal key does not.
 */
export function memberName(node: Node): string | null {
  return node.type === "MemberExpression" ? propertyName(node.property, node.computed) : null;
}

function propertyName(property: Node, computed: boolean): string | null {
  if (!computed && property.type === "Identifier") return property.name;
  if (
    property.type === "Literal" &&
    (typeof property.value === "string" || typeof property.value === "number")
  )
    return String(property.value);
  return null;
}

function objectLiteralKeys(node: Node): string[] {
  const object = unwrapExpression(node, TYPE_AND_PARENS);
  if (object.type !== "ObjectExpression") return [];
  return object.properties.flatMap((property) => {
    if (property.type === "SpreadElement") return objectLiteralKeys(property.argument);
    const name = ownPropertyName(property);
    return name === null ? [] : [name];
  });
}

export function ownPropertyName(property: Node): string | null {
  if (property.type !== "Property") return null;
  const name = propertyName(property.key, property.computed);
  if (
    name === "__proto__" &&
    !property.computed &&
    !property.method &&
    !property.shorthand &&
    property.kind === "init"
  )
    return null;
  return name;
}
