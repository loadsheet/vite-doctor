import type { Linter, SourceCode } from "eslint";
import { parse as parseCss, type Declaration } from "postcss";
import type { StyleCall } from "./nuxt-ui.js";
import type { LintNode } from "./shadcn-lint.js";
import { svgPaintsOf, type SvgPaintEvidence } from "./svg-paint.js";

export type ShadcnPlugin = NonNullable<Linter.Config["plugins"]>[string];

// The data each finding was reported with, such as its `className`. A custom `message` or settings
// note replaces the text the data could be read back from, so it is recorded at report time.
export type RecordedReport = {
  data: Record<string, unknown>;
  defaultArbitraryPolicy: boolean;
  baselineRestylePolicy?: "default" | "configured";
  themeVariableStyle: boolean;
  /** The whole class string a raw palette class was found in. */
  classList?: string;
  svgPaints?: SvgPaintEvidence;
  styleCall?: StyleCall;
};
export const recordedReports = new WeakMap<Linter.LintMessage, RecordedReport>();
let reports: Map<string, RecordedReport[]> | undefined;

const reportKey = (ruleId: string, line: number, column: number) => `${ruleId}\0${line}\0${column}`;

type ScopeVariable = {
  defs: Array<{ type: string; node: LintNode; parent?: LintNode | null }>;
  scope: EslintScope;
};
type EslintScope = { type: string; set: Map<string, ScopeVariable>; upper: EslintScope | null };
type ScopeSource = {
  getScope(node: unknown): EslintScope;
  scopeManager: { globalScope: EslintScope & { childScopes: EslintScope[] } } | null;
};

type Position = { line: number; column: number };
// ESLint gives every node a `loc`, which oxc's node types leave out.
type ReportDescriptor = {
  messageId?: string;
  data?: Record<string, unknown>;
  loc?: { start: Position; end: Position } | Position;
  node?: LintNode & { loc?: { start: Position } };
};

export function recordingReportData(plugin: ShadcnPlugin): ShadcnPlugin {
  const rules = Object.fromEntries(
    Object.entries(plugin.rules ?? {}).map(([name, rule]) => {
      const ruleId = `shadcn/${name}`;
      return [
        name,
        {
          ...rule,
          create(context: {
            options: unknown[];
            report(descriptor: unknown): void;
            // ESLint core types a plugin Rule for any language; these Rules lint JavaScript.
            sourceCode: unknown;
          }) {
            const defaultArbitraryPolicy =
              name === "no-arbitrary-values" && !hasVocabularyPolicy(context.options[0]);
            const layoutBaseline =
              name === "no-restyle" ? restyleLayoutBaseline(context.options[0]) : undefined;
            const recording = Object.create(context, {
              report: {
                // Boundary: the upstream Rule hands ESLint's report descriptor, typed here by the
                // fields read.
                value(descriptor: ReportDescriptor) {
                  const loc = descriptor.loc ?? descriptor.node?.loc;
                  const start = loc && ("start" in loc ? loc.start : loc);
                  if (reports && start) {
                    const key = reportKey(ruleId, start.line, start.column + 1);
                    const data = descriptor.data ?? {};
                    const report = {
                      data,
                      defaultArbitraryPolicy,
                      baselineRestylePolicy:
                        descriptor.messageId === "layoutClassClosed" &&
                        typeof data.component === "string"
                          ? layoutBaseline?.(data.component)
                          : undefined,
                      themeVariableStyle:
                        name === "no-inline-styles" &&
                        descriptor.messageId === "inlineStyle" &&
                        typeof data.property === "string" &&
                        isThemeVariableStyle(descriptor.node, data.property),
                      classList:
                        name === "no-raw-colors" && descriptor.messageId?.startsWith("paletteClass")
                          ? stringValue(descriptor.node)
                          : undefined,
                      svgPaints:
                        name === "no-raw-colors" &&
                        descriptor.messageId?.startsWith("rawColorAttribute")
                          ? // Boundary: a JavaScript Rule's context holds a JavaScript SourceCode.
                            svgPaintsOf(
                              descriptor.node,
                              (context.sourceCode as SourceCode).visitorKeys,
                            )
                          : undefined,
                      styleCall:
                        name === "no-inline-styles" && descriptor.messageId === "dynamicStyle"
                          ? // Boundary: ESLint's scope types name ESTree nodes; these scopes hold
                            // the parser's nodes.
                            styleCallOf(context.sourceCode as ScopeSource, descriptor.node)
                          : undefined,
                    };
                    const queue = reports.get(key);
                    if (queue) queue.push(report);
                    else reports.set(key, [report]);
                  }
                  context.report(descriptor);
                },
              },
            });
            return rule.create(recording);
          },
        },
      ];
    }),
  );
  return { ...plugin, rules };
}

function findVariable(scope: EslintScope | null, name: string): ScopeVariable | undefined {
  for (; scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable) return variable;
  }
}

/** The `const` call a dynamic style binding reads, such as `const { style } = useScrollShadow(el)`. */
function styleCallOf(source: ScopeSource, node: LintNode | undefined): StyleCall | undefined {
  if (!node) return;
  let property: string | undefined;
  let target: LintNode = node;
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    node.object.type === "Identifier"
  ) {
    property = node.property.name;
    target = node.object;
  }
  if (target.type !== "Identifier") return;
  const name = target.name;
  const template = node.parent?.type === "VExpressionContainer" ? node.parent : undefined;
  const targetNode: object = target;
  if (template?.references.some((reference) => reference.id === targetNode && reference.variable))
    return;
  const global = source.scopeManager?.globalScope;
  // Vue template expressions are outside the script's scopes, so they read `<script setup>` bindings.
  const variable =
    findVariable(source.getScope(target), name) ??
    (template &&
      findVariable(global?.childScopes.find((scope) => scope.type === "module") ?? null, name));
  if (variable?.defs.length !== 1) return;
  const [definition] = variable.defs;
  if (definition.type !== "Variable" || definition.node.type !== "VariableDeclarator") return;
  if (definition.parent?.type !== "VariableDeclaration" || definition.parent.kind !== "const")
    return;
  const declared = definition.node.init;
  const init = declared?.type === "AwaitExpression" ? declared.argument : declared;
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return;
  const id = definition.node.id;
  if (id.type === "ObjectPattern") {
    if (property) return;
    const entry = id.properties.find(
      (item) =>
        item.type === "Property" && item.value.type === "Identifier" && item.value.name === name,
    );
    if (entry?.type !== "Property" || entry.computed || entry.key.type !== "Identifier") return;
    property = entry.key.name;
  } else if (id.type !== "Identifier") return;
  const callee = findVariable(variable.scope, init.callee.name);
  if (!callee) return { callee: init.callee.name, property };
  if (callee.defs.length !== 1) return;
  const [imported] = callee.defs;
  if (imported.type !== "ImportBinding" || imported.node.type !== "ImportSpecifier") return;
  const { imported: importedName } = imported.node;
  // vue-eslint-parser types an import source as any literal; it is always a string.
  const from =
    imported.parent?.type === "ImportDeclaration" ? imported.parent.source.value : undefined;
  return {
    callee: importedName.type === "Identifier" ? importedName.name : importedName.value,
    source: typeof from === "string" ? from : undefined,
    property,
  };
}

/** Runs `lint` while recording each report's data, then attaches it to the matching message. */
export function recordingReports(lint: () => Linter.LintMessage[]): Linter.LintMessage[] {
  reports = new Map();
  try {
    const messages = lint();
    for (const message of messages) {
      const report = reports
        .get(reportKey(message.ruleId ?? "", message.line, message.column))
        ?.shift();
      if (report) recordedReports.set(message, report);
    }
    return messages;
  } finally {
    reports = undefined;
  }
}

function stringValue(node: LintNode | undefined): string | undefined {
  switch (node?.type) {
    case "Literal":
    case "VLiteral":
    case "JSXText":
    case "VText":
      return typeof node.value === "string" ? node.value : undefined;
    case "TemplateLiteral":
      return node.quasis.map(({ value }) => value.cooked ?? "").join(" ");
    default:
      return undefined;
  }
}

const themeVariable = /^var\(\s*--[\w-]+\s*\)$/i;

function isThemeVariableStyle(node: LintNode | undefined, property: string): boolean {
  let text: string;
  if (node?.type === "TemplateLiteral") {
    const quasis = node.quasis.map(({ value }) => value.cooked);
    if (quasis.length === 2)
      return (
        /^var\(\s*$/i.test(quasis.at(0)?.trimStart() ?? "") &&
        /^\s*\)$/.test(quasis.at(1)?.trimEnd() ?? "")
      );
    const [only] = quasis;
    if (quasis.length !== 1 || typeof only !== "string") return false;
    text = only;
  } else if (
    (node?.type === "Literal" || node?.type === "VLiteral") &&
    typeof node.value === "string"
  ) {
    text = node.value;
  } else return false;

  if (themeVariable.test(text.trim())) return true;
  if (node.parent?.type === "Property" || !text.includes(":") || !/var\(/i.test(text)) return false;
  try {
    const declarations = parseCss(text).nodes.filter(
      (entry): entry is Declaration =>
        entry.type === "decl" && entry.prop.toLowerCase() === property.toLowerCase(),
    );
    return declarations.length === 1 && themeVariable.test(declarations[0].value.trim());
  } catch {
    return false;
  }
}

function hasVocabularyPolicy(options: unknown): boolean {
  return (
    typeof options === "object" &&
    options !== null &&
    ("allow" in options || "deny" in options || "contracts" in options)
  );
}

function restyleLayoutBaseline(
  options: unknown,
): ((component: string) => RecordedReport["baselineRestylePolicy"]) | undefined {
  // Boundary: ESLint checked the options against the upstream Rule's schema before `create`.
  const config = options as { allow?: string[]; contracts?: { pattern: string }[] } | undefined;
  const baseline = config?.allow === undefined ? "default" : "configured";
  let patterns: RegExp[];
  try {
    patterns = (config?.contracts ?? []).map(({ pattern }) => new RegExp(pattern));
  } catch {
    return undefined;
  }
  return (component: string) =>
    patterns.some((pattern) => pattern.test(component)) ? undefined : baseline;
}
