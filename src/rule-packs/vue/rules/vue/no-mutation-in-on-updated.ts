import {
  fileScriptScope,
  type ScopeReference,
  type ScopeVariable,
} from "../../../../core/internal/script-scope.js";
import { createRule, report } from "./shared.js";
import type { RuleContext } from "../../../../core/index.js";
import {
  isFunctionNode,
  isNode,
  scopeNode,
  TYPE_WRAPPERS,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { scopeAstNode, type ScopeTreeNode } from "./vue-api.js";

const FACTORIES = new Map<string, ReactiveKind>([
  ["computed", "ref"],
  ["customRef", "ref"],
  ["ref", "ref"],
  ["toRef", "ref"],
  ["shallowRef", "shallow-ref"],
  ["reactive", "reactive"],
  ["shallowReactive", "shallow-reactive"],
]);
const MUTATING_METHODS = new Set(["push", "splice"]);

export const noMutationInOnUpdated = createRule({
  meta: {
    id: "vue/lifecycle/no-mutation-in-onupdated",
    title: "Do not mutate state in onUpdated",
    category: "lifecycle",
    severity: "error",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/api/composition-api-lifecycle.html#onupdated",
    requires: { script: true, vue: true },
    prefilter: { calls: ["onUpdated"] },
  },
  create(ctx) {
    let bindings: ReactiveBindings | undefined;
    return {
      CallExpression(node) {
        if (!ctx.helpers.isCall(node, "onUpdated")) return;
        const callback = node.arguments.at(0);
        if (!isFunctionNode(callback)) return;
        bindings ??= reactiveBindings(ctx);
        if (!hasReactiveMutation(callback, bindings)) return;
        report(
          ctx,
          node,
          "vue/lifecycle/no-mutation-in-onupdated",
          "error",
          "lifecycle",
          "Mutating reactive state in onUpdated can create update loops.",
          "Move the reactive mutation to the event or state transition that owns it, or keep update bookkeeping in a non-reactive local.",
        );
      },
    };
  },
});

interface ReactiveBindings {
  byReference: Map<string, ReactiveKind>;
}

type ReactiveKind = "ref" | "reactive" | "shallow-ref" | "shallow-reactive";
type BindingKind =
  | ReactiveKind
  | `${ReactiveKind}-factory`
  | "namespace-vue"
  | "refs-factory"
  | "model-factory";

const REACTIVE_KINDS: readonly ReactiveKind[] = [
  "ref",
  "reactive",
  "shallow-ref",
  "shallow-reactive",
];

function factoryBindingKind(name: string): BindingKind | undefined {
  if (name === "toRefs") return "refs-factory";
  if (name === "useModel") return "model-factory";
  const kind = FACTORIES.get(name);
  return kind ? `${kind}-factory` : undefined;
}

function reactiveKind(kind: BindingKind | undefined): ReactiveKind | undefined {
  return REACTIVE_KINDS.find((reactive) => reactive === kind);
}

/** The reactive kind a `ref-factory`-like binding kind produces. */
function factoryProduct(kind: BindingKind | undefined): ReactiveKind | undefined {
  return REACTIVE_KINDS.find((reactive) => kind === `${reactive}-factory`);
}

type References = Map<string, ScopeReference>;
type Kinds = Map<ScopeVariable, BindingKind>;

function reactiveBindings(ctx: RuleContext): ReactiveBindings {
  const parsed = fileScriptScope(ctx);
  if (!parsed) return { byReference: new Map() };
  try {
    const variables = parsed.scopeManager.scopes.flatMap((scope) => scope.variables);
    const kinds: Kinds = new Map();
    for (const variable of variables) {
      const kind = importedFactoryKind(variable);
      if (kind) kinds.set(variable, kind);
    }

    const references: References = new Map();
    for (const scope of parsed.scopeManager.scopes) {
      for (const reference of scope.references)
        references.set(scopeKey(reference.identifier), reference);
    }
    for (const variable of variables) {
      const kind = variableKind(
        variable,
        references,
        kinds,
        !!ctx.file.sfc?.blockHashes.scriptSetup,
      );
      if (kind) kinds.set(variable, kind);
    }

    const byReference = new Map<string, ReactiveKind>();
    for (const reference of references.values()) {
      const kind = reactiveKind(referenceKind(reference, kinds));
      if (kind) byReference.set(scopeKey(reference.identifier), kind);
    }
    return { byReference };
  } catch {
    // Scope analysis can throw on a script it cannot analyze; the file then has no reactive bindings.
    return { byReference: new Map() };
  }
}

function importedFactoryKind(variable: ScopeVariable): BindingKind | undefined {
  for (const definition of variable.defs) {
    if (definition.type !== "ImportBinding") continue;
    const declaration = scopeNode(definition.parent);
    if (declaration.type !== "ImportDeclaration" || declaration.source.value !== "vue") continue;
    const specifier = scopeNode(definition.node);
    if (specifier.type === "ImportNamespaceSpecifier") return "namespace-vue";
    if (specifier.type !== "ImportSpecifier" || specifier.imported.type !== "Identifier")
      return undefined;
    return factoryBindingKind(specifier.imported.name);
  }
  return undefined;
}

/** `const model = ...` or `const [model] = ...`: the variable named `name` holds the model ref. */
function bindsModelRef(pattern: Node, name: Node): boolean {
  return (
    pattern.type === "Identifier" ||
    (pattern.type === "ArrayPattern" && isDirectBinding(pattern.elements.at(0), name))
  );
}

function variableKind(
  variable: ScopeVariable,
  references: References,
  kinds: Kinds,
  scriptSetup: boolean,
): ReactiveKind | undefined {
  for (const definition of variable.defs) {
    if (definition.type !== "Variable") continue;
    const declarator = scopeNode(definition.node);
    if (declarator.type !== "VariableDeclarator") continue;
    const init = unwrapExpression(declarator.init, TYPE_WRAPPERS);
    if (init?.type !== "CallExpression") continue;
    const pattern = declarator.id;
    const name = scopeNode(definition.name);
    const callee = init.callee;
    const reference = references.get(scopeKey(callee));
    if (
      scriptSetup &&
      callee.type === "Identifier" &&
      callee.name === "defineModel" &&
      !reference?.resolved
    ) {
      if (bindsModelRef(pattern, name)) return "ref";
      continue;
    }
    const initKind = factoryKind(callee, references, kinds);
    if (initKind === "model-factory") {
      if (bindsModelRef(pattern, name)) return "ref";
      continue;
    }
    if (initKind === "refs-factory") {
      if (
        (pattern.type === "ObjectPattern" &&
          pattern.properties.some(
            (property) => property.type === "Property" && isDirectBinding(property.value, name),
          )) ||
        (pattern.type === "ArrayPattern" &&
          pattern.elements.some((element) => isDirectBinding(element, name)))
      )
        return "ref";
      continue;
    }
    if (pattern.type !== "Identifier") continue;
    const product = factoryProduct(initKind);
    if (product) return product;
  }
  return undefined;
}

function isDirectBinding(node: Node | null | undefined, name: Node) {
  return node === name || (node?.type === "AssignmentPattern" && node.left === name);
}

function factoryKind(node: Node, references: References, kinds: Kinds): BindingKind | undefined {
  if (node.type === "Identifier") {
    const reference = references.get(scopeKey(node));
    const kind = referenceKind(reference, kinds);
    if (kind?.endsWith("-factory")) return kind;
    if (!reference?.resolved) return factoryBindingKind(node.name);
    return undefined;
  }
  if (node.type === "MemberExpression" && node.object.type === "Identifier") {
    const reference = references.get(scopeKey(node.object));
    if (referenceKind(reference, kinds) === "namespace-vue") {
      const member = memberName(node);
      if (member) return factoryBindingKind(member);
    }
  }
  return undefined;
}

function referenceKind(
  reference: ScopeReference | undefined,
  kinds: Kinds,
): BindingKind | undefined {
  if (reference?.resolved) return kinds.get(reference.resolved);
  return reference ? factoryBindingKind(reference.identifier.name) : undefined;
}

function rangeKey(start: number, end: number) {
  return `${start}:${end}`;
}

/** The key of a scope AST node, which carries a range; the visitor's nodes use `rangeKey` on start and end. */
function scopeKey(node: Node | ScopeTreeNode) {
  const [start, end] = scopeAstNode(node).range;
  return rangeKey(start, end);
}

function hasReactiveMutation(
  callback: NodeOf<"ArrowFunctionExpression" | "FunctionExpression" | "FunctionDeclaration">,
  bindings: ReactiveBindings,
) {
  let found = false;
  walkCallbackScope(callback.body ?? callback, (node) => {
    if (found) return;
    if (node.type === "AssignmentExpression") {
      found = isReactiveExpression(node.left, bindings);
      return;
    }
    if (node.type === "UpdateExpression") {
      found = isReactiveExpression(node.argument, bindings);
      return;
    }
    if (node.type === "CallExpression") {
      const callee = node.callee;
      if (callee.type !== "MemberExpression") return;
      const method = memberName(callee);
      found =
        !!method && MUTATING_METHODS.has(method) && isReactiveCollection(callee.object, bindings);
    }
  });
  return found;
}

function isReactiveExpression(node: Node, bindings: ReactiveBindings): boolean {
  if (node.type !== "MemberExpression") return false;
  const root = rootIdentifier(node);
  if (!root) return false;
  const kind = bindings.byReference.get(rangeKey(root.start, root.end));
  if (kind === "reactive") return true;
  if (kind === "shallow-reactive") return node.object.type === "Identifier";
  if (kind !== "ref" && kind !== "shallow-ref") return false;
  if (kind === "shallow-ref" && node.object.type !== "Identifier") return false;
  let current = node;
  while (current.object.type === "MemberExpression") current = current.object;
  return memberName(current) === "value";
}

function isReactiveCollection(node: Node, bindings: ReactiveBindings): boolean {
  const root = rootIdentifier(node);
  if (!root) return false;
  const kind = bindings.byReference.get(rangeKey(root.start, root.end));
  if (node.type === "Identifier") return kind === "reactive" || kind === "shallow-reactive";
  if (kind === "shallow-ref" || kind === "shallow-reactive") return false;
  return isReactiveExpression(node, bindings);
}

function rootIdentifier(node: Node): NodeOf<"Identifier"> | undefined {
  let current = node;
  while (current.type === "MemberExpression") current = current.object;
  return current.type === "Identifier" ? current : undefined;
}

// Kept apart from core and vue-api `memberName`: a number or other literal key spells its
// `String(value)`, a template literal key and `#x` spell nothing.
function memberName(node: NodeOf<"MemberExpression">): string | undefined {
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal") return String(property.value);
  return undefined;
}

// Kept apart from core `walk`: it also descends plain objects and array elements and skips only
// function bodies, so a function node is visited but not entered.
function walkCallbackScope(value: unknown, visit: (node: Node) => void) {
  if (Array.isArray(value)) {
    for (const child of value) walkCallbackScope(child, visit);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (isNode(value)) {
    visit(value);
    if (isFunctionNode(value)) return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "__doctorParent") continue;
    walkCallbackScope(child, visit);
  }
}
