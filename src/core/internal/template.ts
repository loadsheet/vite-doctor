import { DecodingMode, EntityDecoder, htmlDecodeTree } from "entities/decode";
import type {
  ScriptAstNode,
  ScriptAstNodeOf,
  TemplateAstNode,
  TemplateAttributeNode,
  TemplateCommentNode,
  TemplateDirectiveNode,
  TemplateElementNode,
  TemplateExpressionNode,
  TemplateInterpolationNode,
  TemplateNodeKind,
  TemplateParentNode,
  TemplateRootNode,
  TemplateTextNode,
  TemplateVisitor,
} from "../primitives.js";
import { parseScriptSync } from "./script.js";
import { getNodeVisitorKeys } from "./visitor-keys.js";

export const TemplateNodeType = {
  ROOT: 0,
  ELEMENT: 1,
  TEXT: 2,
  COMMENT: 3,
  SIMPLE_EXPRESSION: 4,
  INTERPOLATION: 5,
  ATTRIBUTE: 6,
  DIRECTIVE: 7,
} as const;

/** Options for every SFC parse, so the AST does not depend on NODE_ENV. */
export const SFC_TEMPLATE_PARSE_OPTIONS = { comments: true } as const;

const KIND_BY_TYPE: Record<number, TemplateNodeKind> = {
  0: "root",
  1: "element",
  2: "text",
  3: "comment",
  5: "interpolation",
  6: "attribute",
  7: "directive",
};

/** Every template node kind the walker dispatches to Rule `template` visitors. */
export const templateNodeKinds: ReadonlySet<string> = new Set(Object.values(KIND_BY_TYPE));

type TemplateHandler = (node: TemplateAstNode, parent: TemplateParentNode | undefined) => void;
type TemplateHandlerTable = Partial<Record<string, TemplateHandler[]>>;

export function templateAstFromDescriptor(descriptor: unknown): TemplateRootNode | null {
  const template = (descriptor as { template?: { ast?: unknown; lang?: string } | null })?.template;
  if (!template?.ast) return null;
  if (template.lang && template.lang !== "html") return null;
  return template.ast as TemplateRootNode;
}

export function dispatchTemplate(root: TemplateRootNode, visitors: readonly TemplateVisitor[]) {
  const table: TemplateHandlerTable = {};
  for (const visitor of visitors) {
    for (const key in visitor) {
      const handler = (visitor as Record<string, unknown>)[key];
      if (typeof handler !== "function") continue;
      const bound: TemplateHandler = (node, parent) => handler.call(visitor, node, parent);
      (table[key] ??= []).push(bound);
    }
  }
  const nodes: Array<[TemplateAstNode, TemplateParentNode | undefined, string]> = [];
  const ends: number[] = [];
  collectTemplateNodes(root, undefined, nodes, ends);
  const open: number[] = [];
  for (let index = 0; index < nodes.length; index++) {
    while (open.length > 0 && ends[open.at(-1)!]! <= index) runExit(open.pop()!);
    const [node, parent, kind] = nodes[index]!;
    const handlers = table[kind];
    if (handlers) for (const handler of handlers) handler(node, parent);
    open.push(index);
  }
  while (open.length > 0) runExit(open.pop()!);

  function runExit(index: number) {
    const [node, parent, kind] = nodes[index]!;
    const handlers = table[`${kind}:exit`];
    if (handlers) for (const handler of handlers) handler(node, parent);
  }
}

function collectTemplateNodes(
  node: TemplateAstNode,
  parent: TemplateParentNode | undefined,
  nodes: Array<[TemplateAstNode, TemplateParentNode | undefined, string]>,
  ends: number[],
) {
  const kind = KIND_BY_TYPE[node.type];
  if (!kind) return;
  const index = nodes.push([node, parent, kind]) - 1;
  if (node.type === TemplateNodeType.ELEMENT) {
    for (const prop of node.props) collectTemplateNodes(prop, node, nodes, ends);
  }
  if (node.type === TemplateNodeType.ROOT || node.type === TemplateNodeType.ELEMENT) {
    for (const child of node.children) collectTemplateNodes(child, node, nodes, ends);
  }
  ends[index] = nodes.length;
}

export function walkTemplate(
  node: TemplateAstNode,
  visit: (node: TemplateAstNode, parent: TemplateParentNode | undefined) => void,
  parent?: TemplateParentNode,
) {
  visit(node, parent);
  if (node.type === TemplateNodeType.ELEMENT) {
    for (const prop of node.props) walkTemplate(prop, visit, node);
  }
  if (node.type === TemplateNodeType.ROOT || node.type === TemplateNodeType.ELEMENT) {
    for (const child of node.children) walkTemplate(child, visit, node);
  }
}

/** A node a template renders at its root, grouped the way Vue's compiler groups it. */
export type TemplateRoot =
  | { type: "comment"; node: TemplateCommentNode }
  | { type: "text"; node: TemplateTextNode | TemplateInterpolationNode }
  /** One element, or every branch of a `v-if`/`v-else-if`/`v-else` chain in source order. */
  | { type: "element"; branches: TemplateElementNode[] };

/**
 * The template's root nodes as compiler-core groups them. Whitespace-only text is dropped, and
 * `processIf` removes each `v-else-if`/`v-else` sibling into the preceding `v-if` node, so a
 * chain is one root. Comments between branches move into the next branch, so they are not roots.
 * Other comments stay: development builds keep them and production builds strip them, so whether
 * they count is up to the caller.
 */
export function templateRoots(root: TemplateRootNode): TemplateRoot[] {
  const roots: TemplateRoot[] = [];
  let pendingComments = 0;
  for (const child of root.children) {
    if (child.type === TemplateNodeType.TEXT && /^[\t\r\n\f ]*$/.test(child.content)) continue;
    if (child.type === TemplateNodeType.COMMENT) {
      roots.push({ type: "comment", node: child });
      pendingComments++;
      continue;
    }
    if (child.type !== TemplateNodeType.ELEMENT) {
      roots.push({ type: "text", node: child });
      pendingComments = 0;
      continue;
    }
    const chained = findTemplateDirective(child, "else-if") || findTemplateDirective(child, "else");
    const previous = roots.at(-1 - pendingComments);
    if (chained && previous?.type === "element") {
      roots.splice(roots.length - pendingComments, pendingComments);
      previous.branches.push(child);
    } else roots.push({ type: "element", branches: [child] });
    pendingComments = 0;
  }
  return roots;
}

/** The SFC offset just past the element's start tag, `>` or `/>` included. */
export function startTagEnd(element: TemplateElementNode, source: string): number {
  let from = element.loc.start.offset + 1 + element.tag.length;
  for (const prop of element.props) from = Math.max(from, prop.loc.end.offset);
  const close = source.indexOf(">", from);
  return close === -1 || close > element.loc.end.offset ? element.loc.end.offset : close + 1;
}

const parsedExpressions = new WeakMap<TemplateExpressionNode, ScriptAstNode | null>();

/**
 * compiler-sfc parses template expressions with Babel and records how: `ast` is `undefined` for
 * a whole `v-for`, a Program for multi-statement `v-on` handlers, an arrow function at offset 0
 * for `v-slot` and `v-for` aliases, and `false` when the expression is invalid.
 */
export function parseTemplateExpression(expression: TemplateExpressionNode): ScriptAstNode | null {
  const cached = parsedExpressions.get(expression);
  if (cached !== undefined) return cached;
  const parsed = parseExpression(expression);
  parsedExpressions.set(expression, parsed);
  return parsed;
}

function parseExpression(expression: TemplateExpressionNode): ScriptAstNode | null {
  if (expression.isStatic || !expression.content.trim()) return null;
  const babel = (expression as { ast?: unknown }).ast as
    | { type?: string; start?: number }
    | null
    | false
    | undefined;
  if (babel === undefined || babel === false) return null;
  if (babel && (babel.type === "Program" || babel.start === 0)) return null;
  const { content } = expression;
  const fileOffset = contentFileOffsets(expression);
  try {
    const result = parseScriptSync("template-expression.ts", `(${content})`, {
      lang: "ts",
      sourceType: "module",
      preserveParens: false,
    });
    if (result.errors.some((error) => error.severity === "Error")) return null;
    const statement = result.program.body[0];
    if (result.program.body.length !== 1 || statement?.type !== "ExpressionStatement") return null;
    const root = statement.expression as unknown as ScriptAstNode;
    shiftAndLink(root as unknown as Record<string, unknown>, undefined, (offset) =>
      fileOffset(offset - 1),
    );
    return root;
  } catch {
    return null;
  }
}

/** The parameter pattern of a `v-slot` or `v-for` alias, which Vue leaves unparsed. */
export function parseTemplateParameter(expression: TemplateExpressionNode): ScriptAstNode | null {
  const arrow = templateParameterArrow(expression);
  return arrow?.params.length === 1 ? arrow.params[0]! : null;
}

type ParameterArrow = ScriptAstNodeOf<"ArrowFunctionExpression">;

const parameterArrows = new WeakMap<TemplateExpressionNode, ParameterArrow | null>();

function templateParameterArrow(expression: TemplateExpressionNode): ParameterArrow | null {
  const cached = parameterArrows.get(expression);
  if (cached !== undefined) return cached;
  const arrow = parseParameterArrow(expression);
  parameterArrows.set(expression, arrow);
  return arrow;
}

function parseParameterArrow(expression: TemplateExpressionNode): ParameterArrow | null {
  if (expression.isStatic || !expression.content.trim()) return null;
  try {
    const result = parseScriptSync("template-parameter.ts", `(${expression.content}) => 0`, {
      lang: "ts",
      sourceType: "module",
    });
    if (result.errors.some((error) => error.severity === "Error")) return null;
    const statement = result.program.body[0];
    const fn = statement?.type === "ExpressionStatement" ? statement.expression : null;
    if (fn?.type !== "ArrowFunctionExpression") return null;
    const fileOffset = contentFileOffsets(expression);
    shiftAndLink(fn as unknown as Record<string, unknown>, undefined, (offset) =>
      fileOffset(offset - 1),
    );
    return fn;
  } catch {
    return null;
  }
}

/** Inline event handlers may be a statement list instead of an expression. */
export function parseTemplateHandler(
  expression: TemplateExpressionNode,
): { ast: ScriptAstNode; statementBody?: ScriptAstNode } | null {
  if ((expression as { ast?: { type?: string } }).ast?.type !== "Program") {
    const ast = parseTemplateExpression(expression);
    return ast && { ast };
  }
  const prefix = "($event) => {\n";
  const { content } = expression;
  const fileOffset = contentFileOffsets(expression);
  try {
    const result = parseScriptSync("template-handler.ts", `${prefix}${content}\n}`, {
      lang: "ts",
      sourceType: "module",
    });
    if (result.errors.some((error) => error.severity === "Error")) return null;
    const statement = result.program.body[0];
    const root = statement?.type === "ExpressionStatement" ? statement.expression : undefined;
    if (root?.type !== "ArrowFunctionExpression" || root.body.type !== "BlockStatement")
      return null;
    shiftAndLink(root as unknown as Record<string, unknown>, undefined, (offset) =>
      fileOffset(offset - prefix.length),
    );
    return {
      ast: root as unknown as ScriptAstNode,
      statementBody: root.body as unknown as ScriptAstNode,
    };
  } catch {
    return null;
  }
}

/**
 * Maps an offset in `expression.content` to its offset in the file. Vue decodes HTML entities in
 * attribute values, so `a &amp;&amp; b` arrives as `a && b` and offsets past an entity shift.
 */
function contentFileOffsets(expression: TemplateExpressionNode): (offset: number) => number {
  const forOffset = forExpressionOffsets.get(expression);
  if (forOffset) return forOffset;
  const { content, loc } = expression;
  const raw = loc.source;
  if (raw === content) return (offset) => loc.start.offset + offset;
  const decoded = raw.includes("&")
    ? (decodedOffsets(raw, content, DecodingMode.Attribute) ??
      decodedOffsets(raw, content, DecodingMode.Legacy))
    : undefined;
  if (!decoded) return (offset) => loc.start.offset + Math.max(raw.indexOf(content), 0) + offset;
  return (offset) =>
    offset < 0
      ? loc.start.offset + decoded[0]! + offset
      : offset > content.length
        ? loc.start.offset + decoded[content.length]! + offset - content.length
        : loc.start.offset + decoded[offset]!;
}

/** The decoded expression text between two file offsets of nodes parsed from `expression`. */
export function templateExpressionText(
  expression: TemplateExpressionNode,
  start: number,
  end: number,
): string {
  const fileOffset = contentFileOffsets(expression);
  let from = 0;
  while (from < expression.content.length && fileOffset(from) < start) from++;
  let to = from;
  while (to < expression.content.length && fileOffset(to) < end) to++;
  return expression.content.slice(from, to);
}

/** For each offset in `content`, the offset in `raw` it was decoded from. */
function decodedOffsets(raw: string, content: string, mode: DecodingMode): number[] | undefined {
  const offsets: number[] = [];
  let decoded = "";
  const decoder = new EntityDecoder(htmlDecodeTree, (codePoint) => {
    decoded += String.fromCodePoint(codePoint);
  });
  let start = 0;
  for (let offset = 0; offset < raw.length;) {
    let consumed = 0;
    decoded = "";
    if (raw[offset] === "&") {
      decoder.startEntity(mode);
      consumed = decoder.write(raw, offset + 1);
      if (consumed === -1) consumed = decoder.end();
    }
    if (!consumed) {
      consumed = 1;
      decoded = raw[offset]!;
    }
    if (!content.startsWith(decoded, start)) return undefined;
    for (let end = start + decoded.length; start < end; start++) offsets[start] = offset;
    offset += consumed;
  }
  if (start !== content.length) return undefined;
  offsets[start] = raw.length;
  return offsets;
}

const forExpressionOffsets = new WeakMap<TemplateExpressionNode, (offset: number) => number>();
const mappedForExpressions = new WeakMap<TemplateExpressionNode, TemplateExpressionNode>();

/** Vue adds decoded child indices to the raw attribute start when constructing `v-for` locations. */
function mapForExpression(expression: TemplateExpressionNode, whole: TemplateExpressionNode) {
  if (whole.content === whole.loc.source) return expression;
  const cached = mappedForExpressions.get(expression);
  if (cached) return cached;
  const start = expression.loc.start.offset - whole.loc.start.offset;
  const fileOffset = contentFileOffsets(whole);
  const mapped = { ...expression };
  forExpressionOffsets.set(mapped, (offset) => fileOffset(start + offset));
  mappedForExpressions.set(expression, mapped);
  return mapped;
}

function shiftAndLink(
  node: Record<string, unknown>,
  parent: unknown,
  fileOffset: (offset: number) => number,
) {
  if (typeof node.start === "number") node.start = fileOffset(node.start);
  if (typeof node.end === "number") node.end = fileOffset(node.end);
  if (parent) {
    Object.defineProperty(node, "__doctorParent", {
      value: parent,
      configurable: true,
      enumerable: false,
    });
  }
  for (const key of getNodeVisitorKeys(node as { type?: string } & Record<string, unknown>)) {
    const value = node[key];
    if (Array.isArray(value)) {
      for (const child of value)
        if (child && typeof child === "object" && typeof child.type === "string")
          shiftAndLink(child, node, fileOffset);
    } else if (value && typeof value === "object" && typeof (value as any).type === "string") {
      shiftAndLink(value as Record<string, unknown>, node, fileOffset);
    }
  }
}

export function findTemplateAttribute(
  element: TemplateElementNode,
  name: string,
): TemplateAttributeNode | undefined {
  for (const prop of element.props)
    if (prop.type === TemplateNodeType.ATTRIBUTE && prop.name === name) return prop;
  return undefined;
}

/** A directive by name, and by static argument when `argument` is given. */
export function findTemplateDirective(
  element: TemplateElementNode,
  name: string,
  argument?: string,
): TemplateDirectiveNode | undefined {
  for (const prop of element.props) {
    if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name !== name) continue;
    if (argument === undefined || (prop.arg?.isStatic && prop.arg.content === argument))
      return prop;
  }
  return undefined;
}

const directiveBindings = new WeakMap<TemplateDirectiveNode, string[]>();

/** Names a `v-for` or `v-slot` directive binds for its element and that element's children. */
export function templateDirectiveBindings(directive: TemplateDirectiveNode): string[] {
  const cached = directiveBindings.get(directive);
  if (cached) return cached;
  const names = new Set<string>();
  for (const arrow of directiveParameterArrows(directive))
    for (const pattern of arrow.params) collectPatternNames(pattern, names);
  const bindings = [...names];
  directiveBindings.set(directive, bindings);
  return bindings;
}

function* directiveParameterArrows(directive: TemplateDirectiveNode) {
  const { exp, forParseResult } = directive;
  if (!exp) return;
  if (directive.name === "for" && forParseResult) {
    for (const alias of [forParseResult.value, forParseResult.key, forParseResult.index]) {
      const arrow = alias && templateParameterArrow(mapForExpression(alias, exp));
      if (arrow) yield arrow;
    }
  } else if (directive.name === "slot") {
    const arrow = templateParameterArrow(exp);
    if (arrow) yield arrow;
  }
}

export interface TemplateExpressionReference {
  id: ScriptAstNode & { type: "Identifier"; name: string };
  /** `w` for a plain assignment target, `rw` for compound assignments and updates. */
  mode: "r" | "w" | "rw";
  inBindingDefault?: true;
}

/** Identifiers in a parsed template expression that refer to names declared outside it. */
export function templateExpressionReferences(
  expression: ScriptAstNode,
): TemplateExpressionReference[] {
  const references: TemplateExpressionReference[] = [];
  visitReferences(expression as AnyEstree, [], references);
  return references;
}

type AnyEstree = Record<string, any> & { type: string };

const TS_VALUE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);
const TYPE_KEYS = new Set(["typeAnnotation", "typeArguments", "typeParameters", "returnType"]);

function visitReferences(
  node: AnyEstree | null | undefined,
  scopes: Set<string>[],
  references: TemplateExpressionReference[],
  mode: TemplateExpressionReference["mode"] = "r",
) {
  if (!node || typeof node.type !== "string") return;
  switch (node.type) {
    case "Identifier":
      if (!scopes.some((scope) => scope.has(node.name)))
        references.push({ id: node as TemplateExpressionReference["id"], mode });
      return;
    case "MemberExpression":
      visitReferences(node.object, scopes, references);
      if (node.computed) visitReferences(node.property, scopes, references);
      return;
    case "Property":
      if (node.computed) visitReferences(node.key, scopes, references);
      visitReferences(node.value, scopes, references);
      return;
    case "AssignmentExpression":
      visitTarget(node.left, scopes, references, node.operator === "=" ? "w" : "rw");
      visitReferences(node.right, scopes, references);
      return;
    case "UpdateExpression":
      visitTarget(node.argument, scopes, references, "rw");
      return;
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration": {
      const scope = new Set<string>();
      if (node.id?.name) scope.add(node.id.name);
      for (const param of node.params ?? []) collectPatternNames(param, scope);
      const inner = [...scopes, scope];
      for (const param of node.params ?? []) visitPatternReferences(param, inner, references);
      collectDeclaredNames(node.body, scope);
      visitReferences(node.body, inner, references);
      return;
    }
    case "ClassExpression":
    case "ClassDeclaration": {
      const inner = node.id?.name ? [...scopes, new Set([node.id.name])] : scopes;
      visitReferences(node.superClass, inner, references);
      visitReferences(node.body, inner, references);
      return;
    }
    case "MethodDefinition":
    case "PropertyDefinition":
      if (node.computed) visitReferences(node.key, scopes, references);
      visitReferences(node.value, scopes, references);
      return;
    case "CatchClause": {
      const scope = new Set<string>();
      if (node.param) collectPatternNames(node.param, scope);
      const inner = [...scopes, scope];
      visitPatternReferences(node.param, inner, references);
      visitReferences(node.body, inner, references);
      return;
    }
    case "StaticBlock":
    case "BlockStatement": {
      const scope = new Set<string>();
      if (node.type === "StaticBlock")
        for (const statement of node.body) collectDeclaredNames(statement, scope);
      for (const statement of node.body ?? []) collectLexicalNames(statement, scope);
      visitReferencesChildren(node, [...scopes, scope], references);
      return;
    }
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement": {
      const scope = new Set<string>();
      collectLexicalNames(node.init ?? node.left, scope);
      visitReferencesChildren(node, [...scopes, scope], references);
      return;
    }
    case "SwitchStatement": {
      visitReferences(node.discriminant, scopes, references);
      const scope = new Set<string>();
      for (const branch of node.cases)
        for (const statement of branch.consequent) collectLexicalNames(statement, scope);
      for (const branch of node.cases) visitReferences(branch, [...scopes, scope], references);
      return;
    }
    case "VariableDeclarator":
      visitPatternReferences(node.id, scopes, references);
      visitReferences(node.init, scopes, references);
      return;
    case "LabeledStatement":
      visitReferences(node.body, scopes, references);
      return;
    case "BreakStatement":
    case "ContinueStatement":
    case "MetaProperty":
      return;
  }
  if (node.type.startsWith("TS") && !TS_VALUE_WRAPPERS.has(node.type)) return;
  for (const key of getNodeVisitorKeys(node)) {
    if (TYPE_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) visitReferences(child, scopes, references);
    else visitReferences(value, scopes, references);
  }
}

function visitTarget(
  target: AnyEstree | null | undefined,
  scopes: Set<string>[],
  references: TemplateExpressionReference[],
  mode: TemplateExpressionReference["mode"],
) {
  if (!target) return;
  switch (target.type) {
    case "Identifier":
      visitReferences(target, scopes, references, mode);
      return;
    case "ObjectPattern":
      for (const property of target.properties ?? []) {
        if (property.type === "RestElement")
          visitTarget(property.argument, scopes, references, "w");
        else {
          if (property.computed) visitReferences(property.key, scopes, references);
          visitTarget(property.value, scopes, references, "w");
        }
      }
      return;
    case "ArrayPattern":
      for (const element of target.elements ?? []) visitTarget(element, scopes, references, "w");
      return;
    case "RestElement":
      visitTarget(target.argument, scopes, references, "w");
      return;
    case "AssignmentPattern":
      visitTarget(target.left, scopes, references, "w");
      visitReferences(target.right, scopes, references);
      return;
    default:
      visitReferences(target, scopes, references);
  }
}

function visitPatternReferences(
  pattern: AnyEstree | null | undefined,
  scopes: Set<string>[],
  references: TemplateExpressionReference[],
) {
  if (!pattern) return;
  if (pattern.type === "AssignmentPattern") {
    visitPatternReferences(pattern.left, scopes, references);
    const start = references.length;
    visitReferences(pattern.right, scopes, references);
    for (let index = start; index < references.length; index++)
      references[index]!.inBindingDefault = true;
  } else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties ?? []) {
      if (property.type === "RestElement") continue;
      if (property.computed) visitReferences(property.key, scopes, references);
      visitPatternReferences(property.value, scopes, references);
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements ?? [])
      visitPatternReferences(element, scopes, references);
  } else if (pattern.type === "RestElement") {
    visitPatternReferences(pattern.argument, scopes, references);
  }
}

function collectPatternNames(pattern: AnyEstree | null | undefined, names: Set<string>) {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name);
      return;
    case "AssignmentPattern":
      collectPatternNames(pattern.left, names);
      return;
    case "RestElement":
      collectPatternNames(pattern.argument, names);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties ?? [])
        collectPatternNames(
          property.type === "RestElement" ? property.argument : property.value,
          names,
        );
      return;
    case "ArrayPattern":
      for (const element of pattern.elements ?? []) collectPatternNames(element, names);
      return;
    case "TSParameterProperty":
      collectPatternNames(pattern.parameter, names);
  }
}

function collectLexicalNames(node: AnyEstree | null | undefined, scope: Set<string>) {
  if (node?.type === "VariableDeclaration" && node.kind !== "var")
    for (const declaration of node.declarations ?? []) collectPatternNames(declaration.id, scope);
  if ((node?.type === "FunctionDeclaration" || node?.type === "ClassDeclaration") && node.id?.name)
    scope.add(node.id.name);
}

function collectDeclaredNames(node: AnyEstree | null | undefined, scope: Set<string>) {
  if (!node || typeof node.type !== "string") return;
  if (node.type === "VariableDeclaration" && node.kind === "var")
    for (const declaration of node.declarations ?? []) collectPatternNames(declaration.id, scope);
  if (
    [
      "FunctionDeclaration",
      "ClassDeclaration",
      "ArrowFunctionExpression",
      "FunctionExpression",
      "ClassExpression",
      "StaticBlock",
    ].includes(node.type)
  )
    return;
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) collectDeclaredNames(child, scope);
    else if (value && typeof value === "object") collectDeclaredNames(value, scope);
  }
}

function visitReferencesChildren(
  node: AnyEstree,
  scopes: Set<string>[],
  references: TemplateExpressionReference[],
) {
  for (const key of getNodeVisitorKeys(node)) {
    if (TYPE_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) visitReferences(child, scopes, references);
    else visitReferences(value, scopes, references);
  }
}

export type TemplateExpressionMode = "render" | "handler" | "model" | "parameter";
export type TemplateExpressionVisitor = (
  ast: ScriptAstNode,
  locals: ReadonlySet<string>,
  mode: TemplateExpressionMode,
  event?: string,
  statementBody?: ScriptAstNode,
) => void;

/**
 * Visits every parsed template expression with the `v-for` and `v-slot` locals in scope there and
 * how it runs: while rendering, as an event handler, as a `v-model` target, or in a binding pattern.
 */
export function walkTemplateExpressions(
  root: TemplateRootNode | null | undefined,
  visit: TemplateExpressionVisitor,
  parseExpression = parseTemplateExpression,
) {
  if (!root) return;
  const empty = new Set<string>();
  const scopes = new WeakMap<
    object,
    { outer: Set<string>; loop: Set<string>; body: Set<string> }
  >();
  function collect(
    expression: TemplateExpressionNode | undefined,
    locals: Set<string>,
    mode: TemplateExpressionMode = "render",
    event?: string,
  ) {
    if (!expression) return;
    const handler = mode === "handler" ? parseTemplateHandler(expression) : undefined;
    const ast = mode === "handler" ? handler?.ast : parseExpression(expression);
    if (ast) visit(ast, locals, mode, event, handler?.statementBody);
  }
  walkTemplate(root, (node, parent) => {
    const scope = parent && scopes.get(parent);
    const inherited = scope?.body ?? empty;
    if (node.type === TemplateNodeType.ELEMENT) {
      let loop = inherited;
      let slotBindings: string[] = [];
      for (const prop of node.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE) continue;
        if (prop.name === "for") loop = new Set([...loop, ...templateDirectiveBindings(prop)]);
        if (prop.name === "slot") slotBindings = templateDirectiveBindings(prop);
      }
      const body = slotBindings.length ? new Set([...loop, ...slotBindings]) : loop;
      scopes.set(node, { outer: inherited, loop, body });
    }
    if (node.type === TemplateNodeType.INTERPOLATION) collect(node.content, inherited);
    if (node.type !== TemplateNodeType.DIRECTIVE) return;
    const outer = scope?.outer ?? empty;
    const loop = scope?.loop ?? empty;
    if (node.arg && !node.arg.isStatic) collect(node.arg, loop);
    if (node.name === "for") {
      if (node.exp && node.forParseResult)
        collect(mapForExpression(node.forParseResult.source, node.exp), outer);
      for (const arrow of directiveParameterArrows(node)) visit(arrow, loop, "parameter");
    } else if (node.name === "slot") {
      for (const arrow of directiveParameterArrows(node)) visit(arrow, loop, "parameter");
    } else if (node.name === "if" || node.name === "else-if") collect(node.exp, outer);
    else if (node.name === "on")
      collect(node.exp, loop, "handler", node.arg?.isStatic ? node.arg.content : undefined);
    else if (node.name === "model") collect(node.exp, loop, "model");
    else collect(node.exp, loop);
  });
}
