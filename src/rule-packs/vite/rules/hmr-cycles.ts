import { isAbsolute, relative } from "pathe";
import {
  createRule,
  type ComponentNode,
  type ComponentUsageGraph,
  type ImportGraphEdge,
  type ResolvedImportGraphEdge,
  type RuleContext,
} from "../../../core/index.js";
import { isTransformedAppFile } from "../../../core/internal/auto-import-edges.js";
import { tagCandidates } from "../../../core/internal/component-facts.js";
import { walkAstFacts } from "../../../core/internal/facts.js";
import { computeSccs, isResolvedEdge } from "../../../core/internal/import-graph.js";
import { parseScriptResult } from "../../../core/internal/script.js";
import { analyzeScript } from "../../../core/internal/script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../core/internal/sfc.js";
import { sha256 } from "../../../core/internal/utils.js";
import { diagnostics } from "../../../diagnostics.js";
import type { Program } from "oxc-parser";
import { isNodeOf, scopeNode, type Node, type NodeOf } from "../../../core/ast.js";
import { projectRelative } from "../../../core/project-paths.js";
import { memberPath } from "./shared.js";

const RULE_ID = "vite/hmr/no-circular-import-at-hmr-boundary";

export const noCircularImportAtHmrBoundary = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep HMR boundaries out of import cycles",
    category: "hmr",
    severity: "info",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/troubleshooting#a-full-reload-happens-instead-of-hmr",
    execution: "workspace",
    requires: { crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["graph"],
    cost: "small",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const graph = await ctx.inventory.importGraph();
        const path = projectRelative(ctx);
        const vueHmr = clientHmrSetting(ctx);
        // Vite's importer graph, which HMR propagation walks: every resolved import, re-export
        // and literal import() that survives TypeScript's type erasure.
        const successors = new Map<string, HmrImportEdge[]>();
        for (const edge of graph.edges) {
          if (
            edge.clientReachable === false ||
            !isResolvedEdge(edge) ||
            edge.to === edge.from ||
            edge.typeOnly
          )
            continue;
          const list = successors.get(edge.from);
          if (list) list.push(edge);
          else successors.set(edge.from, [edge]);
        }
        const groups = computeSccs(graph.files, (file) =>
          (successors.get(file) ?? []).map((edge) => edge.to),
        )
          .filter((group) => group.length > 1)
          .map((group) => [...group].sort())
          .sort((a, b) => (a[0] < b[0] ? -1 : 1));
        for (const files of groups) {
          const boundaries = new Set(
            files.filter((file) =>
              file.endsWith(".vue") ? !vueHmr.disabled : isSelfAcceptingModule(file, ctx),
            ),
          );
          if (!boundaries.size) continue;
          const loop = loopThroughBoundary(files, boundaries, successors);
          if (!loop) continue;
          const [edge, back] = [loop[0], loop[1]];
          const clientUnverified =
            ctx.project.nuxt && loop.some((item) => item.clientReachable === undefined);
          const boundary = edge.to;
          const steps = [...loop.map((item) => path(item.from)), path(edge.from)].join(" → ");
          const kind = boundary.endsWith(".vue")
            ? "a Vue SFC, which @vitejs/plugin-vue makes accept its own updates in dev"
            : "a module that calls import.meta.hot.accept() for its own updates";
          const backAt = back.range ? `${path(back.from)}:${back.range.line}` : path(back.from);
          const dependency = back.kind === "auto-import" ? "auto-imported reference" : "import";
          const alternative =
            back.kind === "auto-import"
              ? "pass it in at runtime without importing it"
              : "read it at runtime instead of importing it, such as useRouter() in a component instead of the router module";
          const componentRecursion =
            loop.every((item) => item.from.endsWith(".vue")) &&
            (await isComponentRecursion(ctx, loop, await ctx.inventory.componentUsage()));
          ctx.report(
            diagnostics.VITE0029({
              why: `Circular import through the HMR boundary ${path(boundary)}: ${steps}. ${path(boundary)} is ${kind}. ${clientUnverified ? "The source graph does not establish that this whole loop runs in the browser. If it does, an edit that reaches this boundary can trigger a circular HMR update." : `When an edit inside this cycle reaches it, Vite marks the update as within a circular import, and the browser re-imports ${path(boundary)}, which can re-run modules of the cycle.`} If that re-import throws, for example because a module reads a binding of the cycle before it is initialized, Vite reloads the whole page instead of applying the update.`,
              fix: componentRecursion
                ? `Preserve the recursive render. If edits reload the page, ${ctx.project.nuxt ? "register one component globally in a Nuxt app plugin under a name Nuxt does not auto-import" : "register one component globally from an app entry"} and replace its local import with a render by that registered name. Vite tracks lazy imports for HMR too, so changing only the import to defineAsyncComponent does not break the cycle.`
                : back.to.endsWith(".vue")
                  ? `Check how the component imported at ${backAt} is used before changing the cycle. Doctor did not establish the render path for the full loop. If edits reload the page, break an edge without changing what the app renders, for example by extracting shared logic into a module outside the cycle. Vite tracks lazy imports for HMR too, so making an import lazy does not break the cycle.`
                  : `Remove the ${dependency} that leads from ${path(boundary)} back into the cycle: ${backAt} ${back.kind === "auto-import" ? EDGE_VERB[back.kind] : "imports"} '${back.specifier}'. Move what ${path(boundary)} needs from ${path(back.to)} into a module that imports neither, or ${alternative}. Loading ${path(boundary)} lazily with import() does not help: Vite records dynamic imports as importers for HMR, so the loop stays. Do not decline HMR with import.meta.hot.decline() or suppress this Diagnostic to hide the cycle.`,
              sources: edge.range
                ? [`${edge.from}:${edge.range.line}:${edge.range.column}`]
                : undefined,
            }),
            {
              file: edge.from,
              range: edge.range,
              related: loop.map((item) => ({
                file: item.from,
                ...(item.range ? { range: item.range } : {}),
                message: `${EDGE_VERB[item.kind]} '${item.specifier}' → ${path(item.to)}`,
              })),
              // Keyed on the group rather than the loop, so reordering imports keeps baselined findings.
              fingerprint: sha256(`${RULE_ID}:${files.map(path).join("\n")}`),
              evidence: [
                {
                  kind: "graph",
                  file: boundary,
                  summary: `${
                    boundary.endsWith(".vue")
                      ? `${path(boundary)} is a Vue SFC. ${vueHmr.note}`
                      : `${path(boundary)} calls import.meta.hot.accept() without a dependency.`
                  } It is in a group of ${files.length} files joined by ${clientUnverified ? "source dependencies that could participate in client HMR" : "Vite's HMR importer edges"}: static imports, re-exports, literal import() calls, or Nuxt auto-imports.`,
                },
              ],
            },
          );
        }
      },
    };
  },
});

async function isComponentRecursion(
  ctx: RuleContext,
  loop: readonly ImportGraphEdge[],
  usage: ComponentUsageGraph,
): Promise<boolean> {
  for (const edge of loop) {
    const component = usage.components.get(edge.from);
    if (!component) return false;
    const dynamicBindings = new Set(component.facts.dynamicRenders.map(({ binding }) => binding));
    const rendersBinding = (binding: string) =>
      dynamicBindings.has(binding) || rendersTagBinding(component, binding);
    const bindings: string[] = [];
    if (edge.kind === "import") {
      for (const { local, source } of component.facts.imports) {
        if (source === edge.specifier && component.importedComponents.get(local) === edge.to)
          bindings.push(local);
      }
      if (bindings.some(rendersBinding)) continue;
      if (!bindings.length || !dynamicBindings.size) return false;
    } else if (edge.kind !== "dynamic-import") {
      return false;
    }
    const text = ctx.fs.readText(edge.from);
    if (!text) return false;
    const { descriptor } = await parseSfcFile(edge.from, text);
    const setup = descriptor.scriptSetup;
    if (!setup) return false;
    const script = createVueScriptForParsing(descriptor, text);
    const scope = analyzeScript(
      script.text,
      script.lang === "tsx" || script.lang === "jsx" ? "tsx" : "ts",
    );
    if (!scope) return false;
    const moduleBindings = scope.scopeManager.scopes.find(({ type }) => type === "module")?.set;
    // `ScriptScope.ast` is untyped; it is the oxc Program the scope was built from.
    const program: Program = scope.ast;
    const declarations = program.body
      .flatMap((node) =>
        node.type === "VariableDeclaration" &&
        node.kind === "const" &&
        node.start >= setup.loc.start.offset &&
        node.end <= setup.loc.end.offset
          ? node.declarations
          : [],
      )
      .flatMap(({ id, init }) => (id.type === "Identifier" ? [{ id, init }] : []));
    const nuxt = ctx.project.nuxt;
    const isVueAutoImport = (local: string, name: string) => {
      const entry = nuxt?.autoImports.get(local);
      return entry?.from === "vue" && entry.name === name && !entry.type;
    };
    const vueCall = (node: Node | null, name: string): node is NodeOf<"CallExpression"> => {
      if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
      const reference = scope.references.get(node.callee);
      if (!reference) return false;
      if (!reference.resolved) {
        return (
          !!nuxt?.autoImportEnabled &&
          isTransformedAppFile(edge.from, nuxt) &&
          isVueAutoImport(node.callee.name, name)
        );
      }
      return reference.resolved.defs.some((definition) => {
        if (definition.type !== "ImportBinding" || definition.parent.type !== "ImportDeclaration")
          return false;
        const specifier = scopeNode(definition.node);
        const parent = definition.parent;
        if (
          specifier.type !== "ImportSpecifier" ||
          specifier.importKind === "type" ||
          parent.importKind === "type"
        )
          return false;
        const imported =
          specifier.imported.type === "Literal"
            ? specifier.imported.value
            : specifier.imported.name;
        return (
          (parent.source.value === "vue" && imported === name) ||
          (parent.source.value === "#imports" && isVueAutoImport(imported, name))
        );
      });
    };
    if (edge.kind === "dynamic-import") {
      const loaded = declarations.find(({ init }) => {
        if (!vueCall(init, "defineAsyncComponent")) return false;
        const loader = init.arguments.at(0);
        return (
          loader?.type === "ArrowFunctionExpression" &&
          loader.body.type === "ImportExpression" &&
          loader.body.start === edge.range?.start
        );
      });
      if (!loaded) return false;
      if (rendersBinding(loaded.id.name)) continue;
      bindings.push(loaded.id.name);
    }
    const rendersComputedChoice = declarations.some(({ id, init }) => {
      if (!dynamicBindings.has(id.name) || !vueCall(init, "computed")) return false;
      const getter = init.arguments.at(0);
      return (
        getter?.type === "ArrowFunctionExpression" &&
        getter.params.length === 0 &&
        renderChoice(getter.body, (identifier) => {
          const resolved = scope.references.get(identifier)?.resolved;
          return (
            !!resolved &&
            bindings.includes(identifier.name) &&
            resolved === moduleBindings?.get(identifier.name)
          );
        })
      );
    });
    if (!rendersComputedChoice) return false;
  }
  return true;
}

function rendersTagBinding(component: ComponentNode, binding: string): boolean {
  return component.renders.some(({ usage }) => {
    const candidates = new Set(tagCandidates(usage.tag));
    if (!candidates.has(binding)) return false;
    return ![...candidates].some(
      (candidate) =>
        usage.scope.includes(candidate) ||
        (candidate !== binding &&
          (component.importedComponents.has(candidate) ||
            component.facts.setupBindings.includes(candidate))),
    );
  });
}

function renderChoice(node: Node, matches: (identifier: NodeOf<"Identifier">) => boolean): boolean {
  switch (node.type) {
    case "Identifier":
      return matches(node);
    case "ConditionalExpression":
    case "IfStatement":
      return (
        renderChoice(node.consequent, matches) ||
        (!!node.alternate && renderChoice(node.alternate, matches))
      );
    case "BlockStatement":
      for (const statement of node.body) {
        if (renderChoice(statement, matches)) return true;
        if (statement.type === "ReturnStatement" || statement.type === "ThrowStatement") break;
      }
      return false;
    case "ReturnStatement":
      return !!node.argument && renderChoice(node.argument, matches);
    default:
      return false;
  }
}

type HmrImportEdge = ResolvedImportGraphEdge;

const EDGE_VERB: Record<HmrImportEdge["kind"], string> = {
  import: "imports",
  "re-export": "re-exports",
  "dynamic-import": "lazily imports",
  "auto-import": "uses auto-imported",
};

/**
 * Whether the module calls `import.meta.hot.accept()` or `accept(cb)`, which Vite's import analysis
 * marks as self-accepting. `accept('./dep', cb)` accepts the dependency instead, and
 * `acceptExports` accepts only some exports; both are left out until Doctor can tie them to the cycle.
 */
function isSelfAcceptingModule(file: string, ctx: RuleContext): boolean {
  if (!/\.[cm]?[jt]sx?$/.test(file)) return false;
  const text = ctx.fs.readText(file);
  if (!text?.includes("import.meta.hot")) return false;
  const { ast } = parseScriptResult(file, text);
  let found = false;
  walkAstFacts(ast, (node) => {
    if (found || !isNodeOf(node, "CallExpression")) return;
    if (memberPath(node.callee) !== "import.meta.hot.accept") return;
    const first = node.arguments.at(0);
    found =
      !first ||
      !["Literal", "TemplateLiteral", "ArrayExpression"].includes(first.type) ||
      (first.type === "Literal" && typeof first.value !== "string");
  });
  return found;
}

function clientHmrSetting(ctx: RuleContext): { disabled: boolean; note: string } {
  const { root } = ctx.project;
  // Runtime evidence is untyped JSON from the Vite plugin; each field is checked before use.
  const vite = ctx.project.runtimeEvidence?.vite as
    | { clientHmr?: { root?: unknown; enabled?: unknown } }
    | undefined;
  const resolved = vite?.clientHmr;
  if (
    typeof resolved?.root === "string" &&
    isAbsolute(resolved.root) &&
    typeof resolved.enabled === "boolean"
  ) {
    const scope = relative(resolved.root, root);
    if (scope !== ".." && !scope.startsWith("../") && !isAbsolute(scope)) {
      return {
        disabled: !resolved.enabled,
        note: `Resolved Vite dev config has client HMR ${resolved.enabled ? "enabled" : "disabled"}.`,
      };
    }
  }
  return {
    disabled: false,
    note: "No resolved Vite dev server.hmr setting applies to this Doctor Run, so it assumes client HMR is on, as @vitejs/plugin-vue does by default in dev.",
  };
}

/** A shortest loop of the group that enters an HMR boundary, rotated to start at the edge into it. */
function loopThroughBoundary(
  files: readonly string[],
  boundaries: ReadonlySet<string>,
  successors: ReadonlyMap<string, HmrImportEdge[]>,
): HmrImportEdge[] | undefined {
  const group = new Set(files);
  let loop: HmrImportEdge[] | undefined;
  for (const boundary of [...boundaries].sort()) {
    const found = shortestLoopThrough(boundary, group, successors);
    if (found && (!loop || found.length < loop.length)) loop = found;
  }
  if (!loop?.length) return undefined;
  const intoBoundary = (edge: HmrImportEdge) => boundaries.has(edge.to);
  const fromLowerLayer = loop.findIndex((edge) => intoBoundary(edge) && !boundaries.has(edge.from));
  const start = fromLowerLayer >= 0 ? fromLowerLayer : loop.findIndex(intoBoundary);
  return [...loop.slice(start), ...loop.slice(0, start)];
}

function shortestLoopThrough(
  start: string,
  group: ReadonlySet<string>,
  successors: ReadonlyMap<string, HmrImportEdge[]>,
): HmrImportEdge[] | undefined {
  const via = new Map<string, HmrImportEdge>();
  let frontier = [start];
  while (frontier.length) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const edge of successors.get(file) ?? []) {
        const target = edge.to;
        if (!group.has(target)) continue;
        if (target === start) {
          const loop = [edge];
          for (let at = file; at !== start;) {
            const previous = via.get(at)!; // each file reached after `start` has its edge in `via`
            loop.unshift(previous);
            at = previous.from;
          }
          return loop;
        }
        if (via.has(target)) continue;
        via.set(target, edge);
        next.push(target);
      }
    }
    frontier = next;
  }
  return undefined;
}
