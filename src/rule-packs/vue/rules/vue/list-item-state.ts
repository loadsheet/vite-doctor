import type {
  Confidence,
  DiagnosticEvidence,
  RuleContext,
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
import type { Node } from "../../../../core/ast.js";
import {
  componentState,
  isStatefulControl,
  nameSuggestsState,
  resolveComponentFile,
} from "./component-state.js";
import {
  declaredItemFields,
  distinctLiteralKeys,
  KEY_FIELDS,
  verifiedItemFields,
} from "./list-item-state/item-fields.js";
import { isIdentifierName } from "./list-item-state/positional.js";
import { mergedProgram, walkNodes } from "./list-item-state/nodes.js";

const DYNAMIC_COMPONENT_TAGS = new Set(["component", "Component"]);
const TRANSITION_GROUP_TAGS = new Set(["TransitionGroup", "transition-group"]);
const STATELESS_COMPONENTS = new Set(["RouterLink", "router-link", "NuxtLink", "nuxt-link"]);

type StatefulReason = "component" | "model" | "control" | "transition";

/** Why a `v-for` item holds state that Vue moves only when the item is keyed by identity. */
export type Stateful = {
  reason: StatefulReason;
  tag: string;
  /** Lower than the Rule's own confidence when Doctor could not read what the component keeps. */
  confidence?: Confidence;
} & (
  | { evidence?: string; source?: undefined }
  | {
      /** What Doctor read about the state, for components. */
      evidence: string;
      /** The component source Doctor read the evidence from. */
      source: string;
    }
);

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
              summary: stateful.evidence,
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
  const file = resolveComponentFile(ctx, mergedProgram(ctx.file.sfc), ctx.file.path, tag);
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
  const slotStates: Stateful[] = [];
  if (inspectSlots) {
    // The walker already visits all descendants; each callback only classifies its own element.
    walkTemplate(element, (node) => {
      if (slotStates.length || node === element || node.type !== TemplateNodeType.ELEMENT) return;
      const slotState = ownStatefulReason(ctx, node, false);
      if (slotState) slotStates.push(slotState);
    });
  }
  const slotState = slotStates.at(0);
  if (slotState) return slotState;
  if (state.kind === "stateless") return null;
  const name = file.slice(file.lastIndexOf("/") + 1);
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
  const parsed = vFor.forParseResult;
  const alias = parsed && aliasIdentifier(parsed.value);
  // Destructuring and literal template text do not establish a key property.
  if (!parsed || !alias) return undefined;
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
    walkNodes(expression, (part) => {
      if (
        part.type === "MemberExpression" &&
        !part.computed &&
        part.object.type === "Identifier" &&
        part.object.name === alias
      )
        reads.add(part.property.name);
    });
  });
  const read = KEY_FIELDS.find((field) => reads.has(field));
  if (read) return `${alias}.${read}`;
  const fields = declaredItemFields(mergedProgram(ctx.file.sfc), parsed.source.content);
  const field = KEY_FIELDS.find((name) => fields.has(name));
  return field ? `${alias}.${field}` : undefined;
}

export function verifiedKeyExpression(
  ctx: RuleContext,
  vFor: TemplateDirectiveNode,
  source: Node | null,
): string | undefined {
  const parsed = vFor.forParseResult;
  const alias = parsed && aliasIdentifier(parsed.value);
  if (!parsed || !alias) return undefined;
  const sfc = ctx.file.sfc;
  const fields =
    source?.type === "ArrayExpression"
      ? distinctLiteralKeys(source)
      : sfc?.blockHashes.scriptSetup
        ? verifiedItemFields(mergedProgram(sfc), parsed.source.content, sfc)
        : undefined;
  const field = KEY_FIELDS.find((name) => fields?.has(name));
  return field ? `${alias}.${field}` : undefined;
}

export function aliasIdentifier(alias: TemplateDirectiveNode["exp"]): string | null {
  const content = alias?.content.trim();
  return content && isIdentifierName(content) ? content : null;
}
