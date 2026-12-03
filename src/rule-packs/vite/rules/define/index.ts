import {
  isNode,
  scopeNode,
  TYPE_AND_PARENS,
  unwrapExpression,
  type Node,
} from "../../../../core/ast.js";
import { parseScriptScope } from "../../../../core/internal/script-scope.js";
import { createRule } from "../../../../core/index.js";
import { diagnostics } from "../../../../diagnostics.js";
import {
  isLiteralPrimitive,
  isViteConfigFile,
  looksLikeSecretName,
  readProjectSources,
  readViteConfigFacts,
  hasTypeDeclaration,
  memberPath,
} from "../shared.js";
import { wholeEnvDefineLeaks } from "../loadenv-define.js";
import { readAliasInitializers } from "./aliases/index.js";
import { resolvesSecretAlias } from "./secret-alias/index.js";
import { readDefineEntriesFromCurrentFile } from "./entries/index.js";

const DEPENDENCY_DEFINES = new Set([
  "__VUE_OPTIONS_API__",
  "__VUE_PROD_DEVTOOLS__",
  "__VUE_PROD_HYDRATION_MISMATCH_DETAILS__",
  "__VUE_I18N_FULL_INSTALL__",
  "__VUE_I18N_LEGACY_API__",
  "__INTLIFY_JIT_COMPILATION__",
  "__INTLIFY_DROP_MESSAGE_COMPILER__",
  "__INTLIFY_PROD_DEVTOOLS__",
]);

export const noUnusedDefine = createRule({
  meta: {
    id: "vite/define/no-unused-define",
    title: "Remove unused Vite define constants",
    category: "configuration",
    severity: "info",
    confidence: "heuristic-medium",
    execution: "workspace",
    docsUrl: "https://vite.dev/config/shared-options.html#define",
    requires: { crossFile: true },
  },
  async create(ctx) {
    return {
      async onWorkspaceEnd() {
        const configs = await readViteConfigFacts(ctx);
        if (!configs.some((config) => config.define.length)) return;
        const sources = (await readProjectSources(ctx)).map((source) => ({
          ...source,
          references: defineReferences(source.file, source.text),
        }));
        for (const config of configs) {
          for (const entry of config.define) {
            if (DEPENDENCY_DEFINES.has(entry.key)) continue;
            const used = sources.some(
              (source) =>
                source.file !== config.file &&
                (source.references?.has(entry.key) ?? source.text.includes(entry.key)),
            );
            if (used) continue;
            ctx.report(
              diagnostics.VITE0007({
                why: `Vite define constant "${entry.key}" is configured but never referenced.`,
                fix: "Remove the stale define entry or use it from source code.",
              }),
              {
                ruleId: "vite/define/no-unused-define",
                severity: ctx.severity,
                category: "configuration",
                file: config.file,
                range: entry.range,
              },
            );
          }
        }
      },
    };
  },
});

/** Whether a definition only exists for the type checker: `declare ...` or `import type`. */
function isTypeOnlyDefinition(node: Node | undefined): boolean {
  return (
    !!node &&
    (("declare" in node && !!node.declare) || ("importKind" in node && node.importKind === "type"))
  );
}

function defineReferences(file: string, text: string): Set<string> | undefined {
  if (file.endsWith(".vue")) return undefined;
  try {
    const { ast, scopeManager, visitorKeys } = parseScriptScope(text, {
      sourceType: "module",
      dialect: /\.[jt]sx$/.test(file) ? "tsx" : "ts",
    });
    // Built over the scope-manager visitor keys: the keys core's `walk` uses come from the oxc
    // parser and differ for TypeScript nodes.
    const parents = new Map<Node, Node>();
    const visit = (node: Node) => {
      for (const key of visitorKeys[node.type] ?? []) {
        const value: unknown = Reflect.get(node, key);
        for (const child of Array.isArray(value) ? value : [value]) {
          if (!isNode(child)) continue;
          parents.set(child, node);
          visit(child);
        }
      }
    };
    visit(ast);
    const names = new Set<string>();
    for (const scope of scopeManager.scopes) {
      for (const reference of scope.references) {
        const runtimeBinding = reference.resolved?.defs.some(
          (definition) =>
            !isTypeOnlyDefinition(scopeNode(definition.node)) &&
            !isTypeOnlyDefinition(scopeNode(definition.parent)),
        );
        const identifier = scopeNode(reference.identifier);
        if (
          runtimeBinding ||
          !reference.isRead() ||
          !reference.isValueReference ||
          identifier.type !== "Identifier"
        )
          continue;
        let ancestor = parents.get(identifier);
        while (ancestor && ancestor.type !== "TSTypeQuery") ancestor = parents.get(ancestor);
        if (ancestor) continue;
        let node: Node = identifier;
        names.add(identifier.name);
        for (let parent = parents.get(node); parent; parent = parents.get(node)) {
          if (
            (parent.type === "TSAsExpression" ||
              parent.type === "TSTypeAssertion" ||
              parent.type === "TSNonNullExpression" ||
              parent.type === "TSSatisfiesExpression") &&
            parent.expression === node
          ) {
            node = parent;
            continue;
          }
          if (parent.type !== "MemberExpression" || parent.object !== node) break;
          const path = memberPath(parent);
          if (path === null) break;
          names.add(path);
          node = parent;
        }
      }
    }
    return names;
  } catch {
    // A file that does not parse has no references to read; the caller falls back to a text search.
    return undefined;
  }
}

export const noUntypedDefine = createRule({
  meta: {
    id: "vite/define/no-untyped-define",
    title: "Type custom Vite define globals",
    category: "types",
    severity: "warn",
    confidence: "heuristic-medium",
    execution: "workspace",
    docsUrl: "https://vite.dev/config/shared-options.html#define",
    requires: { crossFile: true },
  },
  async create(ctx) {
    return {
      async onWorkspaceEnd() {
        for (const config of await readViteConfigFacts(ctx)) {
          for (const entry of config.define) {
            if (
              DEPENDENCY_DEFINES.has(entry.key) ||
              entry.key.includes(".") ||
              hasTypeDeclaration(ctx, entry.key)
            )
              continue;
            ctx.report(
              diagnostics.VITE0006({
                why: `Vite define global "${entry.key}" is not declared in a project .d.ts file.`,
                fix: `Add declare const ${entry.key}: <type> to vite-env.d.ts or env.d.ts.`,
              }),
              {
                ruleId: "vite/define/no-untyped-define",
                severity: ctx.severity,
                category: "types",
                file: config.file,
                range: entry.range,
              },
            );
          }
        }
      },
    };
  },
});

export const noRuntimeObjectDefine = createRule({
  meta: {
    id: "vite/define/no-runtime-object-define",
    title: "Avoid object values in Vite define",
    category: "configuration",
    severity: "warn",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/config/shared-options.html#define",
    requires: { script: true },
  },
  create(ctx) {
    if (!isViteConfigFile(ctx.file.relativePath)) return;
    return {
      Program(node) {
        const { bindingKeys } = readAliasInitializers(ctx.file.text);
        // VITE0031 owns whole-env values; stringifying them, as this fix suggests, still leaks.
        const wholeEnv = new Set(
          wholeEnvDefineLeaks(ctx).map(({ node }) => `${node.range[0]}:${node.range[1]}`),
        );
        for (const entry of readDefineEntriesFromCurrentFile(ctx, node)) {
          if (wholeEnv.has(`${entry.valueNode.start}:${entry.valueNode.end}`)) continue;
          function primitive(value: Node): boolean {
            if (value.type === "ConditionalExpression")
              return primitive(value.consequent) && primitive(value.alternate);
            const raw = ctx.file.text.slice(value.start, value.end);
            const member = unwrapExpression(value, TYPE_AND_PARENS);
            return (
              isLiteralPrimitive(raw) ||
              raw.startsWith("JSON.stringify(") ||
              (/^process\.env\.[^.]+$/.test(memberPath(value) ?? "") &&
                member.type === "MemberExpression" &&
                member.object.type === "MemberExpression" &&
                bindingKeys.get(member.object.object.start) === "global:process")
            );
          }
          if (primitive(entry.valueNode)) continue;
          ctx.report(
            diagnostics.VITE0004({
              why: `Vite define "${entry.key}" uses a non-primitive replacement value.`,
              fix: "Use stringified primitive define values only for explicitly public data, or import runtime configuration explicitly.",
            }),
            {
              ruleId: "vite/define/no-runtime-object-define",
              severity: ctx.severity,
              category: "configuration",
              file: ctx.file.path,
              range: entry.range,
            },
          );
        }
      },
    };
  },
});

export const noSecretDefine = createRule({
  meta: {
    id: "vite/define/no-secret-define",
    title: "Do not expose secrets through Vite define",
    category: "security",
    severity: "error",
    confidence: "heuristic-medium",
    docsUrl: "https://vite.dev/config/shared-options.html#define",
    requires: { script: true },
  },
  create(ctx) {
    if (!isViteConfigFile(ctx.file.relativePath)) return;
    return {
      Program(node) {
        const {
          initializers,
          memberReturns,
          localCalls,
          shadowedPromises,
          serializationHooks,
          bindingKeys,
          source: aliasSource,
        } = readAliasInitializers(ctx.file.text);
        for (const entry of readDefineEntriesFromCurrentFile(ctx, node)) {
          if (
            !looksLikeSecretName(entry.key) &&
            !(entry.traceValues ?? [entry]).some((value) =>
              resolvesSecretAlias(
                value.rawValue,
                value.valueStart,
                aliasSource,
                initializers,
                memberReturns,
                localCalls,
                shadowedPromises,
                serializationHooks,
                bindingKeys,
              ),
            )
          )
            continue;
          ctx.report(
            diagnostics.VITE0005({
              why: `Vite define "${entry.key}" looks like a secret and will be bundled into client code.`,
              fix: "Keep secrets on the server and expose only deliberate public values.",
            }),
            {
              ruleId: "vite/define/no-secret-define",
              severity: ctx.severity,
              category: "security",
              file: ctx.file.path,
              range: entry.range,
            },
          );
        }
      },
    };
  },
});
