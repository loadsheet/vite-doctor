import { isFunctionNode, scopeNode, type Node } from "../../../../../core/ast.js";
import { unwrapTs } from "../vue-api.js";
import { type Analysis, bindingOf, visitorChildNodes, vueFunction } from "./analysis.js";
import { literalKey, pathKey, staticPath, staticProperty } from "./paths.js";

/** The initializer of a variable definition's declarator, if it has one. */
function declaredInit(definitionNode: { type: string } | undefined) {
  const declarator = scopeNode(definitionNode);
  return declarator?.type === "VariableDeclarator" ? declarator.init : undefined;
}

function tracksReactivePath(
  analysis: Analysis,
  source: Node | null | undefined,
  parts: string[],
): boolean {
  let shallow = false;
  let object = source;
  for (const part of parts) {
    object = unwrapTs(object);
    if (
      object?.type === "CallExpression" &&
      vueFunction(analysis, object.callee, ["shallowReactive", "reactive"])
    ) {
      shallow = vueFunction(analysis, object.callee, ["shallowReactive"]);
      object = unwrapTs(object.arguments.at(0));
    } else if (shallow) {
      return false;
    }
    object = literalEntry(object, part);
    if (!object) return false;
  }
  return true;
}

/** Records the setup bindings and reactive objects a `watch` source reads. */
export function collectSource(
  analysis: Analysis,
  node: Node | null | undefined,
  options: Node | undefined,
  getter = false,
  multi = false,
) {
  if (!node) return;
  const path = staticPath(node);
  if (path) {
    const reference = analysis.references.get(path.root);
    const binding = reference?.resolved;
    if (reference?.isRead() && binding && analysis.setupBindings.has(binding)) {
      const init = unwrapTs(declaredInit(binding.defs.at(0)?.node));
      const unwrapped =
        getter &&
        path.parts.at(0) === "value" &&
        init?.type === "CallExpression" &&
        vueFunction(analysis, init.callee, ["ref", "shallowRef", "computed"]);
      if (getter || path.parts.length === 0)
        analysis.watchedPaths.add(
          pathKey(binding.name, unwrapped ? path.parts.slice(1) : path.parts),
        );
      if (
        !getter &&
        path.parts.length === 0 &&
        init?.type === "CallExpression" &&
        vueFunction(analysis, init.callee, ["reactive"]) &&
        !binding.references.some((reference) => reference.isWrite() && !reference.init)
      ) {
        const object = unwrapTs(init.arguments.at(0));
        const shallow =
          object?.type === "CallExpression" &&
          vueFunction(analysis, object.callee, ["shallowReactive"]);
        analysis.reactiveSources.set(binding.name, {
          object,
          depth: reactiveWatchDepth(options, multi, shallow),
        });
      }
    }
    return;
  }
  if (node.type === "MemberExpression") return;
  if (isFunctionNode(node)) {
    if (!getter) collectSource(analysis, node.body, options, true);
    return;
  }
  if (!getter && node.type !== "ArrayExpression") return;
  for (const child of visitorChildNodes(analysis, node))
    collectSource(analysis, child, options, getter, !getter);
}

/** The template ref `node` (`box.value`) reads when its element sits under a watched `v-if`. */
export function watchedTemplateRef(analysis: Analysis, node: Node): string | undefined {
  if (analysis.vIfRefs.size === 0 || node.type !== "MemberExpression") return;
  const { object } = node;
  if (staticProperty(node) !== "value" || object.type !== "Identifier") return;
  const binding = bindingOf(analysis, object);
  if (
    !binding ||
    !analysis.setupBindings.has(binding) ||
    binding.references.some((ref) => ref.isWrite() && !ref.init)
  )
    return;
  const init = declaredInit(binding.defs.at(0)?.node);
  if (init?.type !== "CallExpression") return;
  const argument = init.arguments.at(0);
  const refName = vueFunction(analysis, init.callee, ["useTemplateRef"])
    ? argument?.type === "Literal" && typeof argument.value === "string"
      ? argument.value
      : undefined
    : vueFunction(analysis, init.callee, ["ref", "shallowRef"])
      ? object.name
      : undefined;
  const conditions = refName ? analysis.vIfRefs.get(refName) : undefined;
  if (!conditions) return;
  for (const [key, { name, parts }] of conditions) {
    const source = analysis.reactiveSources.get(name);
    if (
      analysis.watchedPaths.has(key) ||
      (source && parts.length <= source.depth && tracksReactivePath(analysis, source.object, parts))
    )
      return object.name;
  }
}

/** The value `object` (an array or object literal) holds at key `name`, when it is static. */
function literalEntry(object: Node | null | undefined, name: string): Node | null | undefined {
  if (object?.type === "ArrayExpression") {
    if (!/^(?:0|[1-9]\d*)$/.test(name)) return;
    const index = Number(name);
    if (index >= object.elements.length) return;
    for (let offset = 0; offset <= index; offset++) {
      const element = object.elements.at(offset);
      if (element?.type === "SpreadElement") return;
      if (offset === index) return element;
    }
    return;
  }
  if (object?.type !== "ObjectExpression") return;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties.at(index);
    if (property?.type !== "Property" || (property.computed && property.key.type !== "Literal"))
      return;
    if (String(literalKey(property)) === name)
      return property.kind === "init" && (name !== "__proto__" || property.computed)
        ? property.value
        : undefined;
  }
}

function reactiveWatchDepth(options: Node | undefined, multi: boolean, shallow: boolean): number {
  const defaultDepth = shallow ? 1 : Infinity;
  if (!options) return defaultDepth;
  if (options.type !== "ObjectExpression") return 0;
  let depth = defaultDepth;
  for (const property of options.properties) {
    if (property.type === "SpreadElement" || (property.computed && property.key.type !== "Literal"))
      depth = 0;
    else if (literalKey(property) === "deep") {
      const value = property.value.type === "Literal" ? property.value.value : undefined;
      if (value === true) depth = Infinity;
      else if (value === false || value === 0) depth = 1;
      else depth = typeof value === "number" && value > 0 ? Math.ceil(value) - Number(multi) : 0;
    }
  }
  return depth;
}

export function hasPostFlush(options: Node | undefined): boolean {
  if (options?.type !== "ObjectExpression") return false;
  let post = false;
  for (const property of options.properties) {
    if (property.type === "SpreadElement") post = false;
    else if (literalKey(property) === "flush")
      post = property.value.type === "Literal" && property.value.value === "post";
    else if (property.computed && property.key.type !== "Literal") post = false;
  }
  return post;
}
