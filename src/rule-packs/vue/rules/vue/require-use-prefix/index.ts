import type { Program } from "oxc-parser";
import { relative, resolve } from "pathe";
import type { RuleContext } from "../../../../../core/index.js";
import { fileScriptScope } from "../../../../../core/internal/script-scope.js";
import {
  isFunctionNode,
  parentOf,
  scopeProgram,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type NodeOf,
  moduleExportName,
} from "../../../../../core/ast.js";
import { createRule, namePattern, walkScriptLocal } from "../shared.js";
import { diagnostics } from "../../../diagnostics.js";
import { INJECTION_APIS, isUseName, LIFECYCLE_HOOKS, SCRIPT_FILE } from "./apis.js";
import { scopeBindings } from "./bindings.js";
import { composableEvidence } from "./composable.js";
import { setupContextSignal } from "./setup-signal.js";

const RULE_ID = "vue/composables/require-use-prefix";

const EXEMPT_NAME =
  /^_*(use|on|tryOn|provide|inject|define|create|ref|computed|watch)[A-Z0-9_$]|^_*[A-Z]/;
const EXEMPT_NAMES = new Set(["setup", "render", "install"]);
const GET_CURRENT_INSTANCE = namePattern(["getCurrentInstance"]);

interface ExportedFunction {
  name: string;
  nameNode: Node;
  fn: FunctionNode;
}

export const requireUsePrefix = createRule({
  meta: {
    id: RULE_ID,
    title: "Name setup-bound composables with use",
    category: "composables",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/reusability/composables.html#conventions-and-best-practices",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (
      ctx.file.isVueSfc ||
      !SCRIPT_FILE.test(ctx.file.path) ||
      /\.d\.[cm]?ts$/.test(ctx.file.path)
    )
      return;
    if (/(^|\/)server\//.test(ctx.file.relativePath)) return;
    if (isNuxtUtilsFile(ctx)) return;

    return {
      Program(node) {
        const candidates = exportedFunctions(node).filter(
          (exported) => !isExemptName(exported.name),
        );
        if (candidates.length === 0 || !maySignalSetupContext(ctx, node, candidates)) return;
        const scope = fileScriptScope(ctx);
        if (!scope) return;
        const bindings = scopeBindings(scope);
        const isNuxt = Boolean(ctx.project.nuxt);
        const composable = composableEvidence(ctx, {
          file: ctx.file.path,
          program: scopeProgram(scope),
          bindings,
        });
        for (const exported of candidates) {
          const signal = setupContextSignal(exported.fn, bindings, isNuxt, composable);
          if (!signal) continue;
          const suggestion = `use${exported.name.replace(/^_+/, "").replace(/^./, (c) => c.toUpperCase())}`;
          ctx.report(
            diagnostics.VUE0026({
              why: `${exported.name}() calls ${signal.name}(), which only works during component setup or inside another composable, but its name does not start with "use".`,
              fix: `Rename ${exported.name} to a use-prefixed name such as ${suggestion} and update its callers so it is only called from setup or another composable.`,
            }),
            {
              ruleId: RULE_ID,
              severity: ctx.severity,
              category: "composables",
              file: ctx.file.path,
              range: ctx.range(exported.nameNode),
            },
          );
        }
      },
    };
  },
});

// Every signal is a call whose callee is spelled, or imported, as a setup-bound API name, so
// files without one skip scope analysis. Like the scan, this reads only syntax, but it also
// enters nested functions, which keeps it a superset.
function maySignalSetupContext(
  ctx: RuleContext,
  program: Program,
  candidates: ExportedFunction[],
): boolean {
  const imported = new Map<string, string[]>();
  const namespaces = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      const local = specifier.local.name;
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(local);
      else if (specifier.type === "ImportSpecifier")
        imported.set(local, [...(imported.get(local) ?? []), moduleExportName(specifier.imported)]);
    }
  }
  const calleeNames = (call: NodeOf<"CallExpression">): string[] => {
    const callee = unwrapExpression(call.callee, TYPE_PARENS_CHAIN);
    if (callee.type === "Identifier") return [callee.name, ...(imported.get(callee.name) ?? [])];
    if (callee.type !== "MemberExpression") return [];
    const object = unwrapExpression(callee.object, TYPE_PARENS_CHAIN);
    if (object.type !== "Identifier" || !namespaces.has(object.name)) return [];
    const { property } = callee;
    if (property.type === "Identifier" || property.type === "PrivateIdentifier")
      return [property.name];
    return property.type === "Literal" && typeof property.value === "string"
      ? [property.value]
      : [];
  };
  const calls = (root: Node, matches: (name: string) => boolean) => {
    let found = false;
    walkScriptLocal(root, (node) => {
      if (!found && node.type === "CallExpression") found = calleeNames(node).some(matches);
    });
    return found;
  };
  if (
    GET_CURRENT_INSTANCE.test(ctx.file.text) &&
    calls(program, (name) => name === "getCurrentInstance")
  )
    return true;
  const signalName = (name: string) =>
    LIFECYCLE_HOOKS.has(name) || INJECTION_APIS.has(name) || isUseName(name);
  return candidates.some(({ fn }) => fn.body !== null && calls(fn.body, signalName));
}

function isExemptName(name: string) {
  return EXEMPT_NAMES.has(name) || EXEMPT_NAME.test(name);
}

// Nuxt utils/ directories are owned by nuxt/structure/no-composable-in-utils, which
// reports the same function with a move-and-rename remediation.
function isNuxtUtilsFile(ctx: RuleContext) {
  return nuxtAppPaths(ctx, ctx.file.path).some((path) => path.startsWith("utils/"));
}

function nuxtAppPaths(ctx: RuleContext, file: string): string[] {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return [];
  const roots = new Set<string>([nuxt.appDir]);
  for (const layer of nuxt.layers) if (layer.srcDir) roots.add(layer.srcDir);
  for (const root of nuxt.appRoots) {
    roots.add(root);
    roots.add(resolve(root, "app"));
  }
  return [...roots]
    .map((root) => relative(resolve(ctx.project.root, root), file))
    .filter((path) => !path.startsWith(".."));
}

function exportedFunctions(program: Program): ExportedFunction[] {
  const locals = new Map<string, FunctionNode>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body)
      locals.set(declaration.id.name, declaration);
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = unwrapExpression(declarator.init, TYPE_PARENS_CHAIN);
        if (declarator.id.type === "Identifier" && isFunctionNode(init))
          locals.set(declarator.id.name, init);
      }
    }
  }

  const exported: ExportedFunction[] = [];
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body) {
      exported.push({ name: declaration.id.name, nameNode: declaration.id, fn: declaration });
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        const init = unwrapExpression(declarator.init, TYPE_PARENS_CHAIN);
        if (declarator.id.type === "Identifier" && isFunctionNode(init))
          exported.push({ name: declarator.id.name, nameNode: declarator.id, fn: init });
      }
    } else if (!declaration && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind === "type") continue;
        const local = specifier.local.type === "Identifier" ? specifier.local.name : undefined;
        const name = moduleExportName(specifier.exported);
        const fn = local ? locals.get(local) : undefined;
        if (fn && name && name !== "default")
          exported.push({ name, nameNode: localNameNode(fn) ?? specifier.exported, fn });
      }
    }
  }
  return exported;
}

function localNameNode(fn: FunctionNode): Node | null {
  if (fn.type !== "ArrowFunctionExpression" && fn.id) return fn.id;
  const parent = parentOf(fn);
  return parent?.type === "VariableDeclarator" ? parent.id : null;
}
