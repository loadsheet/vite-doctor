import {
  isFunctionNode,
  isNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { memoizeAnalysis } from "../../../../../core/internal/script-index.js";
import type { Parents } from "./bindings.js";
import { resultCallbackCall } from "./callbacks.js";
import { contributesToReturn } from "./returns.js";

// A result variable: `const result = call()` or `result = call()`.
export type ResultVariable = NodeOf<"VariableDeclarator" | "AssignmentExpression">;

export type RenderFlowSite = {
  node: NodeOf<"CallExpression" | "NewExpression" | "MemberExpression">;
  variable: ResultVariable | null;
  end: number;
};

const renderFlowSiteLists = new WeakMap<object, Map<unknown, unknown>>();

// The result-variable context of each call site does not depend on the function being traced, so
// it is collected once per script in the order the per-function scan used to visit it.
export function renderFlowSites(root: Node, parents: Parents): RenderFlowSite[] {
  return memoizeAnalysis(renderFlowSiteLists, parents, [root], () => {
    const sites: RenderFlowSite[] = [];
    const collect = (
      value: unknown,
      owner: FunctionNode | null,
      variable: ResultVariable | null,
    ): void => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const child of value) collect(child, owner, variable);
        return;
      }
      let site: RenderFlowSite | null = null;
      if (isNode(value)) {
        if (isFunctionNode(value)) {
          const call = resultCallbackCall(value, parents);
          if (!call || (owner && !contributesToReturn(call, owner, parents))) variable = null;
          owner = value;
        }
        if (value.type === "VariableDeclarator") return collect(value.init, owner, value);
        if (value.type === "AssignmentExpression" && value.operator === "=")
          return collect(value.right, owner, value);
        if (
          value.type === "CallExpression" ||
          value.type === "NewExpression" ||
          value.type === "MemberExpression"
        ) {
          site = { node: value, variable, end: 0 };
          sites.push(site);
        }
      }
      for (const [key, child] of Object.entries(value)) {
        if (key === "__doctorParent" || key === "parent") continue;
        if (child && typeof child === "object") collect(child, owner, variable);
      }
      if (site) site.end = sites.length;
    };
    collect(root, null, null);
    return sites;
  });
}
