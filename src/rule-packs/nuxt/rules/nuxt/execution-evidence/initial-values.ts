import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../../core/index.js";
import { getTemplateBlock, getTemplateSource } from "./template.js";
import {
  templateDirectiveBindings,
  TemplateNodeType,
  walkTemplate,
} from "../../../../../core/rule-authoring.js";
import {
  isNode,
  type Node,
  type NodeOf,
  memberName,
  unwrapExpression,
} from "../../../../../core/ast.js";
import { VALUE_WRAPPERS } from "./values.js";
import {
  containingFunction,
  functionBinding,
  getScriptParents,
  type Parents,
  resolveLocalBinding,
} from "./bindings.js";
import { scriptNodesOfType } from "../../../../../core/internal/script-index.js";
import { escapeRegExp } from "../../../../../core/internal/utils.js";
import { namedImportSource } from "../../../../../core/internal/doctor-helpers/framework-calls.js";

type InitialValue = "false" | "null" | "empty-array";

export const EMPTY_BRANCHES: ReadonlySet<TemplateElementNode> = new Set();

export function initiallyInactiveTemplateBranches(
  ctx: RuleContext,
  portalSlots: ReadonlySet<TemplateElementNode> = EMPTY_BRANCHES,
): ReadonlySet<TemplateElementNode> {
  const root = ctx.file.templateAst;
  if (!root || !/\bv-(?:if|else-if|for)\s*=/.test(getTemplateSource(ctx))) return portalSlots;
  const values = initialTemplateValues(ctx);
  if (!values.size) return portalSlots;
  const inactive = new Set(portalSlots);
  const visit = (parent: TemplateParentNode, locals: ReadonlySet<string>) => {
    for (const node of parent.children) {
      if (node.type !== TemplateNodeType.ELEMENT || inactive.has(node)) continue;
      const read = (name: string) => (locals.has(name) ? undefined : values.get(name));
      const condition = node.props.find(
        (prop) =>
          prop.type === TemplateNodeType.DIRECTIVE &&
          (prop.name === "if" || prop.name === "else-if"),
      );
      const loop = node.props.find(
        (prop) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "for",
      );
      const test =
        condition?.type === TemplateNodeType.DIRECTIVE && condition.exp
          ? initialValue(ctx.helpers.parseTemplateExpression(condition.exp), read)
          : undefined;
      const source = loop?.type === TemplateNodeType.DIRECTIVE && loop.forParseResult?.source;
      if (
        test === "false" ||
        test === "null" ||
        (!condition &&
          source &&
          initialValue(ctx.helpers.parseTemplateExpression(source), read) === "empty-array")
      ) {
        inactive.add(node);
        continue;
      }
      const names = node.props.flatMap((prop) =>
        prop.type === TemplateNodeType.DIRECTIVE ? templateDirectiveBindings(prop) : [],
      );
      visit(node, names.length ? new Set([...locals, ...names]) : locals);
    }
  };
  visit(root, new Set());
  return inactive;
}

function initialTemplateValues(ctx: RuleContext) {
  const values = new Map<string, InitialValue>();
  const root = ctx.file.scriptAst;
  const blocks = ctx.file.sfc?.blockHashes;
  if (!isNode(root) || !blocks?.scriptSetup || blocks.script) return values;
  const parents = getScriptParents(ctx);
  const identifiers = scriptNodesOfType(root, "Identifier");
  const block = getTemplateBlock(ctx);
  const templateAst = ctx.file.templateAst;
  if (!block || !templateAst) return values;
  let template = block.content;
  walkTemplate(templateAst, (node, parent) => {
    if (
      node.type !== TemplateNodeType.COMMENT &&
      node.type !== TemplateNodeType.TEXT &&
      !(
        node.type === TemplateNodeType.DIRECTIVE &&
        node.name === "on" &&
        parent?.type === TemplateNodeType.ELEMENT &&
        parent.tagType === 0 &&
        !parent.props.some((prop) =>
          prop.type === TemplateNodeType.ATTRIBUTE
            ? prop.name === "is"
            : prop.name === "bind" && (!prop.arg?.isStatic || prop.arg.content === "is"),
        )
      )
    )
      return;
    const start = node.loc.start.offset - block.loc.start.offset;
    const end = node.loc.end.offset - block.loc.start.offset;
    template = template.slice(0, start) + " ".repeat(end - start) + template.slice(end);
  });
  const deferred = new Map<Node, boolean>();
  const state: InitialValueScan = { ctx, parents, identifiers, template, deferred };
  for (const statement of scriptNodesOfType(root, "VariableDeclaration")) {
    if (parents.get(statement) !== root || statement.kind !== "const") continue;
    for (const binding of statement.declarations) {
      if (binding.id.type !== "Identifier") continue;
      const init = unwrapExpression(binding.init, VALUE_WRAPPERS);
      if (init?.type !== "CallExpression") continue;
      const name = binding.id.name;
      let value: InitialValue | undefined;
      if (isVueCall(ctx, init.callee, "ref") || isVueCall(ctx, init.callee, "shallowRef")) {
        value = initialValue(init.arguments.at(0), () => undefined);
        if (!value || !stableRef(state, binding, binding.id, value)) continue;
      } else if (isVueCall(ctx, init.callee, "computed")) {
        const getter = init.arguments.at(0);
        if (
          getter?.type !== "ArrowFunctionExpression" ||
          getter.async ||
          getter.body.type === "BlockStatement"
        )
          continue;
        value = initialValue(
          getter.body,
          (name) =>
            resolveLocalBinding(getter, name, parents) === resolveLocalBinding(root, name, parents)
              ? values.get(name)
              : undefined,
          true,
        );
      }
      if (!value) continue;
      const escaped = escapeRegExp(name);
      if (
        new RegExp(
          `\\bv-model(?:[^=]*)=\\s*["']${escaped}\\b|\\b${escaped}\\s*(?:\\+\\+|--|[+*/%&|^-]?=(?!=|>))|(?:\\+\\+|--)\\s*${escaped}\\b`,
        ).test(template)
      )
        continue;
      if (
        value === "empty-array" &&
        new RegExp(`\\b${escaped}\\b`).test(
          template
            .replace(
              new RegExp(`\\bv-(?:if|else-if)\\s*=\\s*(["'])\\s*${escaped}\\.length\\s*\\1`, "g"),
              "",
            )
            .replace(
              new RegExp(`\\bv-for\\s*=\\s*(["'])[^"']*?\\b(?:in|of)\\s+${escaped}\\s*\\1`, "g"),
              "",
            ),
        )
      )
        continue;
      values.set(name, value);
    }
  }
  return values;
}

// What initialTemplateValues reads while it proves a ref keeps its initial value during SSR.
type InitialValueScan = {
  ctx: RuleContext;
  parents: Parents;
  identifiers: NodeOf<"Identifier">[];
  template: string;
  deferred: Map<Node, boolean>;
};

// Positions whose write or destructuring changes the ref or its `.value`.
const VALUE_WRITE_PARENTS: ReadonlySet<string> = new Set([
  "UpdateExpression",
  "ArrayPattern",
  "AssignmentPattern",
  "RestElement",
  "ForOfStatement",
  "ForInStatement",
]);

// Positions whose write or destructuring changes the ref's `.value.length`.
const LENGTH_WRITE_PARENTS: ReadonlySet<string> = new Set([
  "AssignmentExpression",
  "AssignmentPattern",
  "UpdateExpression",
  "ArrayPattern",
  "ObjectPattern",
  "ForOfStatement",
  "ForInStatement",
  "RestElement",
]);

function onMountedArg(state: InitialValueScan, node: Node, parent: Node | undefined) {
  const { ctx } = state;
  return (
    parent?.type === "CallExpression" &&
    parent.arguments.at(0) === node &&
    isVueCall(ctx, parent.callee, "onMounted")
  );
}

function referencesBinding(
  state: InitialValueScan,
  ref: NodeOf<"Identifier">,
  binding: Node,
  id: NodeOf<"Identifier">,
) {
  const { ctx, parents } = state;
  if (ref.name !== id.name || ref === id || ctx.helpers.isTypeOnlyContext(ref)) return false;
  const parent = parents.get(ref);
  if (parent?.type === "MemberExpression" && !parent.computed && parent.property === ref)
    return false;
  if (parent?.type === "Property" && !parent.computed && parent.key === ref && !parent.shorthand)
    return false;
  return resolveLocalBinding(ref, id.name, parents) === binding;
}

function afterMount(state: InitialValueScan, node: Node): boolean {
  const { parents, deferred, template, identifiers } = state;
  const fn = containingFunction(node, parents);
  if (!fn) return false;
  const known = deferred.get(fn);
  if (known !== undefined) return known;
  if (onMountedArg(state, fn, parents.get(fn))) {
    deferred.set(fn, true);
    return true;
  }
  const binding = functionBinding(fn, parents);
  if (binding.type !== "FunctionDeclaration" && binding.type !== "VariableDeclarator") return false;
  const id = binding.id;
  if (id?.type !== "Identifier") return false;
  if (binding.type === "VariableDeclarator") {
    const declaration = parents.get(binding);
    if (binding.init !== fn || declaration?.type !== "VariableDeclaration") return false;
    if (declaration.kind !== "const") return false;
  }
  deferred.set(fn, false);
  const name = id.name;
  if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(template)) return false;
  const clientOnly = identifiers.every((ref) => {
    if (!referencesBinding(state, ref, binding, id)) return true;
    const parent = parents.get(ref);
    return (
      onMountedArg(state, ref, parent) ||
      (parent?.type === "CallExpression" && parent.callee === ref && afterMount(state, ref))
    );
  });
  deferred.set(fn, clientOnly);
  return clientOnly;
}

function outerExpression(state: InitialValueScan, node: Node) {
  const { parents } = state;
  for (
    let parent = parents.get(node);
    parent && "expression" in parent && parent.expression === node;
    parent = parents.get(node)
  ) {
    if (unwrapExpression(parent, VALUE_WRAPPERS) === parent) break;
    node = parent;
  }
  return node;
}

function stableRef(
  state: InitialValueScan,
  binding: NodeOf<"VariableDeclarator">,
  id: NodeOf<"Identifier">,
  value: InitialValue,
) {
  const { identifiers, parents } = state;
  return identifiers.every((ref) => {
    if (!referencesBinding(state, ref, binding, id)) return true;
    const access = parents.get(ref);
    if (afterMount(state, ref)) return true;
    if (
      access?.type !== "MemberExpression" ||
      access.object !== ref ||
      access.computed ||
      memberName(access) !== "value"
    )
      return false;
    const expression = outerExpression(state, access);
    const use = parents.get(expression);
    if (
      (use && VALUE_WRITE_PARENTS.has(use.type)) ||
      (use?.type === "AssignmentExpression" && use.left === expression) ||
      (use?.type === "UnaryExpression" && use.operator === "delete") ||
      (use?.type === "Property" && parents.get(use)?.type === "ObjectPattern")
    )
      return false;
    if (value !== "empty-array") return true;
    if (
      use?.type !== "MemberExpression" ||
      use.object !== expression ||
      use.computed ||
      memberName(use) !== "length"
    )
      return false;
    const lengthUse = parents.get(outerExpression(state, use));
    return (
      !(lengthUse && LENGTH_WRITE_PARENTS.has(lengthUse.type)) &&
      !(lengthUse?.type === "UnaryExpression" && lengthUse.operator === "delete")
    );
  });
}

function isVueCall(ctx: RuleContext, callee: Node, name: string) {
  if (callee.type !== "Identifier") return false;
  if (namedImportSource(callee, name) === "vue") return true;
  if (callee.name !== name || ctx.helpers.hasLocalBinding(callee)) return false;
  const nuxt = ctx.project.nuxt;
  if (!nuxt?.autoImportsAuthoritative) return true;
  return nuxt.autoImportEnabled && nuxt.autoImports.get(name)?.from === "vue";
}

function initialValue(
  node: Node | null | undefined,
  read: (name: string) => InitialValue | undefined,
  inScript = false,
): InitialValue | undefined {
  const value = unwrapExpression(node, VALUE_WRAPPERS);
  if (value?.type === "Literal") {
    if (value.value === false) return "false";
    if (value.value === null) return "null";
  }
  if (value?.type === "ArrayExpression" && !value.elements.length) return "empty-array";
  if (value?.type === "Identifier" && !inScript) return read(value.name);
  if (value?.type === "MemberExpression" && !value.computed && value.object.type === "Identifier") {
    const key = memberName(value);
    if (inScript && key === "value") return read(value.object.name);
    if (!inScript && key === "length" && read(value.object.name) === "empty-array") return "false";
  }
  if (value?.type === "ConditionalExpression") {
    const test = initialValue(value.test, read, inScript);
    if (test === "false" || test === "null") return initialValue(value.alternate, read, inScript);
  }
  return undefined;
}
