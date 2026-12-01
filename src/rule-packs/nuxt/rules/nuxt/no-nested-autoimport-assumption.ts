import { createRule } from "./shared.js";
import { nestedAutoImportAssumptions } from "./nested-auto-imports.js";
import { diagnostics } from "../../diagnostics.js";

export const noNestedAutoimportAssumption = createRule({
  meta: {
    id: "nuxt/composables/no-nested-autoimport-assumption",
    title: "Nested composables are not auto-imported by default",
    category: "imports",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://nuxt.com/docs/4.x/guide/directory-structure/app/composables#how-files-are-scanned",
    execution: "workspace",
    requires: { nuxt: true, crossFile: true },
    requiresContext: ["cross-file"],
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const { file, related } of await nestedAutoImportAssumptions(ctx, "imports")) {
          ctx.report(
            diagnostics.NUXT0019({
              why: "A composable from this file is used without an import. Nested composable files are outside the default Nuxt scan.",
              fix: "Import the composable explicitly, re-export it from a top-level composables file, or configure imports.dirs.",
            }),
            {
              file,
              related,
            },
          );
        }
      },
    };
  },
});
