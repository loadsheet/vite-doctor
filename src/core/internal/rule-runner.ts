import type {
  RuleLifecycleHooks,
  RuleVisitor,
  SourceFileHandle,
  TemplateVisitor,
} from "../primitives.js";
import { dispatchTemplate } from "./template.js";
import { getNodeVisitorKeys } from "./visitor-keys.js";
import { isNode, type Node, setParent } from "../ast.js";

type NodeHandler = (node: Node) => void;
type HandlerTable = Map<string, NodeHandler[]>;

const NON_SCRIPT_KEYS = new Set<string>([
  "onWorkspaceStart",
  "onProjectStart",
  "SFC",
  "NuxtManifest",
  "onProjectEnd",
  "onWorkspaceEnd",
  "template",
] satisfies Array<keyof RuleLifecycleHooks | "template">);

/** Whether `key` names a script node visitor such as `CallExpression` or `Program:exit`. */
export function isScriptVisitorKey(key: string): boolean {
  return !NON_SCRIPT_KEYS.has(key);
}

export function runVisitor(visitor: RuleVisitor, file: SourceFileHandle): Promise<void> {
  return runVisitors([visitor], file);
}

export async function runVisitors(
  visitors: readonly RuleVisitor[],
  file: SourceFileHandle,
): Promise<void> {
  if (file.sfc) {
    for (const visitor of visitors) await visitor.SFC?.(file.sfc);
  }
  if (file.scriptAst) {
    const handlers = scriptHandlers(visitors);
    if (handlers) dispatchScript(file.scriptAst, handlers.enter, handlers.exit);
  }
  if (file.templateAst) {
    const templateVisitors: TemplateVisitor[] = [];
    for (const visitor of visitors) if (visitor.template) templateVisitors.push(visitor.template);
    if (templateVisitors.length > 0) dispatchTemplate(file.templateAst, templateVisitors);
  }
}

function scriptHandlers(visitors: readonly RuleVisitor[]) {
  let enter: HandlerTable | undefined;
  let exit: HandlerTable | undefined;
  for (const visitor of visitors) {
    for (const key in visitor) {
      if (!isScriptVisitorKey(key)) continue;
      const handler: unknown = Reflect.get(visitor, key);
      if (typeof handler !== "function") continue;
      const isExit = key.endsWith(":exit");
      const table = isExit ? (exit ??= new Map()) : (enter ??= new Map());
      const type = isExit ? key.slice(0, -5) : key;
      const bound = (node: Node) => handler.call(visitor, node);
      const list = table.get(type);
      if (list) list.push(bound);
      else table.set(type, [bound]);
    }
  }
  return enter || exit ? { enter, exit } : undefined;
}

function dispatchScript(
  root: unknown,
  enter: HandlerTable | undefined,
  exit: HandlerTable | undefined,
) {
  if (!isNode(root)) return;
  // Linking every parent before any visitor runs lets rules walk up from nodes the walk has not
  // reached yet, which they could rely on before only because earlier rules had already walked.
  const nodes: Node[] = [];
  if (!exit) {
    collectScriptNodes(root, undefined, nodes, undefined);
    for (const node of nodes) runHandlers(enter, node);
    return;
  }
  const subtreeEnds: number[] = [];
  collectScriptNodes(root, undefined, nodes, subtreeEnds);
  // Each open entry is a node whose exit handlers wait for the end of its subtree.
  const open: { node: Node; end: number }[] = [];
  nodes.forEach((node, index) => {
    for (let top = open.at(-1); top && top.end <= index; top = open.at(-1)) {
      open.pop();
      runHandlers(exit, top.node);
    }
    runHandlers(enter, node);
    open.push({ node, end: subtreeEnds[index] });
  });
  for (let top = open.pop(); top; top = open.pop()) runHandlers(exit, top.node);
}

function runHandlers(table: HandlerTable | undefined, node: Node) {
  const handlers = table?.get(node.type);
  if (handlers) for (const handler of handlers) handler(node);
}

function collectScriptNodes(
  node: Node,
  parent: Node | undefined,
  nodes: Node[],
  subtreeEnds: number[] | undefined,
) {
  if (parent) setParent(node, parent);
  const index = nodes.push(node) - 1;
  for (const key of getNodeVisitorKeys(node)) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const child of value)
        if (isNode(child)) collectScriptNodes(child, node, nodes, subtreeEnds);
    } else if (isNode(value)) {
      collectScriptNodes(value, node, nodes, subtreeEnds);
    }
  }
  if (subtreeEnds) subtreeEnds[index] = nodes.length;
}
