import type { RuleContext } from "../../../../core/index.js";
import { scriptMayName } from "../../../../core/internal/script-scope.js";
import {
  acquireScope,
  memberName,
  scopeNode,
  unwrapExpression,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../../core/ast.js";
import { createRule, namePattern, report } from "./shared.js";
import { indexedScript, type IndexedScript } from "./vue-api.js";

const SETUP_NAMES = namePattern(["setup", "defineComponent"]);

export const noSetupPropsDestructure = createRule({
  meta: {
    id: "vue/reactivity/no-setup-props-destructure",
    title: "Do not destructure setup props",
    description: "Classic setup(props) props lose reactivity when destructured directly.",
    why: "The props proxy is reactive, but local destructured bindings are snapshots.",
    recommendedReplacement:
      "Use props.foo, toRefs(props), or <script setup> reactive props destructuring.",
    category: "reactivity",
    severity: "error",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/composition-api-setup.html#accessing-props",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, SETUP_NAMES)) return;
    let snapshots: Set<string> | undefined;
    const visit = (node: NodeOf<"VariableDeclarator" | "ObjectPattern" | "ArrayPattern">) => {
      if (!(snapshots ??= setupPropSnapshots(ctx)).has(`${node.type}:${node.start}`)) return;
      report(
        ctx,
        node,
        "vue/reactivity/no-setup-props-destructure",
        "error",
        "reactivity",
        "Destructuring a setup() props parameter creates non-reactive local values.",
        "Use props.foo, toRefs(props), or migrate to <script setup> reactive props destructuring.",
      );
    };
    return { VariableDeclarator: visit, ObjectPattern: visit, ArrayPattern: visit };
  },
});

// Not core's TYPE_WRAPPERS: `<T>x` and `f<T>` end the walk here, as they always have.
const SETUP_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

/** The `type:start` keys of the setup-props destructurings, as the visitor sees the nodes. */
function setupPropSnapshots(ctx: RuleContext): Set<string> {
  try {
    const script = indexedScript(ctx);
    return script ? snapshotsIn(ctx, script) : new Set();
  } catch {
    // A failure while indexing scopes drops this rule's findings instead of failing the file.
    return new Set();
  }
}

function snapshotsIn(ctx: RuleContext, script: IndexedScript): Set<string> {
  const result = new Set<string>();
  const declarations = script.nodes("VariableDeclarator");
  const functions = [
    ...script.nodes("FunctionDeclaration"),
    ...script.nodes("FunctionExpression"),
    ...script.nodes("ArrowFunctionExpression"),
  ];
  for (const fn of functions) {
    if (!isComponentSetup(ctx, script, fn)) continue;
    const first = fn.params.at(0);
    const parameter = first?.type === "AssignmentPattern" ? first.left : first;
    if (!parameter) continue;
    if (parameter.type === "ObjectPattern" || parameter.type === "ArrayPattern") {
      result.add(`${parameter.type}:${parameter.start}`);
      continue;
    }
    if (parameter.type !== "Identifier") continue;
    const variable = acquireScope(script, fn, true)?.variables.find((entry) =>
      entry.identifiers.some((identifier) => scopeNode(identifier) === parameter),
    );
    if (!variable) continue;
    for (const declaration of declarations) {
      if (
        script.owner(declaration) === fn &&
        (declaration.id.type === "ObjectPattern" || declaration.id.type === "ArrayPattern") &&
        declaration.init?.type === "Identifier" &&
        script.references.get(declaration.init)?.resolved === variable
      )
        result.add(`VariableDeclarator:${declaration.start}`);
    }
  }
  return result;
}

const SETUP_WRAPPER_TYPES: ReadonlySet<string> = SETUP_WRAPPERS;

/** The parent of `node`, skipping `as`, `satisfies` and `!`. */
function unwrapParent(script: IndexedScript, node: Node): Node | undefined {
  let parent = script.parent(node);
  while (parent && SETUP_WRAPPER_TYPES.has(parent.type)) parent = script.parent(parent);
  return parent;
}

function isFirstArgument(call: NodeOf<"CallExpression">, node: Node): boolean {
  return unwrapExpression(call.arguments.at(0), SETUP_WRAPPERS) === node;
}

/** `defineComponent`, or `Vue.defineComponent`, imported from Vue (or unbound with that name). */
function isDefineComponent(ctx: RuleContext, script: IndexedScript, node: Node): boolean {
  const namespace = node.type === "MemberExpression" && memberName(node) === "defineComponent";
  const target = namespace ? node.object : node;
  if (target.type !== "Identifier") return false;
  const variable = script.references.get(target)?.resolved;
  if (!variable) return target.name === (namespace ? "Vue" : "defineComponent");
  // Local copy of vue-api's `vueImportName`: it also accepts `#imports` outside Nuxt and Vue
  // packages other than `vue`.
  return variable.defs.some((definition) => {
    if (
      definition.type !== "ImportBinding" ||
      definition.parent.type !== "ImportDeclaration" ||
      definition.parent.importKind === "type" ||
      (definition.parent.source.value !== "vue" &&
        !(ctx.project.framework === "nuxt" && definition.parent.source.value === "#imports"))
    )
      return false;
    return namespace
      ? definition.node.type === "ImportNamespaceSpecifier"
      : definition.node.type === "ImportSpecifier" &&
          definition.node.importKind !== "type" &&
          (definition.node.imported.type === "Identifier"
            ? definition.node.imported.name
            : definition.node.imported.value) === "defineComponent";
  });
}

function isComponentObject(ctx: RuleContext, script: IndexedScript, object: Node | undefined) {
  if (object?.type !== "ObjectExpression") return false;
  const container = unwrapParent(script, object);
  if (container?.type === "ExportDefaultDeclaration") return true;
  if (container?.type === "CallExpression")
    return isFirstArgument(container, object) && isDefineComponent(ctx, script, container.callee);
  if (container?.type !== "VariableDeclarator" || container.id.type !== "Identifier") return false;
  const declaration = script.parent(container);
  if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return false;
  return Boolean(
    script.references
      .get(container.id)
      ?.resolved?.references.some(
        (reference) =>
          reference.isRead() &&
          script.parent(reference.identifier)?.type === "ExportDefaultDeclaration",
      ),
  );
}

/** The key a property spells. Not core's `propertyKey`: a computed `` [`setup`] `` has none here. */
function setupKey(property: NodeOf<"Property">): string | undefined {
  const { key } = property;
  if (key.type === "Identifier") return property.computed ? undefined : key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

function isComponentSetup(ctx: RuleContext, script: IndexedScript, fn: Node): boolean {
  const parent = unwrapParent(script, fn);
  if (parent?.type === "CallExpression")
    return isFirstArgument(parent, fn) && isDefineComponent(ctx, script, parent.callee);
  if (parent?.type !== "Property") return false;
  if (unwrapExpression(parent.value, SETUP_WRAPPERS) !== fn) return false;
  if (setupKey(parent) !== "setup") return false;
  return isComponentObject(ctx, script, script.parent(parent));
}
