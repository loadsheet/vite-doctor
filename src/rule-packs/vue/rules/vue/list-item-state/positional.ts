import type { StringLiteral } from "oxc-parser";
import {
  memberName,
  moduleExportName,
  scopeNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import type { RuleContext } from "../../../../../core/index.js";
import { isNuxtI18nImport } from "../i18n-imports.js";
import { indexedScript, vueApiCall, type IndexedScript } from "../vue-api.js";
import { declarationOf, unwrapTs } from "./nodes.js";

const COMPUTED: ReadonlySet<string> = new Set(["computed"]);

type MethodCall = NodeOf<"CallExpression"> & { callee: NodeOf<"MemberExpression"> };

interface PositionalBindings {
  /** Constants that hold an array no `v-for` can reorder. */
  arrays: Set<string>;
  /** Constants that hold a string cut into a fixed number of one-character slots. */
  characterSlots: Set<string>;
}

export function isIdentifierName(source: string): boolean {
  return /^[A-Za-z_$][\w$]*$/.test(source);
}

export function listSourceChecks(ctx: RuleContext) {
  let bindings: PositionalBindings | undefined;
  const getBindings = () => (bindings ??= collectPositionalBindings(ctx));
  return {
    isUnchanging(source: string, fromScript: boolean): boolean {
      return (
        /^\d+$/.test(source) ||
        /^(['"`]).*\1$/s.test(source) ||
        source.startsWith("[") ||
        (fromScript && isIdentifierName(source) && getBindings().arrays.has(source))
      );
    },
    hasCharacterSlots(source: string): boolean {
      return isIdentifierName(source) && getBindings().characterSlots.has(source);
    },
  };
}

function collectPositionalBindings(ctx: RuleContext): PositionalBindings {
  const arrays = new Set<string>();
  const characterSlots = new Set<string>();
  const script = indexedScript(ctx);
  if (!script) return { arrays, characterSlots };
  for (const statement of script.ast.body) {
    const declaration = declarationOf(statement);
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const init = unwrapTs(declarator.init);
      if (init?.type === "ArrayExpression") {
        arrays.add(declarator.id.name);
      } else if (init?.type === "CallExpression" && vueApiCall(script, init.callee, COMPUTED)) {
        const value = returnedExpression(init.arguments.at(0), 0);
        if (
          value?.type === "ArrayExpression" &&
          value.elements.every((item) => isFixedEntry(ctx, script, item))
        )
          arrays.add(declarator.id.name);
        else if (isCharacterSlots(script, value)) characterSlots.add(declarator.id.name);
      }
    }
  }
  return { arrays, characterSlots };
}

/** What a function with `arity` parameters returns, when its whole body is that one expression. */
function returnedExpression(
  input: Node | null | undefined,
  arity: number,
): Node | null | undefined {
  const fn = unwrapTs(input);
  if (
    (fn?.type !== "ArrowFunctionExpression" && fn?.type !== "FunctionExpression") ||
    fn.async ||
    fn.generator ||
    fn.params.length !== arity
  )
    return undefined;
  const body = fn.body;
  if (body?.type !== "BlockStatement") return unwrapTs(body);
  const statement = body.body.at(0);
  return body.body.length === 1 && statement?.type === "ReturnStatement"
    ? unwrapTs(statement.argument)
    : undefined;
}

function isStringLiteral(node: Node | null | undefined): node is StringLiteral {
  return node?.type === "Literal" && typeof node.value === "string";
}

/** Whether an array entry is the same on every render: a literal, or a translation of one. */
function isFixedEntry(
  ctx: RuleContext,
  script: IndexedScript,
  node: Node | null | undefined,
): boolean {
  const entry = unwrapTs(node);
  if (entry?.type === "Literal") return true;
  if (entry?.type === "ObjectExpression") {
    return entry.properties.every(
      (prop) =>
        prop.type === "Property" &&
        prop.kind === "init" &&
        !prop.computed &&
        isFixedEntry(ctx, script, prop.value),
    );
  }
  if (
    entry?.type !== "CallExpression" ||
    entry.callee.type !== "Identifier" ||
    entry.arguments.length !== 1 ||
    !isStringLiteral(entry.arguments.at(0))
  )
    return false;
  const translation = constDeclarator(script, entry.callee);
  const composer = unwrapTs(translation?.init);
  if (
    translation?.id.type !== "ObjectPattern" ||
    composer?.type !== "CallExpression" ||
    composer.callee.type !== "Identifier"
  )
    return false;
  const translate = entry.callee.name;
  return (
    isUseI18n(ctx, script, composer.callee) &&
    translation.id.properties.some(
      (prop) =>
        prop.type === "Property" &&
        !prop.computed &&
        prop.key.type === "Identifier" &&
        prop.key.name === "t" &&
        prop.value.type === "Identifier" &&
        prop.value.name === translate,
    )
  );
}

/** Whether `callee` is `useI18n` from vue-i18n or from Nuxt i18n through `#imports`. */
function isUseI18n(ctx: RuleContext, script: IndexedScript, callee: NodeOf<"Identifier">): boolean {
  const factory = script.references.get(callee)?.resolved;
  if (!factory) return callee.name === "useI18n";
  return factory.defs.some((definition) => {
    if (definition.type !== "ImportBinding") return false;
    const specifier = scopeNode(definition.node);
    const declaration = scopeNode(definition.parent);
    const imported =
      specifier.type === "ImportSpecifier" ? moduleExportName(specifier.imported) : undefined;
    const source = declaration.type === "ImportDeclaration" ? declaration.source.value : undefined;
    if (source === "vue-i18n") return imported === "useI18n";
    return source === "#imports" && !!imported && isNuxtI18nImport(ctx.project.nuxt, imported);
  });
}

function constDeclarator(
  script: IndexedScript,
  identifier: NodeOf<"Identifier">,
): NodeOf<"VariableDeclarator"> | undefined {
  const definition = script.references.get(identifier)?.resolved?.defs.at(0);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
  const declarator = scopeNode(definition.node);
  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

function methodCall(
  node: Node | null | undefined,
  name: string,
  arity: number,
): node is MethodCall {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    memberName(node.callee) === name &&
    node.arguments.length === arity
  );
}

/** `"abc".padEnd(n, " ").slice(0, n).split("")`, optionally normalized per character with `.map`. */
function isCharacterSlots(script: IndexedScript, input: Node | null | undefined): boolean {
  let value = input;
  if (methodCall(value, "map", 1)) {
    if (!isCharacterNormalization(value.arguments.at(0))) return false;
    value = unwrapTs(value.callee.object);
  }
  if (
    value?.type === "CallExpression" &&
    value.callee.type === "Identifier" &&
    !value.arguments.length
  ) {
    const helper = constDeclarator(script, value.callee);
    value = helper?.id.type === "Identifier" ? returnedExpression(helper.init, 0) : undefined;
  }
  if (!methodCall(value, "split", 1)) return false;
  const separator = value.arguments.at(0);
  if (!isStringLiteral(separator) || separator.value !== "") return false;
  const slice = unwrapTs(value.callee.object);
  if (!methodCall(slice, "slice", 2)) return false;
  const start = slice.arguments.at(0);
  if (start?.type !== "Literal" || start.value !== 0) return false;
  const pad = unwrapTs(slice.callee.object);
  if (!methodCall(pad, "padEnd", 2)) return false;
  const fill = pad.arguments.at(1);
  return (
    isStringLiteral(fill) &&
    fill.value.length === 1 &&
    sameSlotCount(script, pad.arguments.at(0), slice.arguments.at(1))
  );
}

/** Whether both sides are the same non-negative integer literal, or the same binding or its `.value`. */
function sameSlotCount(
  script: IndexedScript,
  left: Node | undefined,
  right: Node | undefined,
): boolean {
  if (left?.type === "Literal" && right?.type === "Literal") {
    return (
      typeof left.value === "number" &&
      Number.isInteger(left.value) &&
      left.value >= 0 &&
      left.value === right.value
    );
  }
  let leftSide = left;
  let rightSide = right;
  if (
    left?.type === "MemberExpression" &&
    right?.type === "MemberExpression" &&
    memberName(left) === "value" &&
    memberName(right) === "value"
  ) {
    leftSide = left.object;
    rightSide = right.object;
  }
  if (leftSide?.type !== "Identifier" || rightSide?.type !== "Identifier") return false;
  const binding = script.references.get(leftSide)?.resolved;
  return !!binding && binding === script.references.get(rightSide)?.resolved;
}

/** `(char) => char`, or a ternary that swaps `char` for a string literal. */
function isCharacterNormalization(fn: Node | null | undefined): boolean {
  const callable = unwrapTs(fn);
  if (callable?.type !== "ArrowFunctionExpression" && callable?.type !== "FunctionExpression")
    return false;
  const char = callable.params.at(0);
  if (char?.type !== "Identifier") return false;
  const value = returnedExpression(fn, 1);
  const isChar = (node: Node | null | undefined) =>
    node?.type === "Identifier" && node.name === char.name;
  if (isChar(value)) return true;
  if (value?.type !== "ConditionalExpression") return false;
  const { test, consequent, alternate } = value;
  return (
    test.type === "BinaryExpression" &&
    (test.operator === "===" || test.operator === "!==") &&
    ((isChar(test.left) && isStringLiteral(test.right)) ||
      (isChar(test.right) && isStringLiteral(test.left))) &&
    ((isChar(consequent) && isStringLiteral(alternate)) ||
      (isChar(alternate) && isStringLiteral(consequent)))
  );
}
