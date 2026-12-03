import type { RuleContext, TemplateRootNode } from "../../../../core/index.js";
import { perFile } from "../../../../core/internal/script-scope.js";
import {
  type TemplateExpressionVisitor,
  walkTemplateExpressions,
} from "../../../../core/internal/template.js";
import { templateExpressionReferences } from "../../../../core/rule-authoring.js";
import { memberName, unwrapTs } from "./vue-api.js";
import { parentOf, type Node, type NodeOf } from "../../../../core/ast.js";

type TemplateWriteOperation = NodeOf<
  "AssignmentExpression" | "UpdateExpression" | "UnaryExpression"
>;

export type PropertyPath = ReadonlyArray<string | undefined>;

export interface TemplateWrite {
  path: PropertyPath;
  operation?: TemplateWriteOperation;
}

export function matchesPrefix(prefix: PropertyPath, path: PropertyPath): boolean {
  return (
    prefix.length <= path.length &&
    prefix.every(
      (key, index) => key === undefined || path[index] === undefined || key === path[index],
    )
  );
}

interface TemplateNames {
  /** Read while the template renders, outside `v-for` and slot locals. */
  reads: Set<string>;
  handlerReads: Set<string>;
  /** Paths assigned anywhere in the template; an empty path replaces the binding. */
  writes: Map<string, TemplateWrite[]>;
  useEvents: Map<string, Set<string | undefined>>;
}

/**
 * Names the template reads while it renders: interpolations, bindings, and directive values,
 * minus `v-for` and slot locals. Event handlers run outside render, so they are not reads.
 */
export function renderTemplateReads(ctx: RuleContext): Set<string> {
  return templateNames(ctx).reads;
}

export function templateHandlerReads(ctx: RuleContext): Set<string> {
  return templateNames(ctx).handlerReads;
}

/** Names the template assigns, as in `@click="items = []"` or `v-model="items"`. */
export function templateWrites(ctx: RuleContext, name: string): readonly TemplateWrite[] {
  return templateNames(ctx).writes.get(name) ?? [];
}

/** Static events directly handled by the binding, with `undefined` for any other use. */
export function templateBindingUseEvents(
  ctx: RuleContext,
  name: string,
): ReadonlySet<string | undefined> | undefined {
  return templateNames(ctx).useEvents.get(name);
}

function templateNames(ctx: RuleContext): TemplateNames {
  return perFile(ctx, "vue-template-names", () => collectTemplateNames(ctx.file.templateAst));
}

export function collectTemplateNames(root: TemplateRootNode | null | undefined): TemplateNames {
  const reads = new Set<string>();
  const handlerReads = new Set<string>();
  const writes = new Map<string, TemplateWrite[]>();
  const useEvents = new Map<string, Set<string | undefined>>();
  walkTemplateExpressions(root, (ast, locals, mode, event, statementBody) => {
    const eventExpression = mode === "handler" && !statementBody ? unwrapTs(ast) : undefined;
    const eventBody = statementBody ?? eventExpression;
    for (const { id, mode: access, inBindingDefault } of templateExpressionReferences(ast)) {
      if (locals.has(id.name)) continue;
      let events = useEvents.get(id.name);
      if (!events) useEvents.set(id.name, (events = new Set()));
      events.add(
        event !== undefined && (id === eventExpression || isDirectHandlerCall(id, eventBody))
          ? event
          : undefined,
      );
      if (access !== "w" && !(mode === "parameter" && inBindingDefault))
        (mode === "handler" ? handlerReads : reads).add(id.name);
      const write =
        templateWrite(id, mode === "model" ? unwrapTs(ast) : undefined) ??
        (access !== "r" ? { path: [] } : undefined);
      if (!write) continue;
      let bindingWrites = writes.get(id.name);
      if (!bindingWrites) writes.set(id.name, (bindingWrites = []));
      bindingWrites.push(write);
    }
  });
  return { reads, handlerReads, writes, useEvents };
}

export function visitTemplateExpressions(ctx: RuleContext, visit: TemplateExpressionVisitor) {
  walkTemplateExpressions(ctx.file.templateAst, visit, (expression) =>
    ctx.helpers.parseTemplateExpression(expression),
  );
}

function isDirectHandlerCall(id: Node, body: Node | undefined): boolean {
  let call = parentOf(id);
  while (call && unwrapTs(call) === id) call = parentOf(call);
  if (call?.type !== "CallExpression" || unwrapTs(call.callee) !== id) return false;
  for (let node: Node | undefined = call; node; node = parentOf(node)) {
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ClassExpression" ||
      node.type === "ClassDeclaration"
    )
      return false;
    if (node === body) return true;
  }
  return false;
}

function templateWrite(id: Node, model: Node | undefined): TemplateWrite | undefined {
  const path: (string | undefined)[] = [];
  let node = id;
  for (let parent = parentOf(node); parent; parent = parentOf(node)) {
    if (unwrapTs(parent) === node) {
      node = parent;
      continue;
    }
    if (parent.type === "MemberExpression" && parent.object === node) {
      path.push(memberName(parent));
      node = parent;
      continue;
    }
    if (
      (parent.type === "AssignmentExpression" && parent.left === node) ||
      (parent.type === "UpdateExpression" && parent.argument === node) ||
      (parent.type === "UnaryExpression" &&
        parent.operator === "delete" &&
        parent.argument === node)
    )
      return { path, operation: parent };
    break;
  }
  if (unwrapTs(node) === model || isPatternWrite(node)) return { path };
  return undefined;
}

function isPatternWrite(node: Node): boolean {
  let inPattern = false;
  for (let parent = parentOf(node); parent; parent = parentOf(node)) {
    if (
      (parent.type === "Property" &&
        parent.value === node &&
        parentOf(parent)?.type === "ObjectPattern") ||
      parent.type === "ObjectPattern" ||
      (parent.type === "ArrayPattern" && parent.elements.some((element) => element === node)) ||
      (parent.type === "AssignmentPattern" && parent.left === node) ||
      (parent.type === "RestElement" && parent.argument === node)
    ) {
      inPattern = true;
      node = parent;
      continue;
    }
    return (
      ((inPattern && parent.type === "AssignmentExpression") ||
        parent.type === "ForInStatement" ||
        parent.type === "ForOfStatement") &&
      parent.left === node
    );
  }
  return false;
}
