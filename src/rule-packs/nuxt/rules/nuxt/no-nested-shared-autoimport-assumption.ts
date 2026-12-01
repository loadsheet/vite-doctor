import { relative } from "pathe";
import { createRule } from "./shared.js";
import { nestedAutoImportAssumptions } from "./nested-auto-imports.js";
import { diagnostics } from "../../diagnostics.js";

export const noNestedSharedAutoimportAssumption = createRule({
  meta: {
    id: "nuxt/shared/no-nested-shared-autoimport-assumption",
    title: "Only shared utils and types are auto-imported",
    category: "imports",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/directory-structure/shared#usage",
    execution: "workspace",
    requires: { nuxt: true, crossFile: true },
    requiresContext: ["cross-file"],
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const { file, name, consumer, range } of await nestedAutoImportAssumptions(
          ctx,
          "shared",
        )) {
          ctx.report(
            diagnostics.NUXT0058({
              why: `\`${name}\` is used without an import in ${relative(ctx.project.root, consumer)}. Nested files in shared/utils and shared/types are outside the default Nuxt scan.`,
              fix: "Import the export explicitly or re-export it from a top-level shared/utils or shared/types file.",
            }),
            {
              file,
              related: [{ file: consumer, range, message: `Unbound reference to ${name}.` }],
            },
          );
        }
      },
    };
  },
});
