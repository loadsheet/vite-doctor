import { AnyNode, createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { literalStrings, localTypes, propertyKey, typeMembers } from "./macro-types.js";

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
          props.push(...modelProps(node, types ?? new Map(), text));
        if (ctx.helpers.isCall(node, "defineEmits"))
          for (const event of emitNames(node, types ?? new Map())) emits.add(event);
        const seededProp = vModelDefaultValueProp(node, ctx.helpers.isCall);
        if (seededProp !== null) seeded.add(seededProp);
      },
      "Program:exit"() {
        if (hasDefineModel) return;
        const reported = new Set<string>();
        for (const prop of props) {
          if (!emits.has(`update:${prop.name}`) || reported.has(prop.name)) continue;
          // useVModel's defaultValue can read sibling props; hoisted defineModel() options cannot.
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
  isCall: (node: AnyNode, name: string) => boolean,
): string | undefined | null {
  const many = isCall(node, "useVModels");
  if (!many && !isCall(node, "useVModel")) return null;
  const options = node.arguments?.[many ? 2 : 3];
  if (
    options?.type !== "ObjectExpression" ||
    !(options.properties ?? []).some((option: AnyNode) => propertyKey(option) === "defaultValue")
  )
    return null;
  if (many) return undefined;
  const key = node.arguments?.[1];
  if (!key || (key.type === "Identifier" && key.name === "undefined")) return "modelValue";
  return typeof key.value === "string" ? key.value : undefined;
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
): ModelProp[] {
  const typeArgument = (call.typeArguments ?? call.typeParameters)?.params?.[0];
  if (typeArgument) return typeModelProps(call, typeArgument, types, text);
  const arg = call.arguments?.[0];
  if (arg?.type === "ArrayExpression")
    return (arg.elements ?? [])
      .filter((element: AnyNode) => typeof element?.value === "string")
      .map((element: AnyNode) => ({ name: element.value, node: element, hasDefault: false }));
  if (arg?.type !== "ObjectExpression") return [];
  return (arg.properties ?? []).flatMap((property: AnyNode): ModelProp[] => {
    const name = propertyKey(property);
    if (!name) return [];
    const value = property.value;
    if (value?.type === "ObjectExpression")
      return [
        {
          name,
          node: property,
          hasDefault: (value.properties ?? []).some(
            (option: AnyNode) => propertyKey(option) === "default",
          ),
          options: objectText(text(value)),
        },
      ];
    return [{ name, node: property, hasDefault: false, options: `{ type: ${text(value)} }` }];
  });
}

function typeModelProps(
  call: AnyNode,
  type: AnyNode,
  types: Map<string, AnyNode[]>,
  text: (node: AnyNode) => string,
): ModelProp[] {
  const parent = call.__doctorParent;
  const defaults =
    parent?.type === "CallExpression" &&
    parent.callee?.name === "withDefaults" &&
    parent.arguments?.[0] === call
      ? parent.arguments?.[1]
      : undefined;
  const defaultValues = new Map<string, string>();
  if (defaults?.type === "ObjectExpression")
    for (const property of defaults.properties ?? []) {
      const name = propertyKey(property);
      if (!name || !property.value) continue;
      const value = text(property.value);
      defaultValues.set(name, objectText(property.method ? `function ${value}` : value));
    }
  return (typeMembers(type, types, new Set()) ?? []).flatMap((member: AnyNode): ModelProp[] => {
    if (member.type !== "TSPropertySignature") return [];
    const name = propertyKey(member);
    const valueType = member.typeAnnotation?.typeAnnotation;
    if (!name || !valueType) return [];
    const defaultValue = defaultValues.get(name);
    return [
      {
        name,
        node: member,
        hasDefault: defaultValue !== undefined,
        typeArgument: text(valueType),
        options:
          defaultValue !== undefined
            ? `{ default: ${defaultValue} }`
            : member.optional
              ? undefined
              : "{ required: true }",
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
  if (arg?.type === "ObjectExpression")
    return (arg.properties ?? []).map(propertyKey).filter(Boolean) as string[];
  return [];
}

function objectText(source: string): string {
  return source
    .replace(/\s*\n\s*/g, " ")
    .replace(/,\s*}$/, " }")
    .replace(/^{(?=\S)/, "{ ")
    .replace(/(?<=\S)}$/, " }");
}
