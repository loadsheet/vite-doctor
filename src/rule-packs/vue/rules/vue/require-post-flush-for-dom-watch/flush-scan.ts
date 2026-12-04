import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { Analysis } from "./analysis.js";
import { isDomRead } from "./dom-reads.js";
import { waitsForFlush } from "./flush-waits.js";
import { watchedTemplateRef } from "./watch-sources.js";

type FlushState = {
  ready: boolean;
  found: boolean;
  continues: boolean;
  breaks: boolean;
  breakReady: boolean;
  abruptReady: boolean;
  loopContinues: boolean;
  continueReady: boolean;
};

export function scan(
  analysis: Analysis,
  node: AnyNode,
  ready = false,
  parent?: AnyNode,
): FlushState {
  const state = {
    ready,
    found: false,
    continues: true,
    breaks: false,
    breakReady: true,
    abruptReady: true,
    loopContinues: false,
    continueReady: true,
  };
  if (
    !node?.type ||
    ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
  )
    return state;
  if (node.type === "AwaitExpression") {
    const argument = scan(analysis, node.argument, ready, node);
    return { ...argument, ready: argument.ready || waitsForFlush(analysis, node.argument) };
  }
  if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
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
      ready:
        (!consequent.continues || consequent.ready) && (!alternate.continues || alternate.ready),
      found: condition.found || consequent.found || alternate.found,
      continues: consequent.continues || alternate.continues,
      breaks: consequent.breaks || alternate.breaks,
      breakReady: consequent.breakReady && alternate.breakReady,
      abruptReady: consequent.abruptReady && alternate.abruptReady,
      loopContinues: consequent.loopContinues || alternate.loopContinues,
      continueReady: consequent.continueReady && alternate.continueReady,
    };
  }
  if (node.type === "LogicalExpression") {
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
  if (node.type === "ForStatement" || node.type === "WhileStatement") {
    const initializer = scan(analysis, node.init, ready, node);
    const condition = scan(analysis, node.test, initializer.ready, node);
    const body = scan(analysis, node.body, condition.ready, node);
    const update = body.continues ? scan(analysis, node.update, body.ready, node) : body;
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
  if (node.type === "DoWhileStatement") {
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
  if (node.type === "SwitchStatement") {
    const discriminant = scan(analysis, node.discriminant, ready, node);
    const result = { ...discriminant, ready: true, continues: false };
    const cases = node.cases as AnyNode[];
    for (let start = 0; start < cases.length; start++) {
      let pathReady = discriminant.ready;
      for (let index = start; index < cases.length; index++) {
        const branch = cases[index];
        const test = scan(analysis, branch.test, discriminant.ready, branch);
        const path = scan(
          analysis,
          { type: "BlockStatement", body: branch.consequent },
          pathReady,
          branch,
        );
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
  if (node.type === "TryStatement") {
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
  for (const key of analysis.visitorKeys[node.type] ?? []) {
    const children = Array.isArray(node[key]) ? node[key] : [node[key]];
    for (const child of children) {
      if (!state.continues) break;
      const next = scan(analysis, child, state.ready, node);
      state.ready = next.ready;
      state.found ||= next.found;
      state.continues = next.continues;
      state.breaks ||= next.breaks;
      state.breakReady &&= next.breakReady;
      state.abruptReady &&= next.abruptReady;
      state.loopContinues ||= next.loopContinues;
      state.continueReady &&= next.continueReady;
    }
  }
  if (!state.ready) {
    const templateRef = watchedTemplateRef(analysis, node);
    if (templateRef) analysis.earlyTemplateRef ??= templateRef;
    if (isDomRead(node, parent)) analysis.earlyDomReads.add(node);
    if (templateRef || analysis.earlyDomReads.has(node)) state.found = true;
  } else if (isDomRead(node, parent)) {
    analysis.lateDomReads.add(node);
  }
  if (
    ["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"].includes(node.type)
  )
    state.continues = false;
  if (node.type === "BreakStatement") {
    state.breaks = true;
    state.breakReady = state.ready;
  }
  if (node.type === "ContinueStatement") {
    state.loopContinues = true;
    state.continueReady = state.ready;
  }
  if (["ReturnStatement", "ThrowStatement"].includes(node.type)) state.abruptReady = state.ready;
  if (["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement"].includes(node.type))
    return {
      ...state,
      ready,
      continues: true,
      breaks: false,
      breakReady: true,
      loopContinues: false,
      continueReady: true,
    };
  return state;
}
