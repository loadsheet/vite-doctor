import {
  holdsRequestValue,
  logicalRightIsSkipped,
  moduleNames,
  resolveLexicalBinding,
  resolvesToModuleBinding,
  type RequestValueSources,
} from "../../../core/internal/request-values.js";
import type {
  ArrowFunctionExpression,
  BindingIdentifier,
  Function,
  MemberExpression,
  ObjectExpression,
  ParamPattern,
  Program,
  VariableDeclarator,
} from "oxc-parser";
import { scriptNodesOfType } from "../../../core/internal/script-index.js";
import { h3Name } from "./request-helpers.js";
import { isNitroRuntimeFile } from "./server-layout.js";
import { createRule, nearestFunctionOrProgram, report, walkScriptLocal } from "./shared.js";
import {
  parentOf,
  propertyKey,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";

const RULE_ID = "nitro/state/no-request-data-in-module-state";
// h3 utilities that read the incoming request. Nitro auto-imports every h3 export.
const REQUEST_READERS = new Set([
  "getQuery",
  "getValidatedQuery",
  "getRouterParam",
  "getRouterParams",
  "getValidatedRouterParams",
  "readBody",
  "readValidatedBody",
  "readRawBody",
  "readFormData",
  "readMultipartFormData",
  "getHeader",
  "getHeaders",
  "getRequestHeader",
  "getRequestHeaders",
  "getCookie",
  "parseCookies",
  "getRequestURL",
  "getRequestIP",
  "getRequestHost",
  "getRequestProtocol",
  "getRequestPath",
  "getRequestFingerprint",
  "getSession",
  "useSession",
  "toWebRequest",
]);
const SCALAR_REQUEST_READERS = new Set([
  "getRouterParam",
  "getHeader",
  "getRequestHeader",
  "getCookie",
  "getRequestIP",
  "getRequestHost",
  "getRequestProtocol",
  "getRequestPath",
]);
const HANDLER_FACTORIES = new Set([
  "defineEventHandler",
  "eventHandler",
  "defineCachedEventHandler",
  "cachedEventHandler",
  "defineHandler",
]);

type Shape = "variable" | "object" | "map";
type ConstDeclarator = VariableDeclarator & { id: BindingIdentifier };

interface StateBinding {
  name: string;
  shapes: Shape[];
  id: BindingIdentifier;
  write?: Node;
}

export const noRequestDataInModuleState = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep request data out of module-scope state",
    category: "state",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://v1.h3.dev/guide/event#eventcontext",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    if (!isNitroRuntimeFile(ctx)) return;
    return {
      Program(program) {
        for (const binding of requestStateBindings(program)) {
          const line = ctx.range(binding.write)?.line;
          report(
            ctx,
            binding.id,
            RULE_ID,
            "warn",
            "state",
            `${binding.name} lives at module scope, and${line ? ` line ${line}` : ""} writes request data (the event, its query, body, headers, cookies, or session) into it. Nitro imports a server module once per process and hands every request the same instance, so concurrent requests overwrite each other's value and one user's data can reach another user's response.`,
            "Keep per-request values in local variables or on event.context, which h3 creates for each request. If the module needs a cache, key it by something the response really depends on, or use defineCachedFunction with a getKey that covers the user.",
          );
        }
      },
    };
  },
});

/** Module bindings that server code writes request data into, each with its first such write. */
function requestStateBindings(program: Program): StateBinding[] {
  const bindings = stateBindings(program);
  if (!bindings.size) return [];
  walkScriptLocal(program, (node: Node) => {
    if (node.type !== "Identifier") return;
    const binding = bindings.get(node.name);
    if (!binding || binding.write || node === binding.id) return;
    if (nearestFunctionOrProgram(node)?.type === "Program") return;
    if (!resolvesToModuleBinding(node, binding.name)) return;
    const values = binding.shapes.flatMap((shape) => writtenValues(node, shape));
    if (values.some(holdsStoredRequestValue)) binding.write = node;
  });
  return [...bindings.values()].filter((binding) => binding.write);
}

function stateBindings(program: Program) {
  const bindings = new Map<string, StateBinding>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const shapes: Shape[] = declaration.kind === "const" ? [] : ["variable"];
      const init = unwrapExpression(declarator.init, TYPE_AND_PARENS);
      if (init?.type === "ObjectExpression" || init?.type === "ArrayExpression")
        shapes.push("object");
      else if (isNewMap(init)) shapes.push("map");
      if (shapes.length)
        bindings.set(declarator.id.name, { name: declarator.id.name, shapes, id: declarator.id });
    }
  }
  return bindings;
}

// Writes under keys the code spells out. A key computed at runtime makes the binding a store
// keyed per request, such as a rate limiter or a room registry, which is not shared state.
function writtenValues(reference: Node, shape: Shape): Node[] {
  const parent = parentOf(reference);
  if (shape === "variable")
    return parent?.type === "AssignmentExpression" && parent.left === reference
      ? [parent.right]
      : [];
  if (shape === "map") {
    const call = parentOf(parent);
    return parent?.type === "MemberExpression" &&
      parent.object === reference &&
      !parent.computed &&
      parent.property.name === "set" &&
      call?.type === "CallExpression" &&
      call.callee === parent &&
      staticPropertyKey(call.arguments.at(0), true) !== undefined
      ? call.arguments.slice(1, 2)
      : [];
  }
  let target = reference;
  for (
    let member = parentOf(target);
    member?.type === "MemberExpression" && member.object === target;
    member = parentOf(target)
  ) {
    target = member;
    if (member.computed && staticPropertyKey(member.property, true) === undefined) return [];
  }
  const assignment = parentOf(target);
  if (
    target !== reference &&
    assignment?.type === "AssignmentExpression" &&
    assignment.left === target
  )
    return [assignment.right];
  if (
    target === reference &&
    parent?.type === "CallExpression" &&
    parent.arguments[0] === reference &&
    isObjectAssign(parent.callee)
  ) {
    const slots = new Map<string, Node>();
    for (const source of parent.arguments.slice(1)) collectFixedProperties(source, slots, [parent]);
    return [...slots.values()];
  }
  return [];
}

function collectFixedProperties(
  source: Node,
  slots: Map<string, Node>,
  copyPath: Node[],
  depth = 0,
  evidence: "inline" | "fresh" | "scalar" = "inline",
): void {
  let object: Node | null = unwrapExpression(source, TYPE_AND_PARENS);
  let declaration: ConstDeclarator | undefined;
  while (depth <= 5 && object?.type === "Identifier") {
    const binding = lexicalBinding(object);
    if (!isLocalConst(binding)) break;
    declaration = binding;
    object = unwrapExpression(binding.init, TYPE_AND_PARENS);
    depth++;
  }
  const snapshot = copyPath[0];
  if (
    depth > 5 ||
    object?.type !== "ObjectExpression" ||
    (declaration && !keepsSourceSlots(declaration, object, snapshot))
  ) {
    slots.clear();
    return;
  }
  if (declaration && evidence !== "scalar")
    evidence = keepsSourceSlots(declaration, object, snapshot, copyPath) ? "fresh" : "scalar";
  for (const property of object.properties) {
    if (property.type === "SpreadElement") {
      collectFixedProperties(
        property.argument,
        slots,
        [property, ...copyPath],
        depth + 1,
        evidence,
      );
      continue;
    }
    const key = staticPropertyKey(property.key, property.computed);
    if (key === undefined) slots.clear();
    else if (property.kind !== "init") slots.delete(key);
    else if (key !== "__proto__" || property.computed || property.shorthand || property.method) {
      if (
        evidence === "inline" ||
        (evidence === "fresh"
          ? isFreshCopyValue(property.value)
          : isScalarCopyValue(property.value))
      )
        slots.set(key, property.value);
      else slots.delete(key);
    }
  }
}

function isScalarCopyValue(input: Node | null, depth = 0): boolean {
  const value = unwrapExpression(input, TYPE_AND_PARENS);
  if (!value || depth > 5) return false;
  if (value.type === "Literal") return !("regex" in value);
  if (value.type === "TemplateLiteral") return true;
  if (value.type === "LogicalExpression")
    return (
      isScalarCopyValue(value.left, depth + 1) &&
      (logicalRightIsSkipped(value) || isScalarCopyValue(value.right, depth + 1))
    );
  if (value.type === "CallExpression")
    return SCALAR_REQUEST_READERS.has(
      h3Name(unwrapExpression(value.callee, TYPE_AND_PARENS)) ?? "",
    );
  if (value.type !== "Identifier") return false;
  const binding = lexicalBinding(value);
  return isLocalConst(binding) && isScalarCopyValue(binding.init, depth + 1);
}

function isFreshCopyValue(input: Node, depth = 0): boolean {
  if (depth > 5) return false;
  if (isScalarCopyValue(input)) return true;
  const value = unwrapExpression(input, TYPE_AND_PARENS);
  if (value.type === "ArrayExpression")
    return value.elements.every((element) => !element || isFreshCopyValue(element, depth + 1));
  if (value.type !== "ObjectExpression") return false;
  const keys = new Set<string>();
  return value.properties.every((property) => {
    if (property.type !== "Property" || property.kind !== "init") return false;
    const key = staticPropertyKey(property.key, property.computed);
    if (key === undefined || key === "__proto__" || keys.has(key)) return false;
    keys.add(key);
    return isFreshCopyValue(property.value, depth + 1);
  });
}

/** The declaration `node` resolves to in its own scope, or null for globals. */
function lexicalBinding(node: Node): Node | null | undefined {
  return resolveLexicalBinding(node);
}

function isConstDeclarator(binding: Node | null | undefined): binding is ConstDeclarator {
  if (binding?.type !== "VariableDeclarator" || binding.id.type !== "Identifier") return false;
  const declaration = parentOf(binding);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}

function isLocalConst(binding: Node | null | undefined): binding is ConstDeclarator {
  return (
    isConstDeclarator(binding) && parentOf(parentOf(binding))?.type !== "ExportNamedDeclaration"
  );
}

function keepsSourceSlots(
  binding: Node,
  object: ObjectExpression,
  snapshot: Node,
  copyPath?: Node[],
  allocation: Node = binding,
  depth = 0,
): boolean {
  if (depth > 5 || !isLocalConst(binding)) return false;

  let program: Node = binding;
  for (let parent = parentOf(program); parent; parent = parentOf(program)) program = parent;
  const name = binding.id.name;
  return scriptNodesOfType(program, "Identifier").every((node: NodeOf<"Identifier">) => {
    if (node.name !== name || node === binding.id) return true;
    const use = outerExpression(node);
    const parent = parentOf(use);
    if (isStaticKeyOf(parent, use)) return true;
    if (parent?.type === "MemberExpression" && !parent.computed && parent.property === use)
      return true;
    if (lexicalBinding(node) !== binding) return true;

    if (parent?.type === "VariableDeclarator" && parent.init === use)
      return keepsSourceSlots(parent, object, snapshot, copyPath, allocation, depth + 1);
    if (parent?.type === "MemberExpression" && parent.object === use) {
      const member = outerExpression(parent);
      const access = parentOf(member);
      if (
        access?.type === "AssignmentExpression" &&
        access.left === member &&
        isLaterStatement(access, snapshot, allocation)
      )
        return true;
      return !copyPath && isPlainPropertyRead(parent, access, object);
    }
    if (copyPath && (!parent || !copyPath.includes(parent))) return false;
    if (parent?.type === "SpreadElement") return parentOf(parent)?.type === "ObjectExpression";
    return (
      parent?.type === "CallExpression" &&
      isObjectAssign(parent.callee) &&
      parent.arguments.some((argument, index) => index > 0 && argument === use)
    );
  });
}

/** Whether `use` is the key of `parent`, a property, class member or type member, not computed. */
function isStaticKeyOf(parent: Node | undefined, use: Node) {
  return (
    !!parent &&
    "key" in parent &&
    parent.key === use &&
    !("computed" in parent && parent.computed) &&
    !("value" in parent && parent.value === use)
  );
}

// Unlike require-absolute-generated-paths' copy, stops at a parent that does not unwrap to `node`.
function outerExpression(node: Node): Node {
  let outer = node;
  for (
    let parent = parentOf(outer);
    parent && unwrapExpression(parent, TYPE_AND_PARENS) === node;
    parent = parentOf(outer)
  )
    outer = parent;
  return outer;
}

function isLaterStatement(write: Node, snapshot: Node, allocation: Node) {
  const statement = parentOf(write);
  const block = parentOf(parentOf(allocation));
  if (
    block?.type !== "BlockStatement" ||
    statement?.type !== "ExpressionStatement" ||
    parentOf(statement) !== block ||
    nearestFunctionOrProgram(write) !== nearestFunctionOrProgram(snapshot)
  )
    return false;
  let earlier = snapshot;
  for (let parent = parentOf(earlier); parent && parent !== block; parent = parentOf(earlier))
    earlier = parent;
  return (
    parentOf(earlier) === block &&
    (earlier.type === "ExpressionStatement" || earlier.type === "VariableDeclaration") &&
    earlier.end <= statement.start
  );
}

function isPlainPropertyRead(
  property: MemberExpression,
  consumer: Node | undefined,
  object: ObjectExpression,
) {
  const member = outerExpression(property);
  if (
    !consumer ||
    (consumer.type === "AssignmentExpression" && consumer.left === member) ||
    (consumer.type === "UnaryExpression" && consumer.operator === "delete") ||
    (consumer.type === "CallExpression" && consumer.callee === member) ||
    (consumer.type === "TaggedTemplateExpression" && consumer.tag === member) ||
    (consumer.type === "Property" && parentOf(consumer)?.type === "ObjectPattern") ||
    ["UpdateExpression", "AssignmentPattern", "RestElement", "ArrayPattern"].includes(
      consumer.type,
    ) ||
    ((consumer.type === "ForOfStatement" || consumer.type === "ForInStatement") &&
      consumer.left === member)
  )
    return false;
  const key = staticPropertyKey(property.property, property.computed);
  if (key === undefined) return false;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type === "SpreadElement") return false;
    const candidate = staticPropertyKey(property.key, property.computed);
    if (candidate === undefined) return false;
    if (candidate === key)
      return (
        property.kind === "init" &&
        (key !== "__proto__" || property.computed || property.shorthand || property.method)
      );
  }
  return false;
}

// Unlike core `propertyKey`, a computed identifier key resolves through a local const, and number,
// null and boolean literal keys have names.
function staticPropertyKey(
  node: Node | null | undefined,
  computed: boolean,
  depth = 0,
): string | undefined {
  const key = unwrapExpression(node, TYPE_AND_PARENS);
  if (key?.type === "Identifier") {
    if (!computed) return key.name;
    if (depth < 5) {
      const binding = lexicalBinding(key);
      if (isConstDeclarator(binding)) return staticPropertyKey(binding.init, true, depth + 1);
    }
  }
  if (key?.type === "TemplateLiteral" && !key.expressions.length)
    return key.quasis[0]?.value.cooked ?? undefined;
  if (key?.type === "Literal" && !("regex" in key))
    return String("bigint" in key ? key.bigint : key.value);
  return undefined;
}

function isNewMap(node: Node | null | undefined) {
  return (
    node?.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Map" &&
    !moduleNames(node).has("Map")
  );
}

// Takes the callee and resolves `Object` lexically; no-implicit-middleware-response's copy takes
// the call and resolves through scope analysis.
function isObjectAssign(callee: Node) {
  const node = unwrapExpression(callee, TYPE_AND_PARENS);
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "Object" &&
    !lexicalBinding(node.object) &&
    node.property.name === "assign"
  );
}

function holdsStoredRequestValue(value: Node) {
  const stored = unwrapExpression(value, TYPE_AND_PARENS);
  const sources: RequestValueSources = {
    isSource: (node: Node) =>
      node.type === "CallExpression" &&
      REQUEST_READERS.has(h3Name(unwrapExpression(node.callee, TYPE_AND_PARENS)) ?? ""),
    // The event a handler receives, or a parameter typed H3Event, except when it is only passed on
    // to another call: what that call returns is not known to depend on the request.
    parameter: (fn: Function | ArrowFunctionExpression, index: number, reference: Node) =>
      (isTypedEvent(fn.params[index]) || (index === 0 && isHandlerCallback(fn))) &&
      (reference === stored || !isCallArgument(reference)),
  };
  return holdsRequestValue(value, sources);
}

function isHandlerCallback(fn: Node) {
  let owner = parentOf(fn);
  // `defineEventHandler({ handler(event) {} })` and `{ handler: (event) => {} }`. A computed
  // `["handler"]` key does not count here.
  if (
    owner?.type === "Property" &&
    owner.value === fn &&
    !owner.computed &&
    propertyKey(owner.key, false) === "handler"
  )
    owner = parentOf(parentOf(owner));
  if (owner?.type !== "CallExpression") return false;
  const argument = unwrapExpression(owner.arguments.at(0), TYPE_AND_PARENS);
  if (argument !== fn && argument !== parentOf(parentOf(fn))) return false;
  return HANDLER_FACTORIES.has(h3Name(unwrapExpression(owner.callee, TYPE_AND_PARENS)) ?? "");
}

function isTypedEvent(param: ParamPattern | undefined) {
  const type =
    param && "typeAnnotation" in param ? param.typeAnnotation?.typeAnnotation : undefined;
  return (
    type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    type.typeName.name === "H3Event"
  );
}

function isCallArgument(reference: Node) {
  let node = reference;
  for (
    let parent = parentOf(node);
    parent && unwrapExpression(parent, TYPE_AND_PARENS) !== parent;
    parent = parentOf(node)
  )
    node = parent;
  const parent = parentOf(node);
  return (
    (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
    parent.arguments.some((argument) => argument === node)
  );
}
