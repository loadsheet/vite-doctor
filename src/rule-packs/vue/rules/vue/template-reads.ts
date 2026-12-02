import type {
  RuleContext,
  ScriptAstNode,
  TemplateExpressionNode,
  TemplateRootNode,
} from "../../../../core/index.js";
import { perFile } from "../../../../core/internal/script-scope.js";
import {
  parseTemplateExpression,
  parseTemplateHandler,
} from "../../../../core/internal/template.js";
import {
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
  walkTemplate,
} from "../../../../core/rule-authoring.js";
import type { AnyNode } from "./shared.js";
import { memberName, unwrapTs } from "./vue-api.js";

export type PropertyPath = ReadonlyArray<string | undefined>;

export interface TemplateWrite {
  path: PropertyPath;
  operation?: AnyNode;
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
    for (const { id, mode: access } of templateExpressionReferences(ast)) {
      if (locals.has(id.name)) continue;
      let events = useEvents.get(id.name);
      if (!events) useEvents.set(id.name, (events = new Set()));
      events.add(
        event !== undefined && (id === eventExpression || isDirectHandlerCall(id, eventBody))
          ? event
          : undefined,
      );
      if (access !== "w") (mode === "handler" ? handlerReads : reads).add(id.name);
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

type TemplateExpressionMode = "render" | "handler" | "model";
type TemplateExpressionVisitor = (
  ast: ScriptAstNode,
  locals: ReadonlySet<string>,
  mode: TemplateExpressionMode,
  event?: string,
  statementBody?: ScriptAstNode,
) => void;

export function visitTemplateExpressions(ctx: RuleContext, visit: TemplateExpressionVisitor) {
  walkTemplateExpressions(ctx.file.templateAst, visit, (expression) =>
    ctx.helpers.parseTemplateExpression(expression),
  );
}

function walkTemplateExpressions(
  root: TemplateRootNode | null | undefined,
  visit: TemplateExpressionVisitor,
  parseExpression = parseTemplateExpression,
) {
  if (!root) return;
  const empty = new Set<string>();
  const scopes = new WeakMap<
    object,
    { outer: Set<string>; loop: Set<string>; body: Set<string> }
  >();
  function collect(
    expression: TemplateExpressionNode | undefined,
    locals: Set<string>,
    mode: TemplateExpressionMode = "render",
    event?: string,
  ) {
    if (!expression) return;
    const handler = mode === "handler" ? parseTemplateHandler(expression) : undefined;
    const ast = mode === "handler" ? handler?.ast : parseExpression(expression);
    if (ast) visit(ast, locals, mode, event, handler?.statementBody);
  }
  walkTemplate(root, (node, parent) => {
    const scope = parent && scopes.get(parent);
    const inherited = scope?.body ?? empty;
    if (node.type === TemplateNodeType.ELEMENT) {
      let loop = inherited;
      let slotBindings: string[] = [];
      for (const prop of node.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
        if (prop.name === "for") loop = new Set([...loop, ...templateDirectiveBindings(prop)]);
        if (prop.name === "slot") slotBindings = templateDirectiveBindings(prop);
      }
      const body = slotBindings.length ? new Set([...loop, ...slotBindings]) : loop;
      scopes.set(node, { outer: inherited, loop, body });
    }
    if (node.type === TemplateNodeType.INTERPOLATION) collect(node.content, inherited);
    if (node.type !== TemplateNodeType.DIRECTIVE) return;
    const outer = scope?.outer ?? empty;
    const loop = scope?.loop ?? empty;
    if (node.arg && !node.arg.isStatic) collect(node.arg, loop);
    if (node.name === "for") collect(node.forParseResult?.source, outer);
    else if (node.name === "if" || node.name === "else-if") collect(node.exp, outer);
    else if (node.name === "on")
      collect(node.exp, loop, "handler", node.arg?.isStatic ? node.arg.content : undefined);
    else if (node.name === "model") collect(node.exp, loop, "model");
    else if (node.name !== "slot") collect(node.exp, loop);
  });
}

function isDirectHandlerCall(id: AnyNode, body: AnyNode): boolean {
  let call = id.__doctorParent;
  while (call && unwrapTs(call) === id) call = call.__doctorParent;
  if (call?.type !== "CallExpression" || unwrapTs(call.callee) !== id) return false;
  for (let node = call; node; node = node.__doctorParent) {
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

function templateWrite(id: AnyNode, model: AnyNode): TemplateWrite | undefined {
  const path: (string | undefined)[] = [];
  let node = id;
  for (let parent = node.__doctorParent; parent; parent = node.__doctorParent) {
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

function isPatternWrite(node: AnyNode): boolean {
  let inPattern = false;
  for (let parent = node.__doctorParent; parent; parent = node.__doctorParent) {
    if (
      (parent.type === "Property" &&
        parent.value === node &&
        parent.__doctorParent?.type === "ObjectPattern") ||
      parent.type === "ObjectPattern" ||
      (parent.type === "ArrayPattern" && parent.elements.includes(node)) ||
      (parent.type === "AssignmentPattern" && parent.left === node) ||
      (parent.type === "RestElement" && parent.argument === node)
    ) {
      inPattern = true;
      node = parent;
      continue;
    }
    return (
      parent.left === node &&
      ((inPattern && parent.type === "AssignmentExpression") ||
        parent.type === "ForInStatement" ||
        parent.type === "ForOfStatement")
    );
  }
  return false;
}
