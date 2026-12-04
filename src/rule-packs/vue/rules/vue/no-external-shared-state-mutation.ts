import type { RuleContext } from "../../../../core/index.js";
import { projectRelative } from "../../../../core/project-paths.js";
import { analyzeScript } from "../../../../core/internal/script-scope.js";
import {
  findLocalStateWrites,
  findSharedStateWrites,
  stateCollections,
  type SharedStateWrite,
} from "../../../../core/internal/shared-state-writes.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { scopeProgram } from "../../../../core/ast.js";
import {
  exportedFunctions,
  ownMutators,
  type Mutator,
} from "./no-external-shared-state-mutation/mutators.js";
import { exportedStates, type ExportedState } from "./no-external-shared-state-mutation/states.js";
import { scopeAstNode } from "./vue-api.js";

const RULE_ID = "vue/state/no-external-shared-state-mutation";
const SCRIPT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_LISTED_WRITES = 3;

export const noExternalSharedStateMutation = createRule({
  meta: {
    id: RULE_ID,
    title: "Write shared state through its module's actions",
    category: "state",
    severity: "info",
    confidence: "heuristic-high",
    fixable: false,
    execution: "workspace",
    requires: { vue: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast", "graph"],
    cost: "small",
    docsUrl:
      "https://vuejs.org/guide/scaling-up/state-management.html#simple-state-management-with-reactivity-api",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const graph = await ctx.inventory.importGraph();
        for (const file of graph.files) {
          if (!SCRIPT_RE.test(file)) continue;
          if (!graph.importersOf(file).length) continue;
          const text = ctx.fs.readText(file);
          if (!text || !/\bexport\b/.test(text) || !/\b(?:reactive|ref)\b/.test(text)) continue;
          const scope = analyzeScript(text, /\.[jt]sx$/.test(file) ? "tsx" : "ts");
          if (!scope) continue;
          const mutatorFunctions = exportedFunctions(scopeProgram(scope));
          for (const state of exportedStates(scope)) {
            const collectionAt = stateCollections(scope, state.init.arguments.at(0));
            const local = findLocalStateWrites(
              ctx,
              file,
              text,
              scope,
              state.variable,
              state.shape,
              collectionAt,
            );
            const mutators = ownMutators(scope, state, mutatorFunctions, local, text);
            if (!mutators.length) continue;
            const writes = new Map<string, SharedStateWrite>();
            for (const exportName of state.exportNames) {
              const found = await findSharedStateWrites(ctx, graph, {
                file,
                exportName,
                shape: state.shape,
                collectionAt,
              });
              for (const write of found) writes.set(`${write.file}:${write.range.start}`, write);
            }
            const byFile = groupByFile([...writes.values()]);
            if (byFile.size < 2) continue;
            report(ctx, file, text, state, mutators, byFile);
          }
        }
      },
    };
  },
});

function report(
  ctx: RuleContext,
  file: string,
  text: string,
  state: ExportedState,
  mutators: Mutator[],
  byFile: Map<string, SharedStateWrite[]>,
) {
  const path = projectRelative(ctx);
  const { name } = state.id;
  const factory = `${state.shape}()`;
  const total = [...byFile.values()].reduce((sum, list) => sum + list.length, 0);
  const files = [...byFile].map(([target, list]) => {
    const shown = [...new Set(list.map(describeWrite))];
    const listed = shown.slice(0, MAX_LISTED_WRITES).join(", ");
    const more =
      shown.length > MAX_LISTED_WRITES ? `, and ${shown.length - MAX_LISTED_WRITES} more` : "";
    return `${path(target)} (${listed}${more})`;
  });
  const names = mutators.map((mutator) => mutator.label);
  const mutatorList =
    names.length === 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const range = ctx.helpers.rangeFromOffsets(file, text, ...scopeAstNode(state.id).range);
  ctx.report(
    diagnostics.VUE0048({
      why: `"${name}" is shared ${factory} state exported from ${path(file)}, which also exports ${mutatorList} to change it, yet ${byFile.size} other files write it directly (${total} ${total === 1 ? "write" : "writes"}): ${files.join("; ")}. Vue's state management guide recommends keeping the actions that mutate shared state in the module that owns it, so every change can be found and traced from one place. Writes scattered across components bypass those actions, along with any rule they enforce.`,
      fix: `Replace each direct write with a call to ${mutatorList}, or add an action to ${path(file)} for a change it does not cover yet and call that. Keep the state in ${path(file)}: do not copy it into each component or move ownership into one component.`,
    }),
    {
      file,
      range,
      evidence: [
        {
          kind: "graph",
          file,
          range,
          summary: `${name} is written directly in ${byFile.size} importing files; ${path(file)} exports ${mutatorList}.`,
        },
      ],
      related: [...byFile.values()].flat().map((write) => ({
        file: write.file,
        range: write.range,
        message: `Writes ${write.target} directly${write.in === "template" ? " in the template" : ""}`,
      })),
    },
  );
}

function describeWrite(write: SharedStateWrite): string {
  const where = write.in === "template" ? " in the template" : "";
  if (write.kind === "v-model") return `v-model on ${write.target}`;
  return `${write.target}${where}`;
}

function groupByFile(writes: SharedStateWrite[]): Map<string, SharedStateWrite[]> {
  const byFile = new Map<string, SharedStateWrite[]>();
  for (const write of writes.sort((a, b) =>
    a.file === b.file ? a.range.start - b.range.start : a.file < b.file ? -1 : 1,
  )) {
    const list = byFile.get(write.file);
    if (list) list.push(write);
    else byFile.set(write.file, [write]);
  }
  return byFile;
}
