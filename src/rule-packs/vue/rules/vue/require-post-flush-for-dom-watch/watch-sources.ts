import type { AnyNode } from "../../../../../core/rule-authoring.js";
import { scopeNode } from "../../../../../core/ast.js";
import { unwrapTs } from "../vue-api.js";
import { type Analysis, vueFunction } from "./analysis.js";
import { FUNCTION_TYPES } from "./flush-waits.js";
import { pathKey, staticPath, staticProperty } from "./paths.js";

function tracksReactivePath(analysis: Analysis, object: AnyNode, parts: string[]): boolean {
  let shallow = false;
  for (const part of parts) {
    object = unwrapTs(object);
    if (
      object?.type === "CallExpression" &&
      vueFunction(analysis, object.callee, ["shallowReactive", "reactive"])
    ) {
      shallow = vueFunction(analysis, object.callee, ["shallowReactive"]);
      object = unwrapTs(object.arguments[0]);
    } else if (shallow) {
      return false;
    }
    object = literalEntry(object, part);
    if (!object) return false;
  }
  return true;
}

export function collectSource(
  analysis: Analysis,
  node: AnyNode,
  options: AnyNode,
  getter = false,
  multi = false,
) {
  if (!node?.type) return;
  const path = staticPath(node);
  if (path) {
    const reference = analysis.references.get(path.root);
    const binding = reference?.resolved;
    if (reference?.isRead() && binding && analysis.setupBindings.has(binding)) {
      const declaration = binding.defs[0]?.node;
      const init =
        declaration?.type === "VariableDeclarator"
          ? unwrapTs(scopeNode(declaration.init))
          : undefined;
      const unwrapped =
        getter &&
        path.parts[0] === "value" &&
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
        const object = unwrapTs(init.arguments[0]);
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
  if (FUNCTION_TYPES.includes(node.type)) {
    if (!getter) collectSource(analysis, node.body, options, true);
    return;
  }
  if (!getter && node.type !== "ArrayExpression") return;
  for (const key of analysis.visitorKeys[node.type] ?? []) {
    const children = Array.isArray(node[key]) ? node[key] : [node[key]];
    for (const child of children) collectSource(analysis, child, options, getter, !getter);
  }
}

export function watchedTemplateRef(analysis: Analysis, node: AnyNode): string | undefined {
  if (analysis.vIfRefs.size === 0 || node.type !== "MemberExpression") return;
  if (staticProperty(node) !== "value" || node.object.type !== "Identifier") return;
  const binding = analysis.references.get(node.object)?.resolved;
  if (
    !binding ||
    !analysis.setupBindings.has(binding) ||
    binding.references.some((ref) => ref.isWrite() && !ref.init)
  )
    return;
  const declarator = binding.defs[0]?.node;
  const init = declarator?.type === "VariableDeclarator" ? declarator.init : undefined;
  if (init?.type !== "CallExpression") return;
  const refName = vueFunction(analysis, init.callee, ["useTemplateRef"])
    ? init.arguments[0]?.type === "Literal" && typeof init.arguments[0].value === "string"
      ? init.arguments[0].value
      : undefined
    : vueFunction(analysis, init.callee, ["ref", "shallowRef"])
      ? node.object.name
      : undefined;
  const conditions = refName ? analysis.vIfRefs.get(refName) : undefined;
  if (!conditions) return;
  for (const [key, { name, parts }] of conditions) {
    const source = analysis.reactiveSources.get(name);
    if (
      analysis.watchedPaths.has(key) ||
      (source && parts.length <= source.depth && tracksReactivePath(analysis, source.object, parts))
    )
      return node.object.name;
  }
}

function literalEntry(object: AnyNode, name: string): AnyNode {
  if (object?.type === "ArrayExpression") {
    if (!/^(?:0|[1-9]\d*)$/.test(name)) return;
    const index = Number(name);
    if (index >= object.elements.length) return;
    for (let offset = 0; offset <= index; offset++) {
      const element = object.elements[offset];
      if (element?.type === "SpreadElement") return;
      if (offset === index) return element;
    }
    return;
  }
  if (object?.type !== "ObjectExpression") return;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type !== "Property" || (property.computed && property.key.type !== "Literal"))
      return;
    const key = property.key.type === "Identifier" ? property.key.name : property.key.value;
    if (String(key) === name)
      return property.kind === "init" && (name !== "__proto__" || property.computed)
        ? property.value
        : undefined;
  }
}

function reactiveWatchDepth(options: AnyNode, multi: boolean, shallow: boolean): number {
  const defaultDepth = shallow ? 1 : Infinity;
  if (!options) return defaultDepth;
  if (options.type !== "ObjectExpression") return 0;
  let depth = defaultDepth;
  for (const property of options.properties) {
    if (property.type === "SpreadElement" || (property.computed && property.key.type !== "Literal"))
      depth = 0;
    else if (
      (property.computed ? property.key.value : (property.key.name ?? property.key.value)) ===
      "deep"
    ) {
      const value = property.value.type === "Literal" ? property.value.value : undefined;
      if (value === true) depth = Infinity;
      else if (value === false || value === 0) depth = 1;
      else depth = typeof value === "number" && value > 0 ? Math.ceil(value) - Number(multi) : 0;
    }
  }
  return depth;
}

export function hasPostFlush(options: AnyNode): boolean {
  if (options?.type !== "ObjectExpression") return false;
  let post = false;
  for (const property of options.properties) {
    if (property.type === "SpreadElement") post = false;
    else if (
      (property.computed ? property.key.value : (property.key.name ?? property.key.value)) ===
      "flush"
    )
      post = property.value.type === "Literal" && property.value.value === "post";
    else if (property.computed && property.key.type !== "Literal") post = false;
  }
  return post;
}
