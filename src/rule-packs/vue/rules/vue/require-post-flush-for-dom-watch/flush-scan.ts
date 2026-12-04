import { isFunctionNode, type Node, type NodeOf } from "../../../../../core/ast.js";
import { type Analysis, visitorChildNodes } from "./analysis.js";
import { isDomRead } from "./dom-reads.js";
import { waitsForFlush } from "./flush-waits.js";
import { watchedTemplateRef } from "./watch-sources.js";

/** Whether Vue has flushed DOM updates on each way out of a piece of code, and what it read early. */
type FlushState = {
  /** Every path that reaches the end has flushed. */
  ready: boolean;
  /** It reads the DOM or a v-if template ref before a flush. */
  found: boolean;
  /** Some path reaches the end. */
  continues: boolean;
  breaks: boolean;
  breakReady: boolean;
  abruptReady: boolean;
  loopContinues: boolean;
  continueReady: boolean;
};

function initialState(ready: boolean): FlushState {
  return {
    ready,
    found: false,
    continues: true,
    breaks: false,
    breakReady: true,
    abruptReady: true,
    loopContinues: false,
    continueReady: true,
  };
}

/** Scans `node` in evaluation order, starting with `ready` telling whether a flush happened. */
export function scan(
  analysis: Analysis,
  node: Node | null | undefined,
  ready = false,
  parent?: Node,
): FlushState {
  if (!node || isFunctionNode(node)) return initialState(ready);
  switch (node.type) {
    case "AwaitExpression": {
      const argument = scan(analysis, node.argument, ready, node);
      return { ...argument, ready: argument.ready || waitsForFlush(analysis, node.argument) };
    }
    case "IfStatement":
    case "ConditionalExpression":
      return scanBranches(analysis, node, ready);
    case "LogicalExpression":
      return scanLogical(analysis, node, ready);
    case "ForStatement":
    case "WhileStatement":
      return scanLoop(analysis, node, ready);
    case "DoWhileStatement":
      return scanDoWhile(analysis, node, ready);
    case "SwitchStatement":
      return scanSwitch(analysis, node, ready);
    case "TryStatement":
      return scanTry(analysis, node, ready);
    default:
      return scanOther(analysis, node, ready, parent);
  }
}

/** Scans `nodes` one after another, stopping after one that never completes normally. */
function scanSequence(
  analysis: Analysis,
  nodes: readonly Node[],
  ready: boolean,
  parent: Node,
): FlushState {
  const state = initialState(ready);
  for (const child of nodes) {
    if (!state.continues) break;
    const next = scan(analysis, child, state.ready, parent);
    state.ready = next.ready;
    state.found ||= next.found;
    state.continues = next.continues;
    state.breaks ||= next.breaks;
    state.breakReady &&= next.breakReady;
    state.abruptReady &&= next.abruptReady;
    state.loopContinues ||= next.loopContinues;
    state.continueReady &&= next.continueReady;
  }
  return state;
}

function scanBranches(
  analysis: Analysis,
  node: NodeOf<"IfStatement" | "ConditionalExpression">,
  ready: boolean,
): FlushState {
  const condition = scan(analysis, node.test, ready, node);
  if (node.test.type === "Literal" && typeof node.test.value === "boolean") {
    const branch = scan(
      analysis,
      node.test.value ? node.consequent : node.alternate,
      condition.ready,
      node,
    );
    return { ...branch, found: condition.found || branch.found };
  }
  const consequent = scan(analysis, node.consequent, condition.ready, node);
  const alternate = scan(analysis, node.alternate, condition.ready, node);
  return {
    ready: (!consequent.continues || consequent.ready) && (!alternate.continues || alternate.ready),
    found: condition.found || consequent.found || alternate.found,
    continues: consequent.continues || alternate.continues,
    breaks: consequent.breaks || alternate.breaks,
    breakReady: consequent.breakReady && alternate.breakReady,
    abruptReady: consequent.abruptReady && alternate.abruptReady,
    loopContinues: consequent.loopContinues || alternate.loopContinues,
    continueReady: consequent.continueReady && alternate.continueReady,
  };
}

function scanLogical(
  analysis: Analysis,
  node: NodeOf<"LogicalExpression">,
  ready: boolean,
): FlushState {
  const left = scan(analysis, node.left, ready, node);
  if (node.left.type === "Literal") {
    const value = node.left.value;
    const entersRight =
      node.operator === "&&" ? Boolean(value) : node.operator === "||" ? !value : value == null;
    if (!entersRight) return left;
    const right = scan(analysis, node.right, left.ready, node);
    return { ...right, found: left.found || right.found };
  }
  const right = scan(analysis, node.right, left.ready, node);
  return { ...left, found: left.found || right.found };
}

function scanLoop(
  analysis: Analysis,
  node: NodeOf<"ForStatement" | "WhileStatement">,
  ready: boolean,
): FlushState {
  const initializer = scan(analysis, node.type === "ForStatement" ? node.init : null, ready, node);
  const condition = scan(analysis, node.test, initializer.ready, node);
  const body = scan(analysis, node.body, condition.ready, node);
  const update = body.continues
    ? scan(analysis, node.type === "ForStatement" ? node.update : null, body.ready, node)
    : body;
  return {
    ready: condition.ready,
    found: initializer.found || condition.found || body.found || update.found,
    continues: true,
    breaks: false,
    breakReady: true,
    abruptReady: body.abruptReady && condition.abruptReady && update.abruptReady,
    loopContinues: false,
    continueReady: true,
  };
}

function scanDoWhile(
  analysis: Analysis,
  node: NodeOf<"DoWhileStatement">,
  ready: boolean,
): FlushState {
  const body = scan(analysis, node.body, ready, node);
  const reachesCondition = body.continues || body.loopContinues;
  const condition = reachesCondition
    ? scan(analysis, node.test, (!body.continues || body.ready) && body.continueReady, node)
    : body;
  return {
    ready: (!reachesCondition || condition.ready) && body.breakReady,
    found: body.found || condition.found,
    continues: reachesCondition || body.breaks,
    breaks: false,
    breakReady: true,
    abruptReady: body.abruptReady && condition.abruptReady,
    loopContinues: false,
    continueReady: true,
  };
}

/** Follows every fall-through path, from each case to the next `break` or the end. */
function scanSwitch(
  analysis: Analysis,
  node: NodeOf<"SwitchStatement">,
  ready: boolean,
): FlushState {
  const discriminant = scan(analysis, node.discriminant, ready, node);
  const result = { ...discriminant, ready: true, continues: false };
  const { cases } = node;
  for (let start = 0; start < cases.length; start++) {
    let pathReady = discriminant.ready;
    for (let index = start; index < cases.length; index++) {
      const branch = cases[index];
      const test = scan(analysis, branch.test, discriminant.ready, branch);
      const path = scanSequence(analysis, branch.consequent, pathReady, branch);
      result.found ||= test.found || path.found;
      result.abruptReady &&= path.abruptReady;
      result.loopContinues ||= path.loopContinues;
      result.continueReady &&= path.continueReady;
      if (path.breaks) {
        result.continues = true;
        result.ready &&= path.breakReady;
      }
      if (!path.continues) break;
      pathReady = path.ready;
      if (index === cases.length - 1) {
        result.continues = true;
        result.ready &&= pathReady;
      }
    }
  }
  if (!cases.some((branch) => !branch.test)) {
    result.continues = true;
    result.ready &&= discriminant.ready;
  }
  return result;
}

function scanTry(analysis: Analysis, node: NodeOf<"TryStatement">, ready: boolean): FlushState {
  const block = scan(analysis, node.block, ready, node);
  const handler = node.handler ? scan(analysis, node.handler, ready, node) : block;
  const normalReady = (!block.continues || block.ready) && (!handler.continues || handler.ready);
  const finalizer = scan(
    analysis,
    node.finalizer,
    normalReady &&
      block.abruptReady &&
      handler.abruptReady &&
      block.breakReady &&
      handler.breakReady &&
      block.continueReady &&
      handler.continueReady,
    node,
  );
  const normalFinalizer = scan(analysis, node.finalizer, normalReady, node);
  return {
    ready: normalFinalizer.ready,
    found: block.found || handler.found || finalizer.found,
    continues: finalizer.continues && (block.continues || handler.continues),
    breaks: finalizer.breaks || (finalizer.continues && (block.breaks || handler.breaks)),
    breakReady:
      finalizer.breakReady &&
      scan(analysis, node.finalizer, block.breakReady && handler.breakReady, node).ready,
    abruptReady:
      finalizer.abruptReady &&
      scan(analysis, node.finalizer, block.abruptReady && handler.abruptReady, node).ready,
    loopContinues:
      finalizer.loopContinues ||
      (finalizer.continues && (block.loopContinues || handler.loopContinues)),
    continueReady:
      finalizer.continueReady &&
      scan(analysis, node.finalizer, block.continueReady && handler.continueReady, node).ready,
  };
}

/** Any other node: its children in order, then the DOM read or jump it is itself. */
function scanOther(
  analysis: Analysis,
  node: Node,
  ready: boolean,
  parent: Node | undefined,
): FlushState {
  const state = scanSequence(analysis, visitorChildNodes(analysis, node), ready, node);
  if (!state.ready) {
    const templateRef = watchedTemplateRef(analysis, node);
    if (templateRef) analysis.earlyTemplateRef ??= templateRef;
    if (isDomRead(node, parent)) analysis.earlyDomReads.add(node);
    if (templateRef || analysis.earlyDomReads.has(node)) state.found = true;
  } else if (isDomRead(node, parent)) {
    analysis.lateDomReads.add(node);
  }
  switch (node.type) {
    case "BreakStatement":
      state.continues = false;
      state.breaks = true;
      state.breakReady = state.ready;
      break;
    case "ContinueStatement":
      state.continues = false;
      state.loopContinues = true;
      state.continueReady = state.ready;
      break;
    case "ReturnStatement":
    case "ThrowStatement":
      state.continues = false;
      state.abruptReady = state.ready;
      break;
    // For and while loops have their own scan; these may run their body zero times.
    case "ForOfStatement":
    case "ForInStatement":
      return {
        ...state,
        ready,
        continues: true,
        breaks: false,
        breakReady: true,
        loopContinues: false,
        continueReady: true,
      };
  }
  return state;
}
