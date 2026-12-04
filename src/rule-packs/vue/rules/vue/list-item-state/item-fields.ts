import type { Program, TSSignature } from "oxc-parser";
import { patternNames, type Node, type NodeOf } from "../../../../../core/ast.js";
import type { SfcHandle } from "../../../../../core/index.js";
import { declarationOf, unwrapTs, walkNodes } from "./nodes.js";

export const KEY_FIELDS = ["id", "uuid", "key"];

const REACTIVE_ARRAY_APIS: ReadonlySet<string | undefined> = new Set([
  "ref",
  "shallowRef",
  "reactive",
  "shallowReactive",
]);
const ARRAY_TYPE_NAMES: ReadonlySet<string> = new Set(["Array", "ReadonlyArray"]);
const KEY_TYPES: ReadonlySet<string> = new Set([
  "TSStringKeyword",
  "TSNumberKeyword",
  "TSSymbolKeyword",
]);

type Call = NodeOf<"CallExpression">;
type ArrayLiteral = NodeOf<"ArrayExpression">;
type TypeDeclaration = NodeOf<"TSInterfaceDeclaration" | "TSTypeAliasDeclaration">;

/** What the fields of one `v-for` source are collected from, and whether to keep only sure ones. */
interface Collector {
  fields: Set<string>;
  types: Map<string, TypeDeclaration>;
  /** Count only required `string`, `number` or `symbol` members, and let a literal array replace the rest. */
  verify: boolean;
}

/** A `v-for` source that names a binding: `items`, or `props.items` and `$props.items`. */
interface SourceName {
  viaProps: string | undefined;
  name: string;
}

/** Fields that are unique per item in every object of a literal array. */
export function distinctLiteralKeys(array: ArrayLiteral): Set<string> {
  if (!array.elements.length) return new Set();
  return new Set(
    KEY_FIELDS.filter((field) => {
      const values = new Set<string | number>();
      return array.elements.every((item) => {
        const object = unwrapTs(item);
        if (
          object?.type !== "ObjectExpression" ||
          object.properties.some(
            (prop) => prop.type !== "Property" || prop.computed || prop.kind !== "init",
          )
        )
          return false;
        const property = object.properties.findLast(
          (prop) => prop.type === "Property" && keyText(prop.key) === field,
        );
        const literal = unwrapTs(property?.type === "Property" ? property.value : undefined);
        if (literal?.type !== "Literal") return false;
        const value = literal.value;
        const usable =
          typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
        if (!usable || values.has(value)) return false;
        values.add(value);
        return true;
      });
    }),
  );
}

/** Fields the items of `source` have, read from its script literal or declared type. */
export function declaredItemFields(program: Program | undefined, source: string): Set<string> {
  const fields = new Set<string>();
  const match = parseSource(source);
  if (!program || !match) return fields;
  const collector: Collector = {
    fields,
    types: typeDeclarations(program.body, false),
    verify: false,
  };
  walkNodes(program, (node) => {
    if (node.type === "VariableDeclarator" && !match.viaProps)
      inspectDeclarator(collector, node, match.name);
    if (node.type === "CallExpression") inspectDefineProps(collector, node, match.name);
  });
  return fields;
}

/**
 * Fields every item of `source` provably has, so that keying by one is safe: a literal with a
 * distinct value per item, or a required `string`, `number` or `symbol` member of the declared type.
 */
export function verifiedItemFields(
  program: Program | undefined,
  source: string,
  sfc: SfcHandle,
): Set<string> {
  const fields = new Set<string>();
  const match = parseSource(source);
  if (!program || !match) return fields;
  const body = setupStatements(program.body, sfc);
  const collector: Collector = { fields, types: typeDeclarations(body, true), verify: true };
  const localName = match.viaProps ?? match.name;
  let props: Call | undefined;
  for (const statement of body) {
    const declaration = declarationOf(statement);
    if (shadowsName(declaration, localName)) return fields;
    if (declaration?.type === "ExpressionStatement" && isPropsMacro(declaration.expression))
      props = declaration.expression;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const binding of declaration.declarations) {
      if (isPropsMacro(binding.init)) props = binding.init;
      if (!patternNames(binding.id).includes(localName)) continue;
      readBinding(collector, binding, match, localName);
      return fields;
    }
  }
  if ((!match.viaProps || match.viaProps === "$props") && props)
    addProp(collector, props, match.name);
  return fields;
}

function parseSource(source: string): SourceName | undefined {
  const match = /^(?:(props|\$props)\.)?([A-Za-z_$][\w$]*)$/.exec(source.trim());
  const name = match?.at(2);
  return name === undefined ? undefined : { viaProps: match?.at(1), name };
}

/** The statements of `<script setup>`; a normal `<script>` binding is not setup state. */
function setupStatements(body: Program["body"], sfc: SfcHandle): Program["body"] {
  if (!sfc.blockHashes.script) return body;
  const setupStart = sfc.blockOffsetToFileOffset("scriptSetup", 0);
  const scriptStart = sfc.blockOffsetToFileOffset("script", 0);
  return body.filter(
    (statement) =>
      statement.start >= setupStart && (setupStart > scriptStart || statement.start < scriptStart),
  );
}

// Differs from macro-types `localTypes`: the first declaration wins when verifying and the last
// otherwise, and same-named interfaces are not merged.
function typeDeclarations(body: readonly Node[], keepFirst: boolean): Map<string, TypeDeclaration> {
  const types = new Map<string, TypeDeclaration>();
  for (const statement of body) {
    const declaration = declarationOf(statement);
    if (
      declaration?.type !== "TSInterfaceDeclaration" &&
      declaration?.type !== "TSTypeAliasDeclaration"
    )
      continue;
    if (keepFirst && types.has(declaration.id.name)) continue;
    types.set(declaration.id.name, declaration);
  }
  return types;
}

/** The members of an inline type, a local interface or alias, or an intersection of them. */
function membersOf(
  types: ReadonlyMap<string, TypeDeclaration>,
  type: Node | null | undefined,
  seen = new Set<Node>(),
): TSSignature[] {
  if (!type || seen.has(type)) return [];
  seen.add(type);
  switch (type.type) {
    case "TSTypeLiteral":
      return type.members;
    case "TSInterfaceDeclaration":
      return type.body.body;
    case "TSTypeAliasDeclaration":
      return membersOf(types, type.typeAnnotation, seen);
    case "TSTypeReference":
      return type.typeName.type === "Identifier"
        ? membersOf(types, types.get(type.typeName.name), seen)
        : [];
    case "TSIntersectionType":
      return type.types.flatMap((part) => membersOf(types, part, seen));
    default:
      return [];
  }
}

/** The item type of `T[]`, `Array<T>`, `ReadonlyArray<T>` and `readonly T[]`. */
function elementType(type: Node | null | undefined): Node | undefined {
  if (type?.type === "TSArrayType") return type.elementType;
  if (type?.type === "TSTypeReference")
    return type.typeName.type === "Identifier" && ARRAY_TYPE_NAMES.has(type.typeName.name)
      ? type.typeArguments?.params.at(0)
      : undefined;
  if (type?.type === "TSTypeOperator") return elementType(type.typeAnnotation);
  return undefined;
}

/** The text of a key, whether or not it is computed: `id` and `"id"` give `id`, and so does `[id]`. */
function keyText(key: Node | null | undefined): string | undefined {
  if (key?.type === "Identifier") return key.name;
  return key?.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

function memberKey(member: Node, allowComputed: boolean): string | undefined {
  if (
    member.type !== "Property" &&
    member.type !== "TSPropertySignature" &&
    member.type !== "TSMethodSignature"
  )
    return undefined;
  return member.computed && !allowComputed ? undefined : keyText(member.key);
}

function isRequiredScalar(member: TSSignature): boolean {
  return (
    member.type === "TSPropertySignature" &&
    !member.optional &&
    !member.computed &&
    member.typeAnnotation !== null &&
    KEY_TYPES.has(member.typeAnnotation.typeAnnotation.type)
  );
}

function addMembers(collector: Collector, type: Node | null | undefined): void {
  for (const member of membersOf(collector.types, type)) {
    const key = memberKey(member, true);
    if (key !== undefined && (!collector.verify || isRequiredScalar(member)))
      collector.fields.add(key);
  }
}

/** The keys every object of an array literal has; an element that is not an object adds none. */
function addLiteral(collector: Collector, array: ArrayLiteral): void {
  const objects = array.elements.filter(
    (item): item is NodeOf<"ObjectExpression"> => item?.type === "ObjectExpression",
  );
  if (!objects.length || objects.length !== array.elements.length) return;
  const [first, ...rest] = objects.map(
    (object) =>
      new Set(
        object.properties.flatMap((property) => {
          const key = property.type === "Property" ? keyText(property.key) : undefined;
          return key === undefined ? [] : [key];
        }),
      ),
  );
  for (const key of first) if (rest.every((keys) => keys.has(key))) collector.fields.add(key);
}

/** `const items = ref<Item[]>([...])`, `const items: Item[] = []` and `const items = [...]`. */
function inspectDeclarator(
  collector: Collector,
  node: NodeOf<"VariableDeclarator">,
  name: string,
): void {
  if (node.id.type !== "Identifier" || node.id.name !== name) return;
  let init: Node | null | undefined = unwrapTs(node.init);
  if (init?.type === "CallExpression") {
    const argument = unwrapTs(init.arguments.at(0));
    if (
      collector.verify &&
      (argument?.type !== "ArrayExpression" || !REACTIVE_ARRAY_APIS.has(calleeIdentifier(init)))
    )
      return;
    addMembers(collector, elementType(init.typeArguments?.params.at(0)));
    init = argument;
  }
  if (init?.type !== "ArrayExpression") return;
  if (!collector.verify) addLiteral(collector, init);
  else if (init.elements.length) {
    collector.fields.clear();
    for (const field of distinctLiteralKeys(init)) collector.fields.add(field);
  } else addMembers(collector, elementType(node.id.typeAnnotation?.typeAnnotation));
}

/** `defineProps<{ items: Item[] }>()` declares the type of the `items` prop. */
function inspectDefineProps(collector: Collector, node: Call, name: string): void {
  if (calleeIdentifier(node) !== "defineProps") return;
  for (const member of membersOf(collector.types, node.typeArguments?.params.at(0))) {
    if (member.type === "TSPropertySignature" && memberKey(member, true) === name)
      addMembers(collector, elementType(member.typeAnnotation?.typeAnnotation));
  }
}

function calleeIdentifier(call: Call): string | undefined {
  return call.callee.type === "Identifier" ? call.callee.name : undefined;
}

/** The `defineProps(...)` call, also when `withDefaults(defineProps(...), ...)` wraps it. */
function definePropsCall(node: Node | null | undefined): Call | undefined {
  if (node?.type !== "CallExpression") return undefined;
  const call = calleeIdentifier(node) === "withDefaults" ? node.arguments.at(0) : node;
  return call?.type === "CallExpression" && calleeIdentifier(call) === "defineProps"
    ? call
    : undefined;
}

function isPropsMacro(node: Node | null | undefined): node is Call {
  return definePropsCall(node) !== undefined;
}

/** Whether an import, function or class declaration binds `name` and hides any prop of that name. */
function shadowsName(declaration: Node | null, name: string): boolean {
  if (declaration?.type === "ImportDeclaration")
    return (
      declaration.importKind !== "type" &&
      declaration.specifiers.some((specifier) => specifier.local.name === name)
    );
  if (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration")
    return declaration.id?.name === name;
  return false;
}

/** The declarator that binds the source: a prop destructured from `defineProps`, or a local value. */
function readBinding(
  collector: Collector,
  binding: NodeOf<"VariableDeclarator">,
  { viaProps, name }: SourceName,
  localName: string,
): void {
  const macro = isPropsMacro(binding.init) ? binding.init : undefined;
  if (viaProps) {
    if (binding.id.type === "Identifier" && binding.id.name === localName && macro)
      addProp(collector, macro, name);
    return;
  }
  if (!macro || binding.id.type !== "ObjectPattern") {
    inspectDeclarator(collector, binding, name);
    return;
  }
  for (const entry of binding.id.properties) {
    if (entry.type !== "Property" || entry.computed) continue;
    const target = entry.value.type === "AssignmentPattern" ? entry.value.left : entry.value;
    if (target.type !== "Identifier" || target.name !== localName) continue;
    const prop = keyText(entry.key);
    if (prop !== undefined)
      addProp(
        collector,
        macro,
        prop,
        entry.value.type === "AssignmentPattern" ? entry.value.right : undefined,
      );
    return;
  }
}

/** Adds the fields of the `prop` prop's declared item type, then drops those its default does not keep. */
function addProp(collector: Collector, macro: Call, prop: string, fallback?: Node): void {
  const member = membersOf(
    collector.types,
    definePropsCall(macro)?.typeArguments?.params.at(0),
  ).find((entry) => memberKey(entry, false) === prop);
  addMembers(
    collector,
    elementType(
      member?.type === "TSPropertySignature" ? member.typeAnnotation?.typeAnnotation : undefined,
    ),
  );
  if (fallback) restrictToDefault(collector.fields, fallback);
  if (calleeIdentifier(macro) !== "withDefaults") return;
  const defaults = unwrapTs(macro.arguments.at(1));
  if (
    defaults?.type !== "ObjectExpression" ||
    defaults.properties.some((entry) => entry.type !== "Property" || entry.computed)
  ) {
    collector.fields.clear();
    return;
  }
  const property = defaults.properties.findLast(
    (entry) => entry.type === "Property" && keyText(entry.key) === prop,
  );
  if (property?.type === "Property") restrictToDefault(collector.fields, property.value);
}

/** Keeps only the fields a default array also proves; an empty default proves nothing, so keeps all. */
function restrictToDefault(fields: Set<string>, expression: Node): void {
  let value: Node = unwrapTs(expression);
  if (value.type === "ArrowFunctionExpression") value = unwrapTs(value.body);
  if (value.type === "ArrayExpression" && value.elements.length === 0) return;
  const valid = value.type === "ArrayExpression" ? distinctLiteralKeys(value) : undefined;
  for (const field of fields) if (!valid?.has(field)) fields.delete(field);
}
