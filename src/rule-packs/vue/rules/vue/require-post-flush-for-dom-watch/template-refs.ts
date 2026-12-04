import type { RuleContext, TemplateParentNode } from "../../../../../core/index.js";
import {
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
} from "../../../../../core/rule-authoring.js";
import { parentOf, type Node } from "../../../../../core/ast.js";
import { pathKey, staticPath } from "./paths.js";

export type ConditionPaths = Map<string, { name: string; parts: string[] }>;

export function templateRefsUnderVIf(ctx: RuleContext): Map<string, ConditionPaths> {
  const refs = new Map<string, ConditionPaths>();
  const root = ctx.file.templateAst;
  if (!root) return refs;
  const visitElements = (
    node: TemplateParentNode,
    conditions: ConditionPaths,
    aliases: Set<string>,
  ) => {
    for (const element of node.children) {
      if (element.type !== TemplateNodeType.ELEMENT) continue;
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
          let member: Node = id;
          for (
            let parent = parentOf(member);
            parent?.type === "MemberExpression" && parent.object === member;
            parent = parentOf(member)
          )
            member = parent;
          const path = staticPath(member);
          if (path) scoped.set(pathKey(id.name, path.parts), { name: id.name, parts: path.parts });
        }
      }
      const ref = ctx.helpers.getStaticVueAttributeValue(element, "ref");
      if (ref && scoped.size > 0) refs.set(ref, new Map([...(refs.get(ref) ?? []), ...scoped]));
      visitElements(element, scoped, local);
    }
  };
  visitElements(root, new Map(), new Set());
  return refs;
}
