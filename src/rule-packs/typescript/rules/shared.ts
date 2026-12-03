import { codeForRuleId, diagnosticForCode, type RuleContext } from "../../../core/index.js";
import { doctorInternalDiagnostics } from "../../../core/internal-diagnostic-handles.js";
import { diagnosticCodesByRuleId, diagnostics } from "../diagnostics.js";
import type {
  ArrowFunctionExpression,
  Function,
  TSModuleBlock,
  TSType,
  TSTypeParameter,
} from "oxc-parser";
import { isNodeOf, parentOf, type Node, type NodeOf } from "../../../core/ast.js";

export interface ScriptComment {
  type: "Line" | "Block";
  /** The text between the delimiters, such as ` note` for `// note`. */
  value: string;
  start: number;
  end: number;
}

const orderedComments = new WeakMap<ScriptComment[], ScriptComment[]>();

/** Comments of every script block in the file, in source order, at file offsets. */
export function scriptComments(ctx: RuleContext): ScriptComment[] {
  // Boundary: core types the script AST as a record; oxc puts its comments there.
  const comments = ctx.file.scriptAst?.comments as ScriptComment[] | undefined;
  if (!comments?.length) return [];
  const cached = orderedComments.get(comments);
  if (cached) return cached;
  let ordered = comments;
  for (let index = 1; index < comments.length; index++) {
    if (comments[index].start < comments[index - 1].start) {
      ordered = comments.toSorted((a, b) => a.start - b.start);
      break;
    }
  }
  orderedComments.set(comments, ordered);
  return ordered;
}

export function isTypeScriptSource(ctx: RuleContext): boolean {
  if (/\.(?:[cm]?ts|tsx)$/i.test(ctx.file.relativePath)) return true;
  if (!ctx.file.isVueSfc) return false;
  // Boundary: core types the SFC descriptor loosely.
  const descriptor = (ctx.sfc ?? ctx.file.sfc)?.descriptor as
    | { script?: { lang?: string }; scriptSetup?: { lang?: string } }
    | undefined;
  return [descriptor?.script, descriptor?.scriptSetup].some((block) =>
    /^(?:ts|tsx)$/i.test(block?.lang ?? ""),
  );
}

export function report(ctx: RuleContext, node: Node, ruleId: string, why: string, fix: string) {
  const code = codeForRuleId(diagnosticCodesByRuleId, ruleId);
  if (!code) throw doctorInternalDiagnostics.DOC0013({ ruleId });
  const diagnostic = diagnosticForCode(diagnostics, code);
  if (!diagnostic) throw doctorInternalDiagnostics.DOC0013({ ruleId, code });
  ctx.helpers.report(ctx, node, diagnostic({ why, fix }), {
    ruleId,
    severity: ctx.severity,
    category: ruleId.split("/")[1] ?? "types",
  });
}

export function isTypeAssertion(
  node: Node | null | undefined,
): node is NodeOf<"TSAsExpression" | "TSTypeAssertion"> {
  return node?.type === "TSAsExpression" || node?.type === "TSTypeAssertion";
}

export function isConstAssertion(node: NodeOf<"TSAsExpression" | "TSTypeAssertion">): boolean {
  const annotation = node.typeAnnotation;
  return (
    annotation.type === "TSTypeReference" &&
    annotation.typeName.type === "Identifier" &&
    annotation.typeName.name === "const"
  );
}

export function isOutermostTypeAssertion(node: Node): boolean {
  let current = node;
  let parent = parentOf(node);
  while (parent?.type === "ParenthesizedExpression" && parent.expression === current) {
    current = parent;
    parent = parentOf(parent);
  }
  return !isTypeAssertion(parent) || parent.expression !== current;
}

/**
 * Every type name `node` refers to, in type references and `typeof` queries. Walks every own
 * property, not only visitor keys, so names inside any annotation count.
 */
export function collectTypeIdentifiers(node: unknown, names = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return names;
  if (Array.isArray(node)) {
    for (const child of node) collectTypeIdentifiers(child, names);
    return names;
  }
  if (isNodeOf(node, "TSTypeReference") && node.typeName.type === "Identifier") {
    names.add(node.typeName.name);
  }
  if (isNodeOf(node, "Identifier") && parentOf(node)?.type === "TSTypeQuery") {
    names.add(node.name);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "__doctorParent" || key === "parent") continue;
    collectTypeIdentifiers(value, names);
  }
  return names;
}

export function parameterType(parameter: Node | null | undefined): TSType | null {
  switch (parameter?.type) {
    case "TSParameterProperty":
      return parameterType(parameter.parameter);
    case "RestElement":
      return parameter.typeAnnotation?.typeAnnotation ?? parameterType(parameter.argument);
    case "AssignmentPattern":
      // oxc puts the annotation of `a: T = x` on `a`.
      return parameterType(parameter.left);
    case "Identifier":
    case "ObjectPattern":
    case "ArrayPattern":
      return parameter.typeAnnotation?.typeAnnotation ?? null;
    default:
      return null;
  }
}

// oxc types every `Function` node, declarations and bodiless ones included, as one
// interface, so this is wider than the three types `isFunctionNode` accepts.
export type FunctionNode = Function | ArrowFunctionExpression;

export function isFunctionNode(node: Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** The name `import { a as b }` or `import { "a" as b }` imports. */
export function importedName(specifier: NodeOf<"ImportSpecifier">): string {
  const { imported } = specifier;
  return imported.type === "Literal" ? imported.value : imported.name;
}

/**
 * `namespace A.B {}` is collected as `namespace A { namespace B {} }`, so a namespace body may
 * be another namespace here, which the oxc types do not allow.
 */
export type Namespace = Omit<NodeOf<"TSModuleDeclaration">, "id" | "body"> & {
  id: Node;
  body: TSModuleBlock | Namespace | null;
};

/** The type parameters a declaration, signature or type introduces. */
export function typeParameters(node: Node): TSTypeParameter[] {
  const declaration: unknown = Reflect.get(node, "typeParameters");
  return isNodeOf(declaration, "TSTypeParameterDeclaration") ? declaration.params : [];
}
