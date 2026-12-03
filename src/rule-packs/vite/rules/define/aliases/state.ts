import type { ScriptScope } from "../../../../../core/internal/script-scope.js";
import type { AnyNode } from "../../shared.js";

// Modules whose `defineConfig` and `mergeConfig` wrap a Vite config; Vite+ re-exports Vite's.
export const VITE_CONFIG_MODULES = ["vite", "vite-plus", "vitest/config"];

export type AliasState = {
  source: string;
  parsed: ScriptScope;
  references: Map<number, ScriptScope["scopeManager"]["scopes"][number]["references"][number]>;
  initializers: Map<number, [number, number][]>;
  serializationHooks: Map<number, { range: [number, number]; prefix: string; getter?: boolean }>;
  namespaces: Set<number>;
  bindingKeys: Map<number, string>;
  configHelpers: Set<number>;
  mergeHelpers: Set<number>;
  shadowedPromises: Set<number>;
  localCalls: Set<number>;
  memberReturns: Map<number, { range: [number, number]; getter: boolean; prefix: string }>;
  arrayMutations: Map<
    AnyNode,
    Array<{
      position: number;
      member?: AnyNode;
      mutation?: AnyNode;
      argumentsByBinding?: Map<number, AnyNode>;
    }>
  >;
  objectMutations: Map<AnyNode, Array<{ position: number; key: string; value: AnyNode }>>;
  syntheticObjects: Array<[number, number]>;
  executionRanges: Map<number, [number, number]>;
  executedFunctions: Map<AnyNode, Set<string>>;
  activeBindings: Map<number, AnyNode> | undefined;
  nodesByRange: Map<string, AnyNode>;
  members: AnyNode[];
  calls: AnyNode[];
  getters: Set<AnyNode>;
};
