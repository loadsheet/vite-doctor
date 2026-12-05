import type { SFCDescriptor, SFCScriptBlock } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../core/index.js";
import { loadTypeScript, loadVueCompilerSfc } from "../../../../core/internal/lazy-parsers.js";
import { createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { camelize } from "../../../../core/internal/component-facts.js";

const RULE_ID = "vue/component/max-props";
const DEFAULT_MAX_PROPS = 12;

const COMPONENT_WRAPPERS = new Set(["defineComponent", "defineNuxtComponent"]);

// Babel's node types, derived from what compileScript hands back: @babel/types is not a direct dependency.
type Statement = NonNullable<SFCScriptBlock["scriptSetupAst"]>[number];
type VariableDeclaration = Extract<Statement, { type: "VariableDeclaration" }>;
type Expression = NonNullable<VariableDeclaration["declarations"][number]["init"]>;
type Call = Extract<Expression, { type: "CallExpression" }>;
type Argument = Call["arguments"][number];
type Identifier = Extract<Expression, { type: "Identifier" }>;
type MacroCall = Call & { callee: Identifier };
type ExportDefault = Extract<Statement, { type: "ExportDefaultDeclaration" }>;
type ObjectProperty = Extract<
  Extract<Expression, { type: "ObjectExpression" }>["properties"][number],
  { type: "ObjectProperty" }
>;

interface PropSurface {
  count: number;
  start: number;
  end: number;
}

let typeScriptRegistered = false;

export const maxProps = createRule({
  meta: {
    id: RULE_ID,
    title: "Review components with a large prop surface",
    category: "component",
    severity: "info",
    confidence: "proven",
    fixable: false,
    docsUrl: "https://github.com/vuejs-ai/skills/pull/54",
    requires: { sfc: true, script: true, vue: true },
  },
  create(ctx) {
    if (!ctx.file.isVueSfc) return;
    // The Rule API leaves the descriptor `unknown`; for a Vue SFC it is the parsed SFCDescriptor.
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const block = descriptor?.scriptSetup ?? descriptor?.script;
    if (!descriptor || !block || block.src) return;
    // A /* @vue-ignore */ type is left out of the props compileScript resolves, so the count would be low.
    if (block.content.includes("@vue-ignore")) return;

    const limit = maxPropsOption(ctx.options);
    const surface = descriptor.scriptSetup
      ? scriptSetupPropSurface(ctx, descriptor, descriptor.scriptSetup)
      : optionsPropSurface(block);
    if (!surface || surface.count <= limit) return;

    ctx.report(
      diagnostics.VUE0036({
        why: `This component declares ${surface.count} props, above the review threshold of ${limit}. A prop surface this large is a review signal, not a defect: it often means the component relays most props to one child, or owns more than one responsibility.`,
        fix: "Check whether most props are forwarded to a single child; if so, let parents use that child directly, or pass it through a slot. Otherwise split the component by responsibility, or move content-shaped props such as labels, icons and render variants into slots. Do not just group unrelated props into one object prop; that hides the same contract. Raise maxProps for this rule if the surface is intentional, such as a design-system primitive.",
      }),
      {
        ruleId: RULE_ID,
        severity: ctx.severity,
        category: "component",
        file: ctx.file.path,
        range: ctx.range(surface.start, surface.end),
      },
    );
  },
});

function maxPropsOption(options: unknown): number {
  const value =
    typeof options === "object" && options !== null && "maxProps" in options
      ? options.maxProps
      : undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : DEFAULT_MAX_PROPS;
}

/**
 * compileScript resolves defineProps types the way Vue builds them, including extended
 * interfaces and imported types, and throws when a type cannot be resolved.
 */
function scriptSetupPropSurface(
  ctx: RuleContext,
  descriptor: SFCDescriptor,
  setup: SFCScriptBlock,
): PropSurface | null {
  const sfc = loadVueCompilerSfc();
  if (!typeScriptRegistered) {
    sfc.registerTS(() => loadTypeScript());
    typeScriptRegistered = true;
  }
  let compiled: ReturnType<typeof sfc.compileScript>;
  try {
    compiled = sfc.compileScript(descriptor, {
      id: ctx.file.hash,
      isProd: false,
      fs: {
        fileExists: (file) => ctx.fs.stat(file)?.isFile() ?? false,
        readFile: (file) => ctx.fs.readText(file),
        realpath: (file) => ctx.fs.realpath(file) ?? file,
      },
    });
  } catch {
    // A type compileScript cannot resolve makes the prop count unknown, so the rule stays silent.
    return null;
  } finally {
    // compileScript caches type scopes by file name across runs; drop them so edits are seen.
    sfc.invalidateTypeCache(descriptor.filename);
  }
  for (const dep of compiled.deps ?? []) sfc.invalidateTypeCache(dep);

  const models = topLevelMacroCalls(compiled.scriptSetupAst, "defineModel");
  const macro = topLevelMacroCalls(compiled.scriptSetupAst, "defineProps").at(0) ?? models.at(0);
  if (!macro || runtimeDeclarationIsPartial(macro)) return null;

  const props = new Set(
    Object.entries(compiled.bindings ?? {})
      .filter(([, type]) => type === "props")
      .map(([name]) => camelize(name)),
  );
  // A local model ref can replace the prop's entry in compileScript's bindings. The modifiers
  // prop Vue adds for each model is not something the author wrote, so it is not counted.
  for (const model of models) {
    const name = modelPropName(model);
    props.add(camelize(name));
    props.delete(camelize(name === "modelValue" ? "modelModifiers" : `${name}Modifiers`));
  }
  return surfaceOf(props.size, setup.loc.start.offset, macro);
}

/** The reported range of `node`, offset to where its block starts in the file. */
function surfaceOf(
  count: number,
  offset: number,
  node: { start?: number | null; end?: number | null },
): PropSurface | null {
  const { start, end } = node;
  return typeof start === "number" && typeof end === "number"
    ? { count, start: offset + start, end: offset + end }
    : null;
}

function modelPropName(call: MacroCall): string {
  const name = unwrapBabelTs(call.arguments.at(0));
  if (name?.type === "StringLiteral") return name.value;
  if (name?.type === "TemplateLiteral" && name.expressions.length === 0)
    return name.quasis.at(0)?.value.cooked ?? "modelValue";
  return "modelValue";
}

/**
 * Strips TypeScript wrappers around a Babel `node`. Not core's `unwrapExpression`: that one reads
 * oxc nodes, and Babel produces no parentheses.
 */
function unwrapBabelTs<T extends Argument | null | undefined>(node: T): T | Expression {
  let current: T | Expression = node;
  while (current) {
    switch (current.type) {
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        current = current.expression;
        continue;
      default:
        return current;
    }
  }
  return current;
}

function isCallTo(node: Argument | null | undefined, name: string): node is MacroCall {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === name
  );
}

/** The `name` macro call an expression is, looking through `withDefaults(defineProps(...))`. */
function macroCall(expression: Argument | null | undefined, name: string): MacroCall | undefined {
  const call = unwrapBabelTs(expression);
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return undefined;
  const target =
    name === "defineProps" && call.callee.name === "withDefaults" ? call.arguments.at(0) : call;
  return isCallTo(target, name) ? target : undefined;
}

/** Return compiler-macro calls in the top-level declaration/expression forms Vue recognizes. */
function topLevelMacroCalls(body: readonly Statement[] | undefined, name: string): MacroCall[] {
  const calls: MacroCall[] = [];
  for (const statement of body ?? []) {
    const expressions =
      statement.type === "VariableDeclaration" && !statement.declare
        ? statement.declarations.map((declaration) => declaration.init)
        : statement.type === "ExpressionStatement"
          ? [statement.expression]
          : [];
    for (const expression of expressions) {
      const call = macroCall(expression, name);
      if (call) calls.push(call);
    }
  }
  return calls;
}

// compileScript counts only literal keys, so a spread or a shared runtime object would undercount.
function runtimeDeclarationIsPartial(call: MacroCall): boolean {
  if (call.callee.name !== "defineProps") return false;
  const declaration = call.arguments.at(0);
  return !!declaration && completeDeclarationSize(declaration) === undefined;
}

function optionsPropSurface(script: SFCScriptBlock): PropSurface | null {
  const exported = parseOptionsScript(script)?.body.find(
    (node): node is ExportDefault => node.type === "ExportDefaultDeclaration",
  )?.declaration;
  const options =
    exported?.type === "CallExpression" &&
    exported.callee.type === "Identifier" &&
    COMPONENT_WRAPPERS.has(exported.callee.name)
      ? exported.arguments.at(0)
      : exported;
  if (options?.type !== "ObjectExpression") return null;
  const props = options.properties.find(
    (property): property is ObjectProperty =>
      property.type === "ObjectProperty" &&
      !property.computed &&
      babelKeyName(property.key) === "props",
  );
  const count = props && completeDeclarationSize(props.value);
  return props && count !== undefined ? surfaceOf(count, script.loc.start.offset, props) : null;
}

// Not core `propertyKey`, which reads oxc nodes: Babel spells a string key `StringLiteral`.
function babelKeyName(key: ObjectProperty["key"]): string | undefined {
  if (key.type === "Identifier") return key.name;
  return key.type === "StringLiteral" ? key.value : undefined;
}

/** How many props a literal `props` array or object declares, or undefined when it is not fully literal. */
function completeDeclarationSize(node: ObjectProperty["value"] | Argument): number | undefined {
  if (node.type === "ArrayExpression") {
    return node.elements.every((element) => element?.type === "StringLiteral")
      ? node.elements.length
      : undefined;
  }
  if (node.type === "ObjectExpression") {
    return node.properties.every(
      (property) => property.type !== "SpreadElement" && !property.computed,
    )
      ? node.properties.length
      : undefined;
  }
  return undefined;
}

function parseOptionsScript(script: SFCScriptBlock) {
  const { babelParse } = loadVueCompilerSfc();
  const lang = script.lang ?? "js";
  try {
    return babelParse(script.content, {
      sourceType: "module",
      plugins: [
        // `as const` keeps the plugin names as the literals Babel's option type accepts.
        ...(lang === "ts" || lang === "tsx" ? (["typescript"] as const) : []),
        ...(lang === "jsx" || lang === "tsx" ? (["jsx"] as const) : []),
      ],
    }).program;
  } catch {
    // A script Babel cannot parse has no options to count; compileScript reports it elsewhere.
    return null;
  }
}
