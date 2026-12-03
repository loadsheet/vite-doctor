import type { Linter, SourceCode } from "eslint";
import { parse as parseCss, type Declaration } from "postcss";
import type { AnyNode } from "../../../core/rule-authoring.js";
import type { StyleCall } from "./nuxt-ui.js";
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
  defs: Array<{ type: string; node: AnyNode; parent?: AnyNode }>;
  scope: EslintScope;
};
type EslintScope = { type: string; set: Map<string, ScopeVariable>; upper: EslintScope | null };
type ScopeSource = {
  getScope(node: unknown): EslintScope;
  scopeManager: { globalScope: EslintScope & { childScopes: EslintScope[] } } | null;
};

type ReportDescriptor = {
  messageId?: string;
  data?: Record<string, unknown>;
  loc?: { start?: { line: number; column: number }; line?: number; column?: number };
  node?: {
    type: string;
    value?: unknown;
    quasis?: Array<{ value: { cooked?: string | null } }>;
    parent?: { type: string };
    loc?: { start: { line: number; column: number } };
  };
};

export function recordingReportData(plugin: ShadcnPlugin): ShadcnPlugin {
  const rules = Object.fromEntries(
    Object.entries(plugin.rules ?? {}).map(([name, rule]) => {
      const ruleId = `shadcn/${name}`;
      const create = (rule as { create(context: unknown): unknown }).create;
      return [
        name,
        {
          ...rule,
          create(context: {
            options: unknown[];
            report(descriptor: unknown): void;
            sourceCode: unknown;
          }) {
            const defaultArbitraryPolicy =
              name === "no-arbitrary-values" && !hasVocabularyPolicy(context.options[0]);
            const layoutBaseline =
              name === "no-restyle" ? restyleLayoutBaseline(context.options[0]) : undefined;
            const recording = Object.create(context, {
              report: {
                value(descriptor: ReportDescriptor) {
                  const start =
                    descriptor.loc?.start ??
                    (descriptor.loc?.line === undefined
                      ? descriptor.node?.loc?.start
                      : descriptor.loc);
                  if (reports && start) {
                    const key = reportKey(ruleId, start.line!, start.column! + 1);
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
                          ? svgPaintsOf(
                              descriptor.node,
                              (context.sourceCode as SourceCode).visitorKeys,
                            )
                          : undefined,
                      styleCall:
                        name === "no-inline-styles" && descriptor.messageId === "dynamicStyle"
                          ? styleCallOf(context.sourceCode as ScopeSource, descriptor.node)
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
            return create.call(rule, recording);
          },
        },
      ];
    }),
  );
  return { ...plugin, rules } as ShadcnPlugin;
}

function findVariable(scope: EslintScope | null, name: string): ScopeVariable | undefined {
  for (; scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable) return variable;
  }
}

/** The `const` call a dynamic style binding reads, such as `const { style } = useScrollShadow(el)`. */
function styleCallOf(source: ScopeSource, node: AnyNode): StyleCall | undefined {
  let property: string | undefined;
  let target = node;
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    node.object.type === "Identifier"
  ) {
    property = node.property.name;
    target = node.object;
  }
  if (target?.type !== "Identifier") return;
  const template = node.parent?.type === "VExpressionContainer" ? node.parent : undefined;
  if (
    template?.references.some(
      (reference: { id: AnyNode; variable: unknown }) =>
        reference.id === target && reference.variable,
    )
  )
    return;
  const global = source.scopeManager?.globalScope;
  // Vue template expressions are outside the script's scopes, so they read `<script setup>` bindings.
  const variable =
    findVariable(source.getScope(target), target.name) ??
    (template &&
      findVariable(
        global?.childScopes.find((scope) => scope.type === "module") ?? null,
        target.name,
      ));
  const [definition] = variable?.defs ?? [];
  if (variable?.defs.length !== 1 || definition?.type !== "Variable") return;
  if (definition.parent?.kind !== "const") return;
  const init =
    definition.node.init?.type === "AwaitExpression"
      ? definition.node.init.argument
      : definition.node.init;
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return;
  const id = definition.node.id;
  if (id.type === "ObjectPattern") {
    if (property) return;
    const entry = id.properties.find(
      (item: AnyNode) =>
        item.type === "Property" &&
        item.value.type === "Identifier" &&
        item.value.name === target.name,
    );
    if (!entry || entry.computed || entry.key.type !== "Identifier") return;
    property = entry.key.name;
  } else if (id.type !== "Identifier") return;
  const callee = findVariable(variable.scope, init.callee.name);
  if (!callee) return { callee: init.callee.name, property };
  const [imported] = callee.defs;
  if (callee.defs.length !== 1 || imported?.type !== "ImportBinding") return;
  if (imported.node.type !== "ImportSpecifier") return;
  return {
    callee: imported.node.imported.name ?? imported.node.imported.value,
    source: imported.parent?.source.value,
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

function stringValue(node: ReportDescriptor["node"]): string | undefined {
  if (typeof node?.value === "string") return node.value;
  return node?.quasis?.map(({ value }) => value.cooked ?? "").join(" ");
}

const themeVariable = /^var\(\s*--[\w-]+\s*\)$/i;

function isThemeVariableStyle(node: ReportDescriptor["node"], property: string): boolean {
  let text: string;
  if (node?.type === "TemplateLiteral") {
    const quasis = node.quasis?.map(({ value }) => value.cooked);
    if (quasis?.length === 2)
      return (
        /^var\(\s*$/i.test(quasis[0]?.trimStart() ?? "") &&
        /^\s*\)$/.test(quasis[1]?.trimEnd() ?? "")
      );
    if (quasis?.length !== 1 || typeof quasis[0] !== "string") return false;
    text = quasis[0];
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
    return declarations.length === 1 && themeVariable.test(declarations[0]!.value.trim());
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
