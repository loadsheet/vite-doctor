import type { SFCDescriptor } from "@vue/compiler-sfc";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { namedImportSource } from "../../../../core/internal/doctor-helpers/framework-calls.js";
import { isRecord } from "../../../../core/internal/utils.js";
import { literalStrings, localTypes, typeMembers } from "./macro-types.js";
import {
  isUndefined,
  memberName,
  parentOf,
  propertyName,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

type LocalTypes = NonNullable<ReturnType<typeof localTypes>>;
type CallNode = NodeOf<"CallExpression">;
type HasLocalBinding = (node: Node) => boolean;
type NodeText = (node: Node) => string;

interface ModelProp {
  name: string;
  node: Node;
  hasDefault: boolean;
  typeArgument?: string;
  options?: string;
}

const propConstructors = new Set([
  "Array",
  "Boolean",
  "Date",
  "Function",
  "Number",
  "Object",
  "String",
  "Symbol",
]);

export const preferDefineModel = createRule({
  meta: {
    id: "vue/style/prefer-define-model",
    title: "Prefer defineModel for component v-model",
    category: "style",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/sfc-script-setup.html#definemodel",
    requires: { sfc: true, script: true, vue: true },
    prefilter: { calls: ["defineProps"] },
    frameworkVersions: { vue: ">=3.4" },
  },
  create(ctx) {
    const { options } = ctx;
    const allowDefaultModelValue = isRecord(options) && options.allowDefaultModelValue;
    // Boundary: SfcHandle types the compiler-sfc descriptor as unknown.
    if (!(ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup) return;

    const text: NodeText = (node) => ctx.file.text.slice(node.start, node.end);
    const isLocal: HasLocalBinding = (node) => ctx.helpers.hasLocalBinding(node);
    let types: LocalTypes | undefined;
    const props: ModelProp[] = [];
    const emits = new Set<string>();
    const seeded = new Set<string | undefined>();
    let hasDefineModel = false;

    return {
      Program(node) {
        types = localTypes(node.body);
      },
      CallExpression(node) {
        if (ctx.helpers.isCall(node, "defineModel")) hasDefineModel = true;
        if (ctx.helpers.isCall(node, "defineProps"))
          props.push(...modelProps(node, types ?? new Map(), text, isLocal));
        if (ctx.helpers.isCall(node, "defineEmits"))
          for (const event of emitNames(node, types ?? new Map())) emits.add(event);
        const seededProp = vModelDefaultValueProp(node, isLocal);
        if (seededProp !== null) seeded.add(seededProp);
      },
      "Program:exit"() {
        if (hasDefineModel) return;
        const reported = new Set<string>();
        for (const prop of props) {
          if (!emits.has(`update:${prop.name}`) || reported.has(prop.name)) continue;
          if (seeded.has(prop.name) || seeded.has(undefined)) continue;
          if (!allowDefaultModelValue && prop.name === "modelValue" && prop.hasDefault) continue;
          reported.add(prop.name);
          ctx.report(
            diagnostics.VUE0014({
              why: `${prop.name} and update:${prop.name} can be declared with defineModel().`,
              fix: `Use ${defineModelCall(prop)}.`,
            }),
            {
              ruleId: "vue/style/prefer-define-model",
              severity: ctx.severity,
              category: "style",
              file: ctx.file.path,
              range: ctx.range(prop.node),
            },
          );
        }
      },
    };
  },
});

function vModelDefaultValueProp(
  node: CallNode,
  hasLocalBinding: HasLocalBinding,
): string | undefined | null {
  const many = isVueUseModelCallee(node.callee, "useVModels", hasLocalBinding);
  if (!many && !isVueUseModelCallee(node.callee, "useVModel", hasLocalBinding)) return null;
  const optionsIndex = many ? 2 : 3;
  const args = node.arguments;
  const spreadIndex = args.findIndex((arg) => arg.type === "SpreadElement");
  const options = args.at(optionsIndex);
  if (spreadIndex < 0 || spreadIndex > optionsIndex) {
    if (!options || isUndefined(options, (id) => !hasLocalBinding(id))) return null;
    if (
      options.type === "ObjectExpression" &&
      options.properties.every((option) => {
        const name = propertyName(option);
        return (
          option.type === "Property" &&
          !option.computed &&
          name !== undefined &&
          name !== "defaultValue" &&
          name !== "__proto__"
        );
      })
    )
      return null;
  }
  if (many) return undefined;
  if (spreadIndex >= 0 && spreadIndex <= 1) return undefined;
  const key = args.at(1);
  if (!key || isUndefined(key, (id) => !hasLocalBinding(id))) return "modelValue";
  return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

function isVueUseModelCallee(
  callee: Node,
  name: "useVModel" | "useVModels",
  hasLocalBinding: HasLocalBinding,
): boolean {
  const namespace = callee.type === "MemberExpression";
  if (namespace && memberName(callee) !== name) return false;
  const identifier = namespace ? callee.object : callee;
  if (identifier.type !== "Identifier") return false;
  if (!hasLocalBinding(identifier)) return !namespace && identifier.name === name;
  const source = namedImportSource(identifier, name, namespace);
  return source === "@vueuse/core" || source === "#imports";
}

function defineModelCall(prop: ModelProp): string {
  const args = [
    ...(prop.name === "modelValue"
      ? []
      : [`'${JSON.stringify(prop.name).slice(1, -1).replaceAll("'", "\\'")}'`]),
    ...(prop.options ? [prop.options] : []),
  ];
  return `defineModel${prop.typeArgument ? `<${prop.typeArgument}>` : ""}(${args.join(", ")})`;
}

function modelProps(
  call: CallNode,
  types: LocalTypes,
  text: NodeText,
  hasLocalBinding: HasLocalBinding,
): ModelProp[] {
  return declaredModelProps(call, types, text, hasLocalBinding).filter(
    (prop) => !hasDestructureDefault(call, prop.name),
  );
}

function declaredModelProps(
  call: CallNode,
  types: LocalTypes,
  text: NodeText,
  hasLocalBinding: HasLocalBinding,
): ModelProp[] {
  const typeArgument = call.typeArguments?.params.at(0);
  if (typeArgument) return typeModelProps(call, typeArgument, types, text);
  const arg = call.arguments.at(0);
  if (arg?.type === "ArrayExpression")
    return stringElements(arg).map(({ name, node }) => ({ name, node, hasDefault: false }));
  const properties = staticProperties(arg);
  if (!properties) return [];
  const isConstructor = (node: Node | null) =>
    node?.type === "Identifier" && propConstructors.has(node.name) && !hasLocalBinding(node);
  return properties.flatMap((property): ModelProp[] => {
    const name = propertyName(property);
    if (!name || property.type !== "Property" || property.kind !== "init" || property.method)
      return [];
    const value = property.value;
    const options = staticProperties(value);
    if (options) {
      if (
        options.some((option) => {
          const key = propertyName(option);
          return option.type !== "Property" || option.computed || key === "get" || key === "set";
        })
      )
        return [];
      return [
        {
          name,
          node: property,
          hasDefault: options.some((option) => propertyName(option) === "default"),
          options: text(value),
        },
      ];
    }
    if (value.type === "Literal" && value.value === null)
      return [{ name, node: property, hasDefault: false }];
    if (
      !isConstructor(value) &&
      !(value.type === "ArrayExpression" && value.elements.every(isConstructor))
    )
      return [];
    return [{ name, node: property, hasDefault: false, options: `{ type: ${text(value)} }` }];
  });
}

/** The string literals of an array, such as `defineProps(['a', 'b'])`. */
function stringElements(array: NodeOf<"ArrayExpression">) {
  return array.elements.flatMap((node) =>
    node?.type === "Literal" && typeof node.value === "string" ? [{ name: node.value, node }] : [],
  );
}

/** An object literal's properties, when every key is static and none repeats. */
function staticProperties(object: Node | null | undefined) {
  if (object?.type !== "ObjectExpression") return undefined;
  const properties = object.properties;
  const names = new Set<string>();
  for (const property of properties) {
    const name = propertyName(property);
    if (name === undefined || names.has(name)) return undefined;
    names.add(name);
  }
  return properties;
}

function hasDestructureDefault(call: CallNode, name: string): boolean {
  const binding = parentOf(call);
  return (
    binding?.type === "VariableDeclarator" &&
    binding.id.type === "ObjectPattern" &&
    binding.id.properties.some(
      (property) =>
        property.type === "Property" &&
        property.value.type === "AssignmentPattern" &&
        (propertyName(property) === name || property.computed),
    )
  );
}

function typeModelProps(
  call: CallNode,
  type: Node,
  types: LocalTypes,
  text: NodeText,
): ModelProp[] {
  const parent = parentOf(call);
  const hasDefaults =
    parent?.type === "CallExpression" &&
    parent.callee.type === "Identifier" &&
    parent.callee.name === "withDefaults" &&
    parent.arguments.at(0) === call;
  const defaults = hasDefaults ? staticProperties(parent.arguments.at(1)) : [];
  if (
    !defaults ||
    defaults.some(
      (property) =>
        property.type !== "Property" || (property.computed && property.key.type !== "Literal"),
    )
  )
    return [];
  const defaultProperties = new Map(defaults.map((property) => [propertyName(property), property]));
  return (typeMembers(type, types, new Set()) ?? []).flatMap((member: Node): ModelProp[] => {
    if (member.type !== "TSPropertySignature") return [];
    const name = propertyName(member);
    const valueType = member.typeAnnotation?.typeAnnotation;
    if (!name || !valueType) return [];
    const defaultProperty = defaultProperties.get(name);
    if (
      defaultProperty &&
      (defaultProperty.type !== "Property" ||
        defaultProperty.kind !== "init" ||
        defaultProperty.method)
    )
      return [];
    const options = member.optional ? [] : ["required: true"];
    if (defaultProperty) {
      const value = text(defaultProperty.value);
      options.push(
        `default: ${defaultProperty.value.type === "SequenceExpression" ? `(${value})` : value}`,
      );
    }
    return [
      {
        name,
        node: member,
        hasDefault: defaultProperty !== undefined,
        typeArgument: text(valueType),
        options: options.length ? `{ ${options.join(", ")} }` : undefined,
      },
    ];
  });
}

function emitNames(call: CallNode, types: LocalTypes): string[] {
  const typeArgument = call.typeArguments?.params.at(0);
  if (typeArgument) {
    if (typeArgument.type === "TSFunctionType")
      return literalStrings(firstParameterType(typeArgument)) ?? [];
    return (typeMembers(typeArgument, types, new Set()) ?? []).flatMap((member: Node) => {
      if (member.type === "TSCallSignatureDeclaration")
        return literalStrings(firstParameterType(member)) ?? [];
      const key = propertyName(member);
      return key ? [key] : [];
    });
  }
  const arg = call.arguments.at(0);
  if (arg?.type === "ArrayExpression") return stringElements(arg).map(({ name }) => name);
  return (staticProperties(arg) ?? []).flatMap((property) => {
    const name = propertyName(property);
    return name &&
      property.type === "Property" &&
      property.value.type === "Literal" &&
      property.value.value === null
      ? [name]
      : [];
  });
}

/** The type annotation of a signature's first parameter: `string` in `(e: string) => void`. */
function firstParameterType(signature: NodeOf<"TSFunctionType" | "TSCallSignatureDeclaration">) {
  const first = signature.params.at(0);
  return first && "typeAnnotation" in first ? first.typeAnnotation?.typeAnnotation : undefined;
}
