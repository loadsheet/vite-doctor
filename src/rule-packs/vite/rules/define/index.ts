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
  type AnyNode,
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

function defineReferences(file: string, text: string): Set<string> | undefined {
  if (file.endsWith(".vue")) return undefined;
  try {
    const { ast, scopeManager, visitorKeys } = parseScriptScope(text, {
      sourceType: "module",
      dialect: /\.[jt]sx$/.test(file) ? "tsx" : "ts",
    });
    const parents = new Map<AnyNode, AnyNode>();
    const visit = (node: AnyNode) => {
      if (!node?.type) return;
      for (const key of visitorKeys[node.type] ?? []) {
        for (const child of Array.isArray(node[key]) ? node[key] : [node[key]]) {
          if (!child?.type) continue;
          parents.set(child, node);
          visit(child);
        }
      }
    };
    visit(ast);
    const names = new Set<string>();
    for (const scope of scopeManager.scopes) {
      for (const reference of scope.references) {
        const runtimeBinding = reference.resolved?.defs.some((definition) => {
          const node = definition.node as AnyNode;
          const parent = definition.parent as AnyNode;
          return (
            !node.declare &&
            !parent?.declare &&
            node.importKind !== "type" &&
            parent?.importKind !== "type"
          );
        });
        if (
          runtimeBinding ||
          !reference.isRead() ||
          !reference.isValueReference ||
          reference.identifier.type === "JSXIdentifier"
        )
          continue;
        let ancestor = parents.get(reference.identifier);
        while (ancestor && ancestor.type !== "TSTypeQuery") ancestor = parents.get(ancestor);
        if (ancestor) continue;
        let node: AnyNode = reference.identifier;
        names.add(node.name);
        while (true) {
          const parent = parents.get(node);
          if (
            [
              "TSAsExpression",
              "TSTypeAssertion",
              "TSNonNullExpression",
              "TSSatisfiesExpression",
            ].includes(parent?.type) &&
            parent.expression === node
          ) {
            node = parent;
            continue;
          }
          if (parent?.type !== "MemberExpression" || parent.object !== node) break;
          const path = memberPath(parent);
          if (path === null) break;
          names.add(path);
          node = parent;
        }
      }
    }
    return names;
  } catch {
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
          function primitive(value: AnyNode): boolean {
            if (value.type === "ConditionalExpression")
              return primitive(value.consequent) && primitive(value.alternate);
            const raw = ctx.file.text.slice(value.start, value.end);
            return (
              isLiteralPrimitive(raw) ||
              raw.startsWith("JSON.stringify(") ||
              (/^process\.env\.[^.]+$/.test(memberPath(value) ?? "") &&
                bindingKeys.get(value.object.object.start) === "global:process")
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
