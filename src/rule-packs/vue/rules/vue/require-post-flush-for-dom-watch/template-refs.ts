import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../../core/index.js";
import {
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
} from "../../../../../core/rule-authoring.js";
import { parentOf } from "../../../../../core/ast.js";
import { pathKey, staticPath } from "./paths.js";

export type ConditionPaths = Map<string, { name: string; parts: string[] }>;

export function templateRefsUnderVIf(ctx: RuleContext): Map<string, ConditionPaths> {
  const refs = new Map<string, ConditionPaths>();
  const root = ctx.file.templateAst;
  if (!root) return refs;
  const walk = (node: TemplateParentNode, conditions: ConditionPaths, aliases: Set<string>) => {
    for (const child of node.children ?? []) {
      if (child.type !== TemplateNodeType.ELEMENT) continue;
      const element = child as TemplateElementNode;
      const local = new Set(aliases);
      for (const prop of element.props) {
        if (prop.type === TemplateNodeType.DIRECTIVE)
          for (const name of templateDirectiveBindings(prop)) local.add(name);
      }
      let scoped = conditions;
      for (const prop of element.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE || !prop.exp) continue;
        if (prop.name !== "if" && prop.name !== "else-if") continue;
        const expression = ctx.helpers.parseTemplateExpression(prop.exp);
        if (!expression) continue;
        scoped = new Map(scoped);
        for (const { id, mode } of templateExpressionReferences(expression)) {
          if (mode === "w" || local.has(id.name)) continue;
          let member: AnyNode = id;
          while (
            parentOf(member)?.type === "MemberExpression" &&
            parentOf(member).object === member
          )
            member = parentOf(member);
          const path = staticPath(member);
          if (path) scoped.set(pathKey(id.name, path.parts), { name: id.name, parts: path.parts });
        }
      }
      const ref = ctx.helpers.getStaticVueAttributeValue(element, "ref");
      if (ref && scoped.size > 0) refs.set(ref, new Map([...(refs.get(ref) ?? []), ...scoped]));
      walk(element, scoped, local);
    }
  };
  walk(root, new Map(), new Set());
  return refs;
}
