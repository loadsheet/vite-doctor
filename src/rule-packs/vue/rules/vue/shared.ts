import {
  codeForRuleId,
  createRule,
  diagnosticForCode,
  type DoctorRule,
  type DoctorSeverity,
  type RuleContext,
  type RuleReportMetadata,
  type TemplateAstNode,
} from "../../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../../core/internal-diagnostic-handles.js";
import { diagnosticCodesByRuleId, diagnostics } from "../../diagnostics.js";
import { walkScriptLocal as walkEveryKey } from "../../../../core/rule-authoring.js";
import {
  isFunctionNode,
  parentOf,
  propertyIdentifier,
  type FunctionNode,
  type Node,
} from "../../../../core/ast.js";

export { createRule };

// Boundary: a dynamic import of a computed specifier is untyped; callers name the module's type.
const optionalImport = <T>(specifier: string) => import(/* @vite-ignore */ specifier) as Promise<T>;

export const BROWSER_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
]);

type DelegatedText = string | ((eslintMessage: string) => string);

const delegatedMessages: Record<string, DelegatedText> = {
  "vue/reactivity/no-ref-as-operand": "Refs used as script operands must be unwrapped with .value.",

  "vue/props/no-unused-props": (message) =>
    `The ${unusedPropLabel(message)} is declared but never read in this component's script, template or style v-bind(). It may be left over from a refactor. A component that inspects its slot VNodes can still read this value.`,

  "vue/props/no-mutating-props":
    "Props belong to the parent. Vue rejects direct writes to the props proxy in development. A deep write such as `props.user.name = 'x'` or `v-model=\"props.user.name\"` mutates the object the parent passed.",
  "vue/reactivity/no-computed-side-effects":
    "Computed getters are lazy and cached: Vue reruns them only when a dependency changed and the value is read, so writes, timers, or `.sort()`/`.reverse()` on a reactive array inside one run at unpredictable times, and `.sort()`/`.reverse()` reorder the source array in place. An `async` getter, or one that builds a Promise, makes the computed value a Promise instead of the data.",
  "vue/template/no-v-if-with-v-for":
    'In Vue 3, `v-if` has higher precedence than `v-for` on the same element, so the condition runs before the loop and cannot see the loop variable. A condition such as `v-if="item.active"` reads an undefined `item` and throws during render or hides the whole list instead of filtering it.',
  "vue/attrs/no-duplicate-attr-inheritance":
    'With `inheritAttrs` left on, Vue applies fallthrough attrs to the component root as well as to the inner element that binds `v-bind="$attrs"`. Classes and ids land on two elements, and bubbling listeners such as `@click` run twice: once on the inner element and again on the root.',
  "vue/props/no-required-prop-with-default":
    'A prop that is required and also has a default contradicts itself. Parents that omit it get a type error with type-based props and Vue\'s "Missing required prop" warning in development, yet the default still fills the value at runtime, so the declared contract and the actual behavior disagree.',
};

const delegatedSuggestions: Record<string, DelegatedText> = {
  "vue/reactivity/no-ref-as-operand": "Use .value in script expressions.",

  "vue/props/no-unused-props": (message) =>
    `Before removing the ${unusedPropLabel(message)}, check whether a component reads it from a slot VNode or whether the declaration prevents attribute fallthrough. Keep the declaration if either applies, or restore the local read if it was lost in a refactor.`,

  "vue/props/no-mutating-props":
    "Emit an event or declare the value with `defineModel()` so the parent applies the change. For an independent local draft, copy a primitive directly. For an object or array, clone the data, including any nested values you edit. Putting the original object in a ref still shares it with the parent.",
  "vue/reactivity/no-computed-side-effects":
    "Keep the getter pure and synchronous: sort a copy (`[...items.value].sort()` or `items.value.toSorted()`), move writes and timers into a `watch` or an event handler, and load async data into a ref from a watcher or composable that the computed then reads.",
  "vue/template/no-v-if-with-v-for":
    'Loop over a filtered computed (`const activeItems = computed(() => items.value.filter((item) => item.active))`), or move `v-for` to a wrapping `<template v-for="item in items">` and keep `v-if` on the inner element.',
  "vue/attrs/no-duplicate-attr-inheritance":
    'Add `defineOptions({ inheritAttrs: false })` (or `inheritAttrs: false` in the component options) so attrs reach only the element that binds `v-bind="$attrs"`.',
  "vue/props/no-required-prop-with-default":
    "Make the prop optional (`title?: string`, or `required: false`) when the default is the intended fallback, or remove the default when every parent must pass the prop.",
};

function unusedPropLabel(message: string): string {
  const name = /^'([^']+)'/.exec(message)?.[1];
  return name ? `prop "${name}"` : "prop";
}

function delegatedText(
  text: DelegatedText | undefined,
  eslintMessage: string,
  fallback = eslintMessage,
): string {
  if (text === undefined) return fallback;
  return typeof text === "function" ? text(eslintMessage) : text;
}

export function report(
  ctx: RuleContext,
  /** A script node, a template node, or another source span. */
  node: TemplateAstNode | { start: number; end: number },
  ruleId: string,
  severity: DoctorSeverity,
  category: string,
  message: string,
  suggestion: string,
) {
  const code = codeForRuleId(diagnosticCodesByRuleId, ruleId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId, code });
  ctx.helpers.report(ctx, node, diagnostic({ why: message, fix: suggestion }), {
    ruleId,
    severity,
    category,
  });
}

export { namePattern } from "../../../../core/rule-authoring.js";

export function isAfterAwaitInWatcherCallback(node: Node): boolean {
  const callback = nearestFunctionAncestor(node);
  if (!callback || !isWatcherCallback(callback)) return false;
  let foundCleanup = false;
  let seenAwait = false;
  walkScriptLocal(callback.body ?? callback, (current) => {
    if (current === node) {
      foundCleanup = true;
      return;
    }
    if (
      !foundCleanup &&
      current.type === "AwaitExpression" &&
      nearestFunctionAncestor(current) === callback
    )
      seenAwait = true;
  });
  return seenAwait;
}

const WATCHERS = new Set(["watch", "watchEffect", "watchPostEffect", "watchSyncEffect"]);

function isWatcherCallback(functionNode: FunctionNode): boolean {
  const call = parentOf(functionNode);
  if (call?.type !== "CallExpression") return false;
  const { callee } = call;
  if (callee.type === "Identifier") return WATCHERS.has(callee.name);
  if (callee.type !== "MemberExpression") return false;
  const property = propertyIdentifier(callee);
  return property !== undefined && WATCHERS.has(property);
}

function nearestFunctionAncestor(node: Node): FunctionNode | undefined {
  for (let current = parentOf(node); current; current = parentOf(current))
    if (isFunctionNode(current)) return current;
  return undefined;
}

/** Visits `node` and every node below it, following every own property rather than visitor keys. */
export function walkScriptLocal(node: Node, visit: (node: Node) => void): void {
  walkEveryKey(node, visit);
}

/** Whether Nuxt runs the file at `path` as Vue app code in the browser and on the server. */
export function isNuxtVueRuntimePath(path: string) {
  if (
    path.includes(".client.") ||
    /\.(md|mdc|markdown)$/.test(path) ||
    /^(content|server|app\/server|shared\/types|generated|app\/generated)\//.test(path)
  )
    return false;
  return /^(app\/)?(components|composables|layouts|middleware|pages|plugins|utils)\//.test(path);
}

export function createEslintVueRule(options: {
  doctorId: string;
  /** One or more eslint-plugin-vue rule ids whose messages all report as this Doctor Rule. */
  eslintId: string | readonly string[];
  /** Maps the Doctor Rule's options to one eslint rule's options. Defaults to passing them through. */
  eslintOptions?: (ruleOptions: unknown, eslintId: string) => unknown;
  /** Drops eslint messages that Doctor does not treat as a defect, such as a style-only variant. */
  keepMessage?: (message: EslintMessage, ctx: RuleContext) => boolean;
  messageOverrides?: EslintMessageClassifier;
  meta: DoctorRule["meta"];
  /** Set for rules that read template expressions, so TypeScript syntax in them is not lost. */
  templateReferences?: boolean;
}): DoctorRule {
  const eslintIds: readonly string[] =
    typeof options.eslintId === "string" ? [options.eslintId] : options.eslintId;
  return createRule({
    meta: options.meta,
    create(ctx) {
      if (!ctx.file.isVueSfc) return;
      const rules: Record<string, EslintRuleConfig> = {};
      for (const eslintId of eslintIds)
        rules[eslintId] = eslintRuleConfig(
          options.eslintOptions ? options.eslintOptions(ctx.options, eslintId) : ctx.options,
        );
      const batch = joinEslintBatch(ctx.file, rules, Boolean(options.templateReferences));
      if (options.messageOverrides) {
        for (const id of eslintIds) batch.classifiers.set(id, options.messageOverrides);
      }
      return {
        async SFC() {
          const { messages, overrides } = await runEslintBatch(batch);
          for (const message of messages) {
            if (!message.ruleId || !eslintIds.includes(message.ruleId)) continue;
            if (options.keepMessage && !options.keepMessage(message, ctx)) continue;
            reportEslintMessage(
              ctx,
              options.doctorId,
              options.meta,
              message,
              options.messageOverrides && overrides.get(message),
            );
          }
        },
      };
    },
  });
}

type EslintRuleConfig = "error" | ["error", ...unknown[]];
export type EslintMessage = import("eslint").Linter.LintMessage;
export type EslintSource = {
  code: import("eslint").SourceCode;
  templateKeys: typeof import("vue-eslint-parser").AST.KEYS;
};
type EslintMessageOverrides = Pick<RuleReportMetadata, "severity" | "confidence"> & {
  why: string;
  fix: string;
};
type EslintMessageClassifier = (
  message: EslintMessage,
  source: EslintSource,
) => EslintMessageOverrides | undefined;

interface EslintBatch {
  text: string;
  filename: string;
  rules: Record<string, EslintRuleConfig>;
  classifiers: Map<string, EslintMessageClassifier>;
  result?: Promise<{
    messages: EslintMessage[];
    overrides: Map<EslintMessage, EslintMessageOverrides>;
  }>;
  templateReferences: boolean;
}

// Doctor creates every pending Rule for a file before it runs any visitor, so each bridged Rule
// joins its file's batch in `create`, and the first `SFC` visitor parses and lints once for all.
const eslintBatches = new WeakMap<object, EslintBatch[]>();

function joinEslintBatch(
  file: RuleContext["file"],
  rules: Record<string, EslintRuleConfig>,
  templateReferences: boolean,
): EslintBatch {
  let batches = eslintBatches.get(file);
  if (!batches || batches.some((batch) => batch.result || batch.text !== file.text)) {
    batches = [];
    eslintBatches.set(file, batches);
  }
  // A bridge reports every message its batch produces for its eslint IDs, so it joins only a
  // batch that runs none of them under another bridge's options, and claims all of them there.
  let batch = batches.find(
    (candidate) =>
      candidate.templateReferences === templateReferences &&
      Object.entries(rules).every(
        ([id, config]) => !(id in candidate.rules) || sameConfig(candidate.rules[id], config),
      ),
  );
  if (!batch) {
    batch = {
      text: file.text,
      filename: file.relativePath,
      rules: {},
      classifiers: new Map(),
      templateReferences,
    };
    batches.push(batch);
  }
  Object.assign(batch.rules, rules);
  return batch;
}

function sameConfig(left: EslintRuleConfig, right: EslintRuleConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function runEslintBatch(batch: EslintBatch) {
  return (batch.result ??= eslintVueRuntime(batch.templateReferences).then(
    ({ linter, languageOptions, plugin, templateKeys }) => {
      const messages = linter.verify(
        batch.text,
        [
          {
            name: "vite-doctor/eslint-plugin-vue",
            files: ["**/*.vue"],
            languageOptions,
            plugins: { vue: plugin },
            rules: batch.rules,
          },
        ],
        { filename: batch.filename },
      );
      const overrides = new Map<EslintMessage, EslintMessageOverrides>();
      const code = batch.classifiers.size && linter.getSourceCode();
      if (code) {
        for (const message of messages) {
          if (!message.ruleId) continue;
          const override = batch.classifiers.get(message.ruleId)?.(message, { code, templateKeys });
          if (override) overrides.set(message, override);
        }
      }
      return { messages, overrides };
    },
  ));
}

const eslintVueRuntimePromises = new Map<
  boolean,
  Promise<{
    linter: import("eslint").Linter;
    languageOptions: import("eslint").Linter.LanguageOptions;
    plugin: import("eslint").ESLint.Plugin;
    templateKeys: EslintSource["templateKeys"];
  }>
>();

function eslintVueRuntime(templateReferences = false) {
  let promise = eslintVueRuntimePromises.get(templateReferences);
  if (promise) return promise;
  promise = Promise.all([
    optionalImport<typeof import("eslint")>("eslint"),
    optionalImport<typeof import("eslint-plugin-vue")>("eslint-plugin-vue"),
    optionalImport<typeof import("vue-eslint-parser")>("vue-eslint-parser"),
    optionalImport<typeof import("@typescript-eslint/parser")>("@typescript-eslint/parser"),
    templateReferences ? optionalImport<typeof import("typescript")>("typescript") : undefined,
  ]).then(([{ Linter }, vuePlugin, vueParser, tsParser, typescript]) => {
    const tsParserRuntime = defaultExport(tsParser);
    return {
      linter: new Linter({ configType: "flat" }),
      plugin: defaultExport(vuePlugin),
      templateKeys: vueParser.AST.KEYS,
      languageOptions: {
        parser: defaultExport(vueParser),
        ecmaVersion: "latest" as const,
        sourceType: "module" as const,
        parserOptions: {
          // Bridged Rules read <script> only; TypeScript for every template expression was most of their cost.
          parser: {
            js: tsParserRuntime,
            jsx: tsParserRuntime,
            ts: tsParserRuntime,
            tsx: tsParserRuntime,
            "<template>": typescript
              ? vueTemplateParser(tsParserRuntime, defaultExport(typescript))
              : "espree",
          },
          ecmaVersion: "latest",
          sourceType: "module",
        },
      },
    };
  });
  eslintVueRuntimePromises.set(templateReferences, promise);
  return promise;
}

function vueTemplateParser(
  parser: typeof import("@typescript-eslint/parser"),
  typescript: typeof import("typescript"),
) {
  const parseForESLint: typeof parser.parseForESLint = (code, options) => {
    const result = parser.parseForESLint(code, { ...options, lib: [] });
    const scope = result.scopeManager.globalScope;
    if (scope) {
      scope.through = scope.through.filter((reference) => {
        if (!reference.isValueReference) return false;
        let child: import("typescript").Node | undefined;
        for (
          let node: import("typescript").Node | undefined =
            result.services.esTreeNodeToTSNodeMap.get(reference.identifier);
          node;
          child = node, node = tsParent(node)
        ) {
          if (typescript.isExpressionWithTypeArguments(node) && node.expression === child) {
            const parent = node.parent;
            if (
              !typescript.isHeritageClause(parent) ||
              (parent.token === typescript.SyntaxKind.ExtendsKeyword &&
                typescript.isClassLike(parent.parent))
            ) {
              continue;
            }
          }
          if (typescript.isTypeNode(node)) return false;
        }
        return true;
      });
    }
    return result;
  };
  return { meta: parser.meta, parseForESLint };
}

/** A SourceFile has no parent, though TypeScript types `parent` as always set. */
function tsParent(node: import("typescript").Node): import("typescript").Node | undefined {
  return node.parent;
}

function reportEslintMessage(
  ctx: RuleContext,
  doctorId: string,
  meta: DoctorRule["meta"],
  message: EslintMessage,
  overrides?: EslintMessageOverrides,
) {
  const code = codeForRuleId(diagnosticCodesByRuleId, doctorId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId: doctorId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId: doctorId, code });
  ctx.report(
    diagnostic({
      why: overrides?.why ?? delegatedText(delegatedMessages[doctorId], message.message),
      fix:
        overrides?.fix ??
        delegatedText(delegatedSuggestions[doctorId], message.message, eslintRemedy(message)),
    }),
    {
      ruleId: doctorId,
      severity: overrides?.severity ?? meta.severity,
      confidence: overrides?.confidence,
      category: meta.category,
      file: ctx.file.path,
      range: rangeFromLintMessage(ctx.file.text, message),
      fix: message.fix
        ? {
            kind: "suggestion",
            message:
              "eslint-plugin-vue can suggest a fix, but Vue Doctor does not classify it as safe.",
            edits: [
              {
                range: { start: message.fix.range[0], end: message.fix.range[1] },
                text: message.fix.text,
              },
            ],
          }
        : null,
      tags: ["eslint-plugin-vue"],
    },
  );
}

function eslintRemedy(message: EslintMessage): string {
  const name = message.ruleId?.replace(/^vue\//, "");
  return name
    ? `Change the code as https://eslint.vuejs.org/rules/${name}.html describes, so eslint-plugin-vue's "${message.ruleId}" rule no longer reports it.`
    : "Change the code as the eslint-plugin-vue rule docs describe, so the rule no longer reports it.";
}

function defaultExport<T>(mod: T): T {
  // Boundary: a CommonJS module imported as ESM may put its exports under `default`.
  return (mod as { default?: T }).default ?? mod;
}

function eslintRuleConfig(options: unknown): EslintRuleConfig {
  if (Array.isArray(options)) return ["error", ...options];
  return options ? ["error", options] : "error";
}

export function rangeFromLintMessage(
  source: string,
  message: Pick<EslintMessage, "line" | "column" | "endLine" | "endColumn">,
) {
  const start = offsetFromLineColumn(source, message.line, message.column);
  const end =
    message.endLine && message.endColumn
      ? offsetFromLineColumn(source, message.endLine, message.endColumn)
      : start;
  return { start, end, line: message.line, column: message.column };
}

export function offsetFromLineColumn(source: string, line: number, column: number) {
  let offset = 0;
  let currentLine = 1;
  while (currentLine < line && offset < source.length) {
    const next = source.indexOf("\n", offset);
    if (next === -1) return source.length;
    offset = next + 1;
    currentLine++;
  }
  return Math.min(source.length, offset + column - 1);
}
