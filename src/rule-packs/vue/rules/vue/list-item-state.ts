import type { AnyNode } from "../../../../core/rule-authoring.js";
import type {
  Confidence,
  DiagnosticEvidence,
  RuleContext,
  SfcHandle,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../core/index.js";
import {
  findTemplateDirective,
  templateExpressionReferences,
  walkTemplate,
  TemplateNodeType,
} from "../../../../core/rule-authoring.js";
import {
  componentState,
  isStatefulControl,
  nameSuggestsState,
  resolveComponentFile,
} from "./component-state.js";
import { isNuxtI18nImport } from "./i18n-imports.js";
import { patternNames } from "../../../../core/ast.js";
import {
  indexedScript,
  memberName,
  propertyName,
  vueApiCall,
  type IndexedScript,
} from "./vue-api.js";

const KEY_FIELDS = ["id", "uuid", "key"];
const DYNAMIC_COMPONENT_TAGS = new Set(["component", "Component"]);
const TRANSITION_GROUP_TAGS = new Set(["TransitionGroup", "transition-group"]);
const STATELESS_COMPONENTS = new Set(["RouterLink", "router-link", "NuxtLink", "nuxt-link"]);
const TS_VALUE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);
const COMPUTED = new Set(["computed"]);

type StatefulReason = "component" | "model" | "control" | "transition";

/** Why a `v-for` item holds state that Vue moves only when the item is keyed by identity. */
export interface Stateful {
  reason: StatefulReason;
  tag: string;
  /** What Doctor read about the state, for components. */
  evidence?: string;
  /** Lower than the Rule's own confidence when Doctor could not read what the component keeps. */
  confidence?: Confidence;
  /** The component source Doctor read the evidence from. */
  source?: string;
}

/** The `confidence` and `evidence` report options a Stateful classification carries. */
export function statefulReportOptions(stateful: Stateful): {
  confidence?: Confidence;
  evidence?: DiagnosticEvidence[];
} {
  return {
    ...(stateful.confidence ? { confidence: stateful.confidence } : {}),
    ...(stateful.source
      ? {
          evidence: [
            {
              kind: "facts" as const,
              file: stateful.source,
              summary: stateful.evidence!,
            },
          ],
        }
      : {}),
  };
}

/** Whether a `v-for` element holds state of its own, or, for `<template v-for>`, through a child. */
export function statefulReason(
  ctx: RuleContext,
  element: TemplateElementNode,
  parent: TemplateParentNode | undefined,
  itemAlias: string | null,
  indexAlias: string,
  hasCharacterSlots: boolean,
): Stateful | null {
  if (parent?.type === TemplateNodeType.ELEMENT && TRANSITION_GROUP_TAGS.has(parent.tag))
    return { reason: "transition", tag: element.tag };
  const stateOf = (node: TemplateElementNode) => {
    const state = ownStatefulReason(ctx, node);
    return state?.reason === "control" &&
      hasCharacterSlots &&
      (node === element || !findTemplateDirective(node, "for")) &&
      isPositionalInput(ctx, node, itemAlias, indexAlias)
      ? null
      : state;
  };
  if (element.tagType === 3) {
    for (const child of element.children) {
      if (child.type !== TemplateNodeType.ELEMENT) continue;
      const stateful = stateOf(child);
      if (stateful) return stateful;
    }
    return null;
  }
  return stateOf(element);
}

function isPositionalInput(
  ctx: RuleContext,
  node: TemplateElementNode,
  itemAlias: string | null,
  indexAlias: string,
): boolean {
  if (
    node.tag !== "input" ||
    !itemAlias ||
    findTemplateDirective(node, "bind", "value")?.exp?.content.trim() !== itemAlias
  )
    return false;
  // The ID, ref registration and input handler all use the slot as the control's identity.
  return [
    findTemplateDirective(node, "bind", "id"),
    findTemplateDirective(node, "bind", "ref"),
    findTemplateDirective(node, "on", "input"),
  ].every((directive) => {
    if (!directive?.exp) return false;
    const expression = ctx.helpers.parseTemplateExpression(directive.exp);
    return (
      !!expression &&
      templateExpressionReferences(expression).some(({ id }) => id.name === indexAlias)
    );
  });
}

export function ownStatefulReason(
  ctx: RuleContext,
  element: TemplateElementNode,
  inspectSlots = true,
): Stateful | null {
  const tag = element.tag;
  if (findTemplateDirective(element, "model")) return { reason: "model", tag };
  if (element.tagType === 0) return isStatefulControl(element) ? { reason: "control", tag } : null;
  if (element.tagType !== 1 || STATELESS_COMPONENTS.has(tag) || DYNAMIC_COMPONENT_TAGS.has(tag))
    return null;
  const file = resolveComponentFile(ctx, ctx.file.sfc?.getScriptAst("merged"), ctx.file.path, tag);
  if (!file) {
    if (!nameSuggestsState(tag)) return null;
    return {
      reason: "component",
      tag,
      confidence: "heuristic-low",
      evidence: `Doctor could not read <${tag}>'s source, so this rests on its name, which says it holds input or open state`,
    };
  }
  const state = componentState(ctx, file);
  let slotState: Stateful | null = null;
  if (inspectSlots) {
    // The walker already visits all descendants; each callback only classifies its own element.
    walkTemplate(element, (node) => {
      if (slotState || node === element || node.type !== TemplateNodeType.ELEMENT) return;
      slotState = ownStatefulReason(ctx, node, false);
    });
  }
  if (slotState) return slotState;
  if (state.kind === "stateless") return null;
  const name = file.split("/").pop()!;
  const evidence =
    state.kind === "stateful"
      ? `${name} keeps local state in ${state.evidence}`
      : `Doctor could not confirm that ${name} keeps local state: ${state.evidence}`;
  return {
    reason: "component",
    tag,
    ...(state.kind === "unknown" ? { confidence: "heuristic-low" as const } : {}),
    evidence,
    source: file,
  };
}

/** `item.id` when the item shows a unique field in the template, its literal or its type. */
export function stableKeyExpression(
  ctx: RuleContext,
  vFor: TemplateDirectiveNode,
  element: TemplateElementNode,
): string | undefined {
  const value = vFor.forParseResult!.value;
  const alias = aliasIdentifier(value);
  // Destructuring and literal template text do not establish a key property.
  if (!alias) return undefined;
  const reads = new Set<string>();
  walkTemplate(element, (node) => {
    const value =
      node.type === TemplateNodeType.DIRECTIVE
        ? node.exp
        : node.type === TemplateNodeType.INTERPOLATION
          ? node.content
          : undefined;
    if (!value || value.isStatic) return;
    const expression = ctx.helpers.parseTemplateExpression(value);
    if (!expression) return;
    const visit = (part: AnyNode) => {
      if (!part || typeof part !== "object") return;
      if (
        part.type === "MemberExpression" &&
        !part.computed &&
        part.object?.type === "Identifier" &&
        part.object.name === alias
      )
        reads.add(part.property?.name);
      for (const [key, value] of Object.entries(part)) {
        if (key === "parent" || key.startsWith("_")) continue;
        for (const child of Array.isArray(value) ? value : [value])
          if (child && typeof child === "object") visit(child);
      }
    };
    visit(expression);
  });
  const read = KEY_FIELDS.find((field) => reads.has(field));
  if (read) return `${alias}.${read}`;
  const fields = itemFields(
    ctx.file.sfc?.getScriptAst("merged"),
    vFor.forParseResult!.source.content,
  );
  const field = KEY_FIELDS.find((name) => fields.has(name));
  return field ? `${alias}.${field}` : undefined;
}

export function verifiedKeyExpression(
  ctx: RuleContext,
  vFor: TemplateDirectiveNode,
  source: AnyNode,
): string | undefined {
  const alias = aliasIdentifier(vFor.forParseResult!.value);
  if (!alias) return undefined;
  const sfc = ctx.file.sfc;
  const fields =
    source?.type === "ArrayExpression"
      ? distinctLiteralKeys(source)
      : sfc?.blockHashes.scriptSetup
        ? itemFields(sfc.getScriptAst("merged"), vFor.forParseResult!.source.content, true, sfc)
        : undefined;
  const field = KEY_FIELDS.find((name) => fields?.has(name));
  return field ? `${alias}.${field}` : undefined;
}

function distinctLiteralKeys(array: AnyNode): Set<string> {
  if (!array.elements.length) return new Set();
  return new Set(
    KEY_FIELDS.filter((field) => {
      const values = new Set<string | number>();
      return array.elements.every((item: AnyNode) => {
        const object = unwrapTs(item);
        if (
          object?.type !== "ObjectExpression" ||
          object.properties.some(
            (prop: AnyNode) => prop.type !== "Property" || prop.computed || prop.kind !== "init",
          )
        )
          return false;
        const property = object.properties.findLast(
          (prop: AnyNode) => (prop.key.name ?? prop.key.value) === field,
        );
        const literal = unwrapTs(property?.value);
        const value = literal?.value;
        if (
          literal?.type !== "Literal" ||
          (typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value))) ||
          values.has(value)
        )
          return false;
        values.add(value);
        return true;
      });
    }),
  );
}

function setupStatements(body: AnyNode[], sfc: SfcHandle | undefined): AnyNode[] {
  if (!sfc?.blockHashes.script) return body;
  const setupStart = sfc.blockOffsetToFileOffset("scriptSetup", 0);
  const scriptStart = sfc.blockOffsetToFileOffset("script", 0);
  return body.filter(
    (statement) =>
      statement.start >= setupStart && (setupStart > scriptStart || statement.start < scriptStart),
  );
}

/** Fields the items of a `v-for` source have, read from its script literal or declared type. */
function itemFields(
  program: AnyNode,
  source: string,
  verify = false,
  sfc?: SfcHandle,
): Set<string> {
  const fields = new Set<string>();
  const match = /^(?:(props|\$props)\.)?([A-Za-z_$][\w$]*)$/.exec(source.trim());
  if (!program || !match) return fields;
  const [, viaProps, name] = match;
  const body = setupStatements(program.body ?? [], sfc);
  const types = new Map<string, AnyNode>();
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      declaration?.id?.name &&
      (!sfc || !types.has(declaration.id.name)) &&
      (declaration.type === "TSInterfaceDeclaration" ||
        declaration.type === "TSTypeAliasDeclaration")
    )
      types.set(declaration.id.name, declaration);
  }
  const membersOf = (type: AnyNode, seen = new Set<AnyNode>()): AnyNode[] => {
    if (!type || seen.has(type)) return [];
    seen.add(type);
    if (type.type === "TSTypeLiteral") return type.members ?? [];
    if (type.type === "TSInterfaceDeclaration") return type.body?.body ?? [];
    if (type.type === "TSTypeAliasDeclaration") return membersOf(type.typeAnnotation, seen);
    if (type.type === "TSTypeReference") return membersOf(types.get(type.typeName?.name), seen);
    if (type.type === "TSIntersectionType")
      return (type.types ?? []).flatMap((part: AnyNode) => membersOf(part, seen));
    return [];
  };
  const elementType = (type: AnyNode): AnyNode => {
    if (type?.type === "TSArrayType") return type.elementType;
    const generic = typeArguments(type)?.[0];
    if (
      type?.type === "TSTypeReference" &&
      ["Array", "ReadonlyArray"].includes(type.typeName?.name)
    )
      return generic;
    if (type?.type === "TSTypeOperator") return elementType(type.typeAnnotation);
    return undefined;
  };
  const addMembers = (type: AnyNode) => {
    for (const member of membersOf(type)) {
      const key = member.key?.name ?? member.key?.value;
      if (
        typeof key === "string" &&
        (!verify ||
          (member.type === "TSPropertySignature" &&
            !member.optional &&
            !member.computed &&
            ["TSStringKeyword", "TSNumberKeyword", "TSSymbolKeyword"].includes(
              member.typeAnnotation?.typeAnnotation?.type,
            )))
      )
        fields.add(key);
    }
  };
  const addLiteral = (array: AnyNode) => {
    const objects = (array?.elements ?? []).filter(
      (item: AnyNode) => item?.type === "ObjectExpression",
    );
    if (!objects.length || objects.length !== array.elements.length) return;
    const [first, ...rest] = objects.map(
      (object: AnyNode) =>
        new Set<string>(
          (object.properties ?? []).map(
            (property: AnyNode) => property.key?.name ?? property.key?.value,
          ),
        ),
    );
    for (const key of first) if (rest.every((keys: Set<string>) => keys.has(key))) fields.add(key);
  };
  const inspect = (node: AnyNode) => {
    if (node.type === "VariableDeclarator" && !viaProps && node.id?.name === name) {
      let init = unwrapTs(node.init);
      if (init?.type === "CallExpression") {
        const argument = unwrapTs(init.arguments?.[0]);
        if (
          verify &&
          (argument?.type !== "ArrayExpression" ||
            !["ref", "shallowRef", "reactive", "shallowReactive"].includes(init.callee?.name))
        )
          return;
        addMembers(elementType(typeArguments(init)?.[0]));
        init = argument;
      }
      if (init?.type === "ArrayExpression") {
        if (!verify) addLiteral(init);
        else if (init.elements.length) {
          fields.clear();
          for (const field of distinctLiteralKeys(init)) fields.add(field);
        } else addMembers(elementType(node.id.typeAnnotation?.typeAnnotation));
      }
    }
    if (!verify && node.type === "CallExpression" && node.callee?.name === "defineProps") {
      for (const member of membersOf(typeArguments(node)?.[0])) {
        if ((member.key?.name ?? member.key?.value) === name)
          addMembers(elementType(member.typeAnnotation?.typeAnnotation));
      }
    }
  };
  if (!verify) {
    walk(program, inspect);
    return fields;
  }

  let props: AnyNode;
  const addProp = (expression: AnyNode, prop: string, fallback?: AnyNode) => {
    const member = membersOf(typeArguments(definePropsCall(expression))?.[0]).find(
      (entry) => !entry.computed && (entry.key?.name ?? entry.key?.value) === prop,
    );
    addMembers(elementType(member?.typeAnnotation?.typeAnnotation));
    if (fallback) restrictToDefault(fallback);
    if (expression.callee?.name === "withDefaults") {
      const defaults = unwrapTs(expression.arguments?.[1]);
      if (
        defaults?.type !== "ObjectExpression" ||
        defaults.properties.some((entry: AnyNode) => entry.type !== "Property" || entry.computed)
      ) {
        fields.clear();
        return;
      }
      const property = defaults.properties.findLast(
        (entry: AnyNode) => (entry.key.name ?? entry.key.value) === prop,
      );
      if (property) restrictToDefault(property.value);
    }
  };
  const restrictToDefault = (expression: AnyNode) => {
    let value = unwrapTs(expression);
    if (value?.type === "ArrowFunctionExpression") value = unwrapTs(value.body);
    if (value?.type === "ArrayExpression" && value.elements.length === 0) return;
    const valid = value?.type === "ArrayExpression" ? distinctLiteralKeys(value) : undefined;
    for (const field of fields) if (!valid?.has(field)) fields.delete(field);
  };
  const localName = viaProps ?? name;
  for (const statement of body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "ImportDeclaration" && declaration.importKind !== "type") {
      if (declaration.specifiers.some((entry: AnyNode) => entry.local.name === localName))
        return fields;
    }
    if (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") {
      if (declaration.id?.name === localName) return fields;
    }
    if (declaration?.type === "ExpressionStatement" && definePropsCall(declaration.expression))
      props = declaration.expression;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const binding of declaration.declarations) {
      const call = definePropsCall(binding.init);
      if (call) props = binding.init;
      if (!patternNames(binding.id).includes(localName)) continue;
      if (viaProps) {
        if (binding.id.name === localName && call) addProp(binding.init, name);
      } else if (call && binding.id.type === "ObjectPattern") {
        const property = binding.id.properties.find((entry: AnyNode) => {
          if (entry.type !== "Property" || entry.computed) return false;
          const value = entry.value.type === "AssignmentPattern" ? entry.value.left : entry.value;
          return value.type === "Identifier" && value.name === localName;
        });
        if (property)
          addProp(
            binding.init,
            property.key.name ?? property.key.value,
            property.value.type === "AssignmentPattern" ? property.value.right : undefined,
          );
      } else inspect(binding);
      return fields;
    }
  }
  if ((!viaProps || viaProps === "$props") && props) addProp(props, name);
  return fields;
}

function definePropsCall(node: AnyNode): AnyNode {
  if (node?.type !== "CallExpression") return undefined;
  const call = node.callee?.name === "withDefaults" ? node.arguments?.[0] : node;
  return call?.type === "CallExpression" && call.callee?.name === "defineProps" ? call : undefined;
}

function typeArguments(node: AnyNode): AnyNode[] | undefined {
  return (node?.typeArguments ?? node?.typeParameters)?.params;
}

function unwrapTs(node: AnyNode): AnyNode {
  while (node && TS_VALUE_WRAPPERS.has(node.type)) node = node.expression;
  return node;
}

function walk(node: AnyNode, visit: (node: AnyNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node.type !== "string") return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key.startsWith("_")) continue;
    if (value && typeof value === "object") walk(value, visit);
  }
}

export function aliasIdentifier(alias: TemplateDirectiveNode["exp"]): string | null {
  const content = alias?.content.trim();
  return content && isIdentifierName(content) ? content : null;
}

export function listSourceChecks(ctx: RuleContext) {
  let bindings: ReturnType<typeof collectPositionalBindings> | undefined;
  const getBindings = () => (bindings ??= collectPositionalBindings(ctx));
  return {
    isUnchanging(source: string, fromScript: boolean): boolean {
      return (
        /^\d+$/.test(source) ||
        /^(['"`]).*\1$/s.test(source) ||
        source.startsWith("[") ||
        (fromScript && isIdentifierName(source) && getBindings().arrays.has(source))
      );
    },
    hasCharacterSlots(source: string): boolean {
      return isIdentifierName(source) && getBindings().characterSlots.has(source);
    },
  };
}

function isIdentifierName(source: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(source);
}

function collectPositionalBindings(ctx: RuleContext) {
  const arrays = new Set<string>();
  const characterSlots = new Set<string>();
  const script = indexedScript(ctx);
  if (!script) return { arrays, characterSlots };
  for (const statement of script.ast.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (declarator.id?.type !== "Identifier") continue;
      const init = unwrapTs(declarator.init);
      if (init?.type === "ArrayExpression") {
        arrays.add(declarator.id.name);
      } else if (init?.type === "CallExpression" && vueApiCall(script, init.callee, COMPUTED)) {
        const value = returnedExpression(init.arguments[0], 0);
        if (
          value?.type === "ArrayExpression" &&
          value.elements.every((item: AnyNode) => isFixedEntry(ctx, script, item))
        )
          arrays.add(declarator.id.name);
        else if (isCharacterSlots(script, value)) characterSlots.add(declarator.id.name);
      }
    }
  }
  return { arrays, characterSlots };
}

function returnedExpression(fn: AnyNode, arity: number): AnyNode {
  fn = unwrapTs(fn);
  if (
    (fn?.type !== "ArrowFunctionExpression" && fn?.type !== "FunctionExpression") ||
    fn.async ||
    fn.generator ||
    fn.params.length !== arity
  )
    return undefined;
  const body = fn.body;
  if (body.type !== "BlockStatement") return unwrapTs(body);
  const [statement] = body.body;
  return body.body.length === 1 && statement?.type === "ReturnStatement"
    ? unwrapTs(statement.argument)
    : undefined;
}

function isStringLiteral(node: AnyNode): boolean {
  return node?.type === "Literal" && typeof node.value === "string";
}

function isFixedEntry(ctx: RuleContext, script: IndexedScript, node: AnyNode): boolean {
  node = unwrapTs(node);
  if (node?.type === "Literal") return true;
  if (node?.type === "ObjectExpression") {
    return node.properties.every(
      (prop: AnyNode) =>
        prop.type === "Property" &&
        prop.kind === "init" &&
        !prop.computed &&
        isFixedEntry(ctx, script, prop.value),
    );
  }
  if (
    node?.type !== "CallExpression" ||
    node.callee.type !== "Identifier" ||
    node.arguments.length !== 1 ||
    !isStringLiteral(node.arguments[0])
  )
    return false;
  const translation = constDeclarator(script, node.callee);
  const composer = unwrapTs(translation?.init);
  if (
    translation?.id.type !== "ObjectPattern" ||
    composer?.type !== "CallExpression" ||
    composer.callee.type !== "Identifier"
  )
    return false;
  const factory = script.references.get(composer.callee)?.resolved;
  const isUseI18n = factory
    ? factory.defs.some(({ type, node, parent }) => {
        if (type !== "ImportBinding") return false;
        const imported = propertyName((node as AnyNode).imported);
        const source = (parent as AnyNode)?.source?.value;
        if (source === "vue-i18n") return imported === "useI18n";
        return source === "#imports" && !!imported && isNuxtI18nImport(ctx.project.nuxt, imported);
      })
    : composer.callee.name === "useI18n";
  return (
    isUseI18n &&
    translation.id.properties.some(
      (prop: AnyNode) =>
        prop.type === "Property" &&
        !prop.computed &&
        prop.key.name === "t" &&
        prop.value.type === "Identifier" &&
        prop.value.name === node.callee.name,
    )
  );
}

function constDeclarator(script: IndexedScript, identifier: AnyNode): AnyNode {
  const [definition] = script.references.get(identifier)?.resolved?.defs ?? [];
  return definition?.type === "Variable" && (definition.parent as AnyNode)?.kind === "const"
    ? definition.node
    : undefined;
}

function methodCall(node: AnyNode, name: string, arity: number): boolean {
  return (
    node?.type === "CallExpression" &&
    memberName(node.callee) === name &&
    node.arguments.length === arity
  );
}

function isCharacterSlots(script: IndexedScript, value: AnyNode): boolean {
  if (methodCall(value, "map", 1)) {
    if (!isCharacterNormalization(value.arguments[0])) return false;
    value = unwrapTs(value.callee.object);
  }
  if (
    value?.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    !value.arguments.length
  ) {
    const helper = constDeclarator(script, value.callee);
    value = helper?.id.type === "Identifier" ? returnedExpression(helper.init, 0) : undefined;
  }
  if (
    !methodCall(value, "split", 1) ||
    !isStringLiteral(value.arguments[0]) ||
    value.arguments[0].value !== ""
  )
    return false;
  const slice = unwrapTs(value.callee.object);
  if (
    !methodCall(slice, "slice", 2) ||
    slice.arguments[0]?.type !== "Literal" ||
    slice.arguments[0].value !== 0
  )
    return false;
  const pad = unwrapTs(slice.callee.object);
  return (
    methodCall(pad, "padEnd", 2) &&
    isStringLiteral(pad.arguments[1]) &&
    pad.arguments[1].value.length === 1 &&
    sameSlotCount(script, pad.arguments[0], slice.arguments[1])
  );
}

function sameSlotCount(script: IndexedScript, left: AnyNode, right: AnyNode): boolean {
  if (left.type === "Literal" && right.type === "Literal") {
    return Number.isInteger(left.value) && left.value >= 0 && left.value === right.value;
  }
  if (memberName(left) === "value" && memberName(right) === "value") {
    left = left.object;
    right = right.object;
  }
  if (left.type !== "Identifier" || right.type !== "Identifier") return false;
  const binding = script.references.get(left)?.resolved;
  return !!binding && binding === script.references.get(right)?.resolved;
}

function isCharacterNormalization(fn: AnyNode): boolean {
  const value = returnedExpression(fn, 1);
  const char = unwrapTs(fn)?.params?.[0];
  if (char?.type !== "Identifier") return false;
  const isChar = (node: AnyNode) => node?.type === "Identifier" && node.name === char.name;
  if (isChar(value)) return true;
  if (value?.type !== "ConditionalExpression") return false;
  const { test, consequent, alternate } = value;
  return (
    test.type === "BinaryExpression" &&
    (test.operator === "===" || test.operator === "!==") &&
    ((isChar(test.left) && isStringLiteral(test.right)) ||
      (isChar(test.right) && isStringLiteral(test.left))) &&
    ((isChar(consequent) && isStringLiteral(alternate)) ||
      (isChar(alternate) && isStringLiteral(consequent)))
  );
}
