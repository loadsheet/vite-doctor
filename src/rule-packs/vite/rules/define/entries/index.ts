import type { Program } from "oxc-parser";
import { moduleExportName, type Node } from "../../../../../core/ast.js";
import type { RuleContext } from "../../../../../core/index.js";
import { walkScriptLocal } from "../../../../../core/rule-authoring.js";
import { memberPath } from "../../shared.js";
import { readAliasInitializers } from "../aliases/index.js";
import type { EntriesState } from "./state.js";
import { entriesReadConfig } from "./config.js";

export function readDefineEntriesFromCurrentFile(ctx: RuleContext, program: Program) {
  const text = ctx.file.text;
  const state: EntriesState = {
    ctx,
    text,
    entries: [],
    ...readAliasInitializers(text),
    nodesByRange: new Map(),
    mergedNodes: new Set(),
    seen: new Set(),
  };
  walkScriptLocal(program, (node: Node) => {
    if (node.type !== "TemplateElement") state.nodesByRange.set(`${node.start}:${node.end}`, node);
  });
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration")
      state.entries.push(
        ...entriesReadConfig(state, statement.declaration).flatMap(
          (alternative) => alternative.entries,
        ),
      );
    else if (statement.type === "TSExportAssignment")
      state.entries.push(
        ...entriesReadConfig(state, statement.expression).flatMap(
          (alternative) => alternative.entries,
        ),
      );
    else if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (moduleExportName(specifier.exported) === "default")
          state.entries.push(
            ...entriesReadConfig(state, specifier.local).flatMap(
              (alternative) => alternative.entries,
            ),
          );
      }
    } else if (
      statement.type === "ExpressionStatement" &&
      statement.expression.type === "AssignmentExpression" &&
      statement.expression.operator === "=" &&
      memberPath(statement.expression.left) === "module.exports"
    )
      state.entries.push(
        ...entriesReadConfig(state, statement.expression.right).flatMap(
          (alternative) => alternative.entries,
        ),
      );
  }
  return state.entries;
}
