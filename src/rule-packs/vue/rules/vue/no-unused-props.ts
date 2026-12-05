import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";
import type {
  DoctorRule,
  RuleContext,
  TemplateChildNode,
  TemplateElementNode,
} from "../../../../core/index.js";
import { findTemplateDirective, TemplateNodeType } from "../../../../core/rule-authoring.js";
import { camelize } from "../../../../core/internal/component-facts.js";
import {
  moduleExportName,
  propertyName,
  unwrapExpression,
  walk,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../core/ast.js";
import { createEslintVueRule, createRule } from "./shared.js";

const RULE_ID = "vue/props/no-unused-props";
const NON_INHERITING_ROOT_TAGS = new Set(["Teleport", "teleport", "Suspense", "suspense"]);

const PROPS_HELPERS_ESLINT_FOLLOWS = new Set(["toRefs", "toRef"]);

export const noUnusedProps = withCompleteReferences(
  createEslintVueRule({
    doctorId: RULE_ID,
    eslintId: "vue/no-unused-properties",
    eslintOptions: () => ({ groups: ["props"] }),
    templateReferences: true,
    keepMessage: (message, ctx) => {
      const name = /^'([^']+)'/.exec(message.message)?.[1];
      return !name || !propsKeptOffRoot(ctx).has(name);
    },
    meta: {
      id: RULE_ID,
      title: "Remove props the component never reads",
      category: "props",
      severity: "warn",
      confidence: "heuristic-high",
      fixable: false,
      docsUrl: "https://eslint.vuejs.org/rules/no-unused-properties.html",
      requires: { sfc: true, vue: true },
    },
  }),
);

/**
 * eslint-plugin-vue only sees reads it can follow. It treats the props object passed to an
 * unknown function, such as useVModel(props) or reactiveOmit(props, 'class'), as reading
 * nothing, and it cannot read src or Pug templates. Those files are skipped.
 */
function withCompleteReferences(rule: DoctorRule): DoctorRule {
  return createRule({
    meta: rule.meta,
    create(ctx) {
      if (rendersMarkdown(ctx.file.relativePath)) return;
      // Boundary: the SFC handle types its descriptor `unknown`; it is the compiler-sfc descriptor.
      const template = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.template;
      if (template && (template.src || (template.lang && template.lang !== "html"))) return;
      const propsNames = propsObjectNames(ctx);
      if (propsNames === null) return;
      if (templateUsesWholeProps(template?.content ?? "", propsNames)) return;
      return rule.create(ctx);
    },
  });
}

function mergedProgram(ctx: RuleContext): Program | undefined {
  return ctx.file.sfc?.getScriptAst("merged") ?? undefined;
}

/** Names bound to the whole props object, or `null` when one escapes to code eslint cannot follow. */
function propsObjectNames(ctx: RuleContext): Set<string> | null {
  const program = mergedProgram(ctx);
  if (!program) return new Set();
  const names = new Set<string>();
  const declarations = new Set<Node>();
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      isPropsMacro(node.init)
    ) {
      names.add(node.id.name);
      declarations.add(node.id);
    }
    const param = setupFunction(node)?.params.at(0);
    const paramIdentifier =
      param?.type === "Identifier"
        ? param
        : param?.type === "AssignmentPattern" && param.left.type === "Identifier"
          ? param.left
          : null;
    if (paramIdentifier) {
      names.add(paramIdentifier.name);
      declarations.add(paramIdentifier);
    }
  });
  if (names.size === 0) return names;
  const followedHelpers = vueImportsOf(program, PROPS_HELPERS_ESLINT_FOLLOWS);

  const escapes = walkFinds(program, (node, parent) => {
    if (node.type !== "Identifier" || !names.has(node.name) || declarations.has(node)) return false;
    if (!parent) return false;
    if (parent.type === "MemberExpression" && parent.object === node) return false;
    if (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
      return false;
    if (parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
      return false;
    if (
      parent.type === "VariableDeclarator" &&
      parent.init === node &&
      parent.id.type === "ObjectPattern"
    )
      return parent.id.properties.some((property) => property.type === "RestElement");
    if (
      parent.type === "CallExpression" &&
      parent.arguments[0] === node &&
      parent.callee.type === "Identifier" &&
      followedHelpers.has(parent.callee.name)
    )
      return false;
    return !parent.type.startsWith("TS");
  });
  return escapes ? null : names;
}

// eslint follows toRefs(props) only when the helper is imported from vue, not auto-imported.
function vueImportsOf(program: Program, imported: Set<string>): Set<string> {
  const locals = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== "vue") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") continue;
      if (imported.has(moduleExportName(specifier.imported))) locals.add(specifier.local.name);
    }
  }
  return locals;
}

function isPropsMacro(node: Node | null | undefined): boolean {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
  if (node.callee.name === "defineProps") return true;
  return node.callee.name === "withDefaults" && isPropsMacro(node.arguments.at(0));
}

function setupFunction(
  node: Node,
): NodeOf<"FunctionExpression" | "ArrowFunctionExpression"> | null {
  if (node.type !== "Property" || node.computed) return null;
  if (propertyName(node) !== "setup") return null;
  const value = node.value;
  return value.type === "FunctionExpression" || value.type === "ArrowFunctionExpression"
    ? value
    : null;
}

// A whole-props value in the template, such as fn(props), is a read eslint does not count.
function templateUsesWholeProps(template: string, names: Set<string>): boolean {
  for (const name of ["$props", ...names]) {
    const escaped = name.replace(/\$/g, "\\$");
    const pattern = new RegExp(`(?<![\\w$.])${escaped}(?![\\w$])(?!\\s*(?:\\?\\.|\\.|\\[))`);
    if (pattern.test(template)) return true;
  }
  return false;
}

/** Whether `predicate` holds for a node `walk` reaches. */
function walkFinds(
  root: Node,
  predicate: (node: Node, parent: Node | undefined) => boolean,
): boolean {
  let found = false;
  walk(root, (node, parent) => {
    found ||= predicate(node, parent);
    return !found;
  });
  return found;
}

/**
 * Components in Nuxt Content's `components/content/` and Prose components render Markdown. The
 * parser passes them every attribute an author writes, so they declare props only to accept them.
 */
function rendersMarkdown(relativePath: string): boolean {
  const name = relativePath.split("/").pop() ?? "";
  return /(?:^|\/)components\/content\//.test(relativePath) || /^(?:Prose[A-Z]|prose-)/.test(name);
}

const keptOffRoot = new WeakMap<object, { text: string; props: Set<string> }>();

/**
 * Unread props that keep an attribute off the single root. Without the declaration, a value a
 * parent passes falls through to that root: a global or element attribute such as `title` changes
 * what the element does, and an object, array or function renders as a string such as
 * `[object Object]`. Doctor cannot tell that declaration from a leftover, so it reports neither.
 */
function propsKeptOffRoot(ctx: RuleContext): Set<string> {
  const cached = keptOffRoot.get(ctx.file);
  if (cached?.text === ctx.file.text) return cached.props;
  const kept = new Set<string>();
  keptOffRoot.set(ctx.file, { text: ctx.file.text, props: kept });
  const program = mergedProgram(ctx);
  const template = ctx.file.sfc?.getTemplateAst();
  if (!template || inheritsNoAttrs(program)) return kept;
  const root = singleRoot(template.children)?.filter(
    (element) => element.tagType !== 1 || !NON_INHERITING_ROOT_TAGS.has(element.tag),
  );
  if (!root?.length) return kept;
  for (const [name, structured] of declaredProps(program)) {
    if (structured || isRootAttribute(name, root)) kept.add(name);
  }
  return kept;
}

/** The root tags attrs fall through to, one per `v-if` branch, or `undefined` for a fragment. */
function singleRoot(children: TemplateChildNode[]): TemplateElementNode[] | undefined {
  const groups: TemplateElementNode[][] = [];
  for (const child of children) {
    if (child.type === TemplateNodeType.COMMENT) continue;
    if (child.type === TemplateNodeType.TEXT && !child.content.trim()) continue;
    if (child.type !== TemplateNodeType.ELEMENT) return undefined;
    const chained = findTemplateDirective(child, "else-if") || findTemplateDirective(child, "else");
    const last = groups.at(-1);
    if (chained && last) last.push(child);
    else groups.push([child]);
  }
  const root = groups.at(0);
  if (groups.length !== 1 || !root) return undefined;
  const fallsThrough = root.every(
    (element) =>
      (element.tagType === 0 || element.tagType === 1) && !findTemplateDirective(element, "for"),
  );
  return fallsThrough ? root : undefined;
}

function isRootAttribute(prop: string, root: TemplateElementNode[]): boolean {
  const camelized = camelize(prop);
  for (const element of root) {
    for (const attribute of element.props) {
      if (attribute.type === TemplateNodeType.ATTRIBUTE) {
        if (camelize(attribute.name) === camelized) return true;
        continue;
      }
      const { arg } = attribute;
      if (arg && !arg.isStatic) continue;
      if (attribute.name === "bind" && arg && camelize(arg.content) === camelized) return true;
      if (attribute.name === "model" && element.tagType === 1 && attribute.exp) {
        const model = arg ? camelize(arg.content) : "modelValue";
        const modifiers = arg ? `${model}Modifiers` : "modelModifiers";
        if (model === camelized || (attribute.modifiers.length > 0 && modifiers === camelized))
          return true;
      }
    }
  }
  const names = new Set([
    prop.toLowerCase(),
    prop.replace(/[A-Z]/g, (char) => `-${char}`).toLowerCase(),
  ]);
  for (const name of names) {
    if (GLOBAL_ATTRIBUTES.has(name) || /^(?:aria|data)-/.test(name)) return true;
    for (const element of root) {
      if (element.tagType === 0 && ELEMENT_ATTRIBUTES[element.tag]?.includes(name)) return true;
    }
  }
  return false;
}

function inheritsNoAttrs(program: Program | undefined): boolean {
  if (!program) return false;
  return walkFinds(
    program,
    (node) =>
      node.type === "ObjectExpression" &&
      node.properties.some(
        (property) =>
          property.type === "Property" &&
          propertyName(property) === "inheritAttrs" &&
          property.value.type === "Literal" &&
          property.value.value === false,
      ),
  );
}

type TypeDeclaration = NodeOf<"TSInterfaceDeclaration" | "TSTypeAliasDeclaration">;
type TypeMember = NodeOf<"TSTypeLiteral">["members"][number];

/** Only `as` and `satisfies`: unlike vue-api `unwrapTs`, `Object!` and `<T>x` stay wrapped. */
const AS_OR_SATISFIES: WrapperSet = new Set(["TSAsExpression", "TSSatisfiesExpression"]);

function unwrapAs<T extends Node | null | undefined>(node: T) {
  return unwrapExpression(node, AS_OR_SATISFIES);
}

/** Declared prop names, each with whether its type is an object, array or function. */
function declaredProps(program: Program | undefined): Map<string, boolean> {
  const props = new Map<string, boolean>();
  if (!program) return props;
  const types = new Map<string, TypeDeclaration>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      declaration?.type === "TSInterfaceDeclaration" ||
      declaration?.type === "TSTypeAliasDeclaration"
    )
      types.set(declaration.id.name, declaration);
  }
  const referencedLocalType = (type: NodeOf<"TSTypeReference">) =>
    type.typeName.type === "Identifier" ? types.get(type.typeName.name) : undefined;
  const structured = (type: Node | null | undefined, seen = new Set<Node>()): boolean => {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    switch (type.type) {
      case "TSArrayType":
        return !primitive(type.elementType);
      case "TSTypeLiteral":
      case "TSTupleType":
      case "TSFunctionType":
      case "TSMappedType":
      case "TSObjectKeyword":
        return true;
      case "TSParenthesizedType":
        return structured(type.typeAnnotation, seen);
      case "TSUnionType": {
        const members = type.types.filter(
          (member) => member.type !== "TSNullKeyword" && member.type !== "TSUndefinedKeyword",
        );
        return members.length > 0 && members.every((member) => structured(member, seen));
      }
      case "TSTypeReference": {
        const { typeName } = type;
        if (typeName.type === "Identifier" && STRUCTURED_TYPE_NAMES.has(typeName.name))
          return !(
            ARRAY_TYPE_NAMES.has(typeName.name) && primitive(type.typeArguments?.params.at(0))
          );
        const local = referencedLocalType(type);
        if (local?.type === "TSInterfaceDeclaration") return true;
        return local ? structured(local.typeAnnotation, seen) : false;
      }
      default:
        return false;
    }
  };
  const members = (type: Node | null | undefined): TypeMember[] => {
    if (type?.type === "TSTypeLiteral") return type.members;
    if (type?.type === "TSTypeReference") {
      const local = referencedLocalType(type);
      if (local?.type === "TSInterfaceDeclaration") return local.body.body;
      return members(local?.typeAnnotation);
    }
    if (type?.type === "TSIntersectionType") return type.types.flatMap(members);
    return [];
  };
  const readRuntime = (options: Node | undefined) => {
    if (options?.type === "ArrayExpression") {
      for (const element of options.elements)
        if (element?.type === "Literal" && typeof element.value === "string")
          props.set(element.value, false);
      return;
    }
    if (options?.type !== "ObjectExpression") return;
    for (const property of options.properties) {
      if (property.type !== "Property") continue;
      const name = propertyName(property);
      if (name === undefined) continue;
      let value: Node | null | undefined = unwrapAs(property.value);
      if (value.type === "ObjectExpression") {
        const type = value.properties.find(
          (option) => option.type === "Property" && propertyName(option) === "type",
        );
        value = unwrapAs(type?.type === "Property" ? type.value : undefined);
      }
      const constructors =
        value?.type === "ArrayExpression" ? value.elements.map(unwrapAs) : [value];
      props.set(
        name,
        constructors.length > 0 &&
          constructors.every(
            (constructor) =>
              constructor?.type === "Identifier" && STRUCTURED_CONSTRUCTORS.has(constructor.name),
          ),
      );
    }
  };
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "defineProps"
    ) {
      for (const member of members(node.typeArguments?.params.at(0))) {
        if (member.type !== "TSPropertySignature" && member.type !== "TSMethodSignature") continue;
        const name = propertyName(member);
        if (name === undefined) continue;
        props.set(
          name,
          member.type === "TSMethodSignature" || structured(member.typeAnnotation?.typeAnnotation),
        );
      }
      readRuntime(node.arguments.at(0));
    }
    if (node.type === "Property" && propertyName(node) === "props" && !node.computed)
      readRuntime(node.value);
  });
  return props;
}

const ARRAY_TYPE_NAMES = new Set(["Array", "ReadonlyArray"]);

/**
 * An array of these falls through to the root as a readable attribute such as `highlights="1,2"`,
 * which leaves a stray attribute and nothing worse. An array of objects renders `[object Object]`.
 */
function primitive(type: Node | null | undefined): boolean {
  switch (type?.type) {
    case "TSStringKeyword":
    case "TSNumberKeyword":
    case "TSBooleanKeyword":
    case "TSBigIntKeyword":
    case "TSLiteralType":
      return true;
    case "TSParenthesizedType":
      return primitive(type.typeAnnotation);
    case "TSUnionType":
      return type.types.every(primitive);
    default:
      return false;
  }
}

const STRUCTURED_TYPE_NAMES = new Set([
  "Array",
  "ReadonlyArray",
  "Record",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Object",
  "Function",
  "Date",
]);
const STRUCTURED_CONSTRUCTORS = new Set(["Object", "Array", "Function", "Date", "Map", "Set"]);

const GLOBAL_ATTRIBUTES = new Set([
  "accesskey",
  "autocapitalize",
  "autocorrect",
  "autofocus",
  "class",
  "contenteditable",
  "dir",
  "draggable",
  "enterkeyhint",
  "exportparts",
  "hidden",
  "id",
  "inert",
  "inputmode",
  "is",
  "itemid",
  "itemprop",
  "itemref",
  "itemscope",
  "itemtype",
  "lang",
  "nonce",
  "part",
  "popover",
  "role",
  "slot",
  "spellcheck",
  "style",
  "tabindex",
  "title",
  "translate",
  "writingsuggestions",
]);

const MEDIA = ["src", "controls", "autoplay", "loop", "muted", "preload", "crossorigin"];
const FORM_ASSOCIATED = ["disabled", "form", "name"];
const ELEMENT_ATTRIBUTES: Record<string, string[]> = {
  a: ["href", "target", "rel", "download", "hreflang", "ping", "referrerpolicy", "type"],
  audio: MEDIA,
  blockquote: ["cite"],
  button: [
    ...FORM_ASSOCIATED,
    "type",
    "value",
    "formaction",
    "formenctype",
    "formmethod",
    "formnovalidate",
    "formtarget",
    "popovertarget",
    "popovertargetaction",
    "command",
    "commandfor",
  ],
  canvas: ["width", "height"],
  data: ["value"],
  del: ["cite", "datetime"],
  details: ["open", "name"],
  dialog: ["open"],
  fieldset: FORM_ASSOCIATED,
  form: ["action", "method", "enctype", "target", "novalidate", "name", "autocomplete", "rel"],
  iframe: [
    "src",
    "srcdoc",
    "name",
    "allow",
    "allowfullscreen",
    "width",
    "height",
    "loading",
    "sandbox",
    "referrerpolicy",
  ],
  img: [
    "src",
    "alt",
    "srcset",
    "sizes",
    "width",
    "height",
    "loading",
    "decoding",
    "crossorigin",
    "usemap",
    "ismap",
    "referrerpolicy",
    "fetchpriority",
  ],
  input: [
    ...FORM_ASSOCIATED,
    "accept",
    "alt",
    "autocomplete",
    "capture",
    "checked",
    "dirname",
    "height",
    "list",
    "max",
    "maxlength",
    "min",
    "minlength",
    "multiple",
    "pattern",
    "placeholder",
    "readonly",
    "required",
    "size",
    "src",
    "step",
    "type",
    "value",
    "width",
  ],
  ins: ["cite", "datetime"],
  label: ["for"],
  li: ["value"],
  meter: ["value", "min", "max", "low", "high", "optimum"],
  ol: ["reversed", "start", "type"],
  optgroup: ["disabled", "label"],
  option: ["disabled", "label", "selected", "value"],
  output: [...FORM_ASSOCIATED, "for"],
  progress: ["value", "max"],
  q: ["cite"],
  select: [...FORM_ASSOCIATED, "autocomplete", "multiple", "required", "size"],
  td: ["colspan", "rowspan", "headers"],
  textarea: [
    ...FORM_ASSOCIATED,
    "autocomplete",
    "cols",
    "dirname",
    "maxlength",
    "minlength",
    "placeholder",
    "readonly",
    "required",
    "rows",
    "wrap",
  ],
  th: ["colspan", "rowspan", "headers", "scope", "abbr"],
  time: ["datetime"],
  video: [...MEDIA, "poster", "width", "height", "playsinline"],
};
