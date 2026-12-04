import type { AnyNode } from "../../../../core/rule-authoring.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { namedImportSource } from "../../../../core/internal/doctor-helpers/framework-calls.js";
import { literalStrings, localTypes, propertyKey, typeMembers } from "./macro-types.js";
import { parentOf } from "../../../../core/ast.js";

interface Options {
  allowDefaultModelValue?: boolean;
}

interface ModelProp {
  name: string;
  node: AnyNode;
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
    const options = (ctx.options ?? {}) as Options;
    if (!(ctx.file.sfc?.descriptor as AnyNode)?.scriptSetup) return;

    const text = (node: AnyNode) => ctx.file.text.slice(node.range[0], node.range[1]);
    let types: Map<string, AnyNode[]> | undefined;
    const props: ModelProp[] = [];
    const emits = new Set<string>();
    const seeded = new Set<string | undefined>();
    let hasDefineModel = false;

    return {
      Program(node: AnyNode) {
        types = localTypes(node.body ?? []);
      },
      CallExpression(node: AnyNode) {
        if (ctx.helpers.isCall(node, "defineModel")) hasDefineModel = true;
        if (ctx.helpers.isCall(node, "defineProps"))
          props.push(
            ...modelProps(node, types ?? new Map(), text, (id) => ctx.helpers.hasLocalBinding(id)),
          );
        if (ctx.helpers.isCall(node, "defineEmits"))
          for (const event of emitNames(node, types ?? new Map())) emits.add(event);
        const seededProp = vModelDefaultValueProp(node, (id) => ctx.helpers.hasLocalBinding(id));
        if (seededProp !== null) seeded.add(seededProp);
      },
      "Program:exit"() {
        if (hasDefineModel) return;
        const reported = new Set<string>();
        for (const prop of props) {
          if (!emits.has(`update:${prop.name}`) || reported.has(prop.name)) continue;
          if (seeded.has(prop.name) || seeded.has(undefined)) continue;
          if (!options.allowDefaultModelValue && prop.name === "modelValue" && prop.hasDefault)
            continue;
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
  node: AnyNode,
  hasLocalBinding: (id: AnyNode) => boolean,
): string | undefined | null {
  const many = isVueUseModelCallee(node.callee, "useVModels", hasLocalBinding);
  if (!many && !isVueUseModelCallee(node.callee, "useVModel", hasLocalBinding)) return null;
  const optionsIndex = many ? 2 : 3;
  const args: AnyNode[] = node.arguments;
  const spreadIndex = args.findIndex((arg) => arg.type === "SpreadElement");
  const options = args[optionsIndex];
  const isUndefined = (arg: AnyNode) =>
    arg?.type === "Identifier" && arg.name === "undefined" && !hasLocalBinding(arg);
  if (spreadIndex < 0 || spreadIndex > optionsIndex) {
    if (!options || isUndefined(options)) return null;
    if (
      options.type === "ObjectExpression" &&
      options.properties.every((option: AnyNode) => {
        const name = propertyKey(option);
        return name !== undefined && name !== "defaultValue" && name !== "__proto__";
      })
    )
      return null;
  }
  if (many) return undefined;
  if (spreadIndex >= 0 && spreadIndex <= 1) return undefined;
  const key = args[1];
  if (!key || isUndefined(key)) return "modelValue";
  return typeof key.value === "string" ? key.value : undefined;
}

function isVueUseModelCallee(
  callee: AnyNode,
  name: "useVModel" | "useVModels",
  hasLocalBinding: (id: AnyNode) => boolean,
): boolean {
  const namespace = callee?.type === "MemberExpression";
  if (namespace && (callee.computed ? callee.property.value : callee.property.name) !== name)
    return false;
  const identifier = namespace ? callee.object : callee;
  if (identifier?.type !== "Identifier") return false;
  if (!hasLocalBinding(identifier)) return !namespace && identifier.name === name;
  const source = namedImportSource(identifier, name, namespace);
  return source === "@vueuse/core" || source === "#imports";
}

function defineModelCall(prop: ModelProp): string {
  const args = [
    ...(prop.name === "modelValue" ? [] : [`'${prop.name}'`]),
    ...(prop.options ? [prop.options] : []),
  ];
  return `defineModel${prop.typeArgument ? `<${prop.typeArgument}>` : ""}(${args.join(", ")})`;
}

function modelProps(
  call: AnyNode,
  types: Map<string, AnyNode[]>,
  text: (node: AnyNode) => string,
  hasLocalBinding: (node: AnyNode) => boolean,
): ModelProp[] {
  return declaredModelProps(call, types, text, hasLocalBinding).filter(
    (prop) => !hasDestructureDefault(call, prop.name),
  );
}

function declaredModelProps(
  call: AnyNode,
  types: Map<string, AnyNode[]>,
  text: (node: AnyNode) => string,
  hasLocalBinding: (node: AnyNode) => boolean,
): ModelProp[] {
  const typeArgument = (call.typeArguments ?? call.typeParameters)?.params?.[0];
  if (typeArgument) return typeModelProps(call, typeArgument, types, text);
  const arg = call.arguments?.[0];
  if (arg?.type === "ArrayExpression")
    return (arg.elements ?? [])
      .filter((element: AnyNode) => typeof element?.value === "string")
      .map((element: AnyNode) => ({ name: element.value, node: element, hasDefault: false }));
  const properties = staticProperties(arg);
  if (!properties) return [];
  const isConstructor = (node: AnyNode) =>
    node?.type === "Identifier" && propConstructors.has(node.name) && !hasLocalBinding(node);
  return properties.flatMap((property): ModelProp[] => {
    const name = propertyKey(property);
    if (!name || property.kind !== "init" || property.method) return [];
    const value = property.value;
    const options = staticProperties(value);
    if (options) {
      if (options.some((option) => ["get", "set"].includes(propertyKey(option)!))) return [];
      return [
        {
          name,
          node: property,
          hasDefault: options.some((option) => propertyKey(option) === "default"),
          options: text(value),
        },
      ];
    }
    if (value?.type === "Literal" && value.value === null)
      return [{ name, node: property, hasDefault: false }];
    if (
      !isConstructor(value) &&
      !(value?.type === "ArrayExpression" && value.elements.every(isConstructor))
    )
      return [];
    return [{ name, node: property, hasDefault: false, options: `{ type: ${text(value)} }` }];
  });
}

function staticProperties(object: AnyNode): AnyNode[] | undefined {
  if (object?.type !== "ObjectExpression") return undefined;
  const properties: AnyNode[] = object.properties ?? [];
  const names = new Set<string>();
  for (const property of properties) {
    const name = propertyKey(property);
    if (name === undefined || names.has(name)) return undefined;
    names.add(name);
  }
  return properties;
}

function hasDestructureDefault(call: AnyNode, name: string): boolean {
  const binding = parentOf(call);
  return (
    binding?.type === "VariableDeclarator" &&
    binding.id?.type === "ObjectPattern" &&
    binding.id.properties.some(
      (property: AnyNode) =>
        property.value?.type === "AssignmentPattern" &&
        (propertyKey(property) === name || property.computed),
    )
  );
}

function typeModelProps(
  call: AnyNode,
  type: AnyNode,
  types: Map<string, AnyNode[]>,
  text: (node: AnyNode) => string,
): ModelProp[] {
  const parent = parentOf(call);
  const hasDefaults =
    parent?.type === "CallExpression" &&
    parent.callee?.name === "withDefaults" &&
    parent.arguments?.[0] === call;
  const defaults = hasDefaults ? staticProperties(parent.arguments?.[1]) : [];
  if (!defaults) return [];
  const defaultProperties = new Map(defaults.map((property) => [propertyKey(property), property]));
  return (typeMembers(type, types, new Set()) ?? []).flatMap((member: AnyNode): ModelProp[] => {
    if (member.type !== "TSPropertySignature") return [];
    const name = propertyKey(member);
    const valueType = member.typeAnnotation?.typeAnnotation;
    if (!name || !valueType) return [];
    const defaultProperty = defaultProperties.get(name);
    if (defaultProperty && (defaultProperty.kind !== "init" || defaultProperty.method)) return [];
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

function emitNames(call: AnyNode, types: Map<string, AnyNode[]>): string[] {
  const typeArgument = (call.typeArguments ?? call.typeParameters)?.params?.[0];
  if (typeArgument) {
    if (typeArgument.type === "TSFunctionType")
      return literalStrings(typeArgument.params?.[0]?.typeAnnotation?.typeAnnotation) ?? [];
    return (typeMembers(typeArgument, types, new Set()) ?? []).flatMap((member: AnyNode) => {
      if (member.type === "TSCallSignatureDeclaration")
        return literalStrings(member.params?.[0]?.typeAnnotation?.typeAnnotation) ?? [];
      const key = propertyKey(member);
      return key ? [key] : [];
    });
  }
  const arg = call.arguments?.[0];
  if (arg?.type === "ArrayExpression")
    return (arg.elements ?? [])
      .map((element: AnyNode) => element?.value)
      .filter((value: unknown): value is string => typeof value === "string");
  return (staticProperties(arg) ?? []).flatMap((property) => {
    const name = propertyKey(property);
    return name && property.value?.type === "Literal" && property.value.value === null
      ? [name]
      : [];
  });
}
