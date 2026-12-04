import { scopeNode, type Node, type NodeOf } from "../../../../core/ast.js";
import type { RuleContext } from "../../../../core/index.js";
import { scriptMayName, type ScopeVariable } from "../../../../core/internal/script-scope.js";
import { createRule, namePattern } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";
import { matchesPrefix, templateWrites, type PropertyPath } from "./template-reads.js";
import {
  constBinding,
  indexedScript,
  memberName,
  propertyName,
  scopeAstNode,
  unwrapTs,
  valueParent,
  vueApiCall,
  type IndexedScript,
  type ScopeAstNode,
  type ScopeTreeNode,
} from "./vue-api.js";

const RULE_ID = "vue/watch/no-property-read-source";
const WATCH = new Set(["watch"]);
const REACTIVE = new Set(["reactive"]);

interface PropertySource {
  node: ScopeAstNode;
  text: string;
}

/**
 * `watch(props.user, cb)` hands watch() the property's current value, not a way to read it again.
 * Only report known primitives; refs, reactive objects and getters can already be valid sources.
 */
export const noPropertyReadWatchSource = createRule({
  meta: {
    id: RULE_ID,
    title: "Watch a reactive property through a getter",
    category: "watchers",
    severity: "error",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/watchers.html#watch-source-types",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (!scriptMayName(ctx, namePattern([...WATCH]))) return;
    return {
      Program() {
        for (const source of propertySources(ctx)) {
          ctx.report(
            diagnostics.VUE0050({
              why: `watch(${source.text}, ...) reads the property once and passes its current primitive value. Vue cannot track changes to the property from that value.`,
              fix: `Pass a getter: watch(() => ${source.text}, ...).`,
            }),
            {
              ruleId: RULE_ID,
              severity: "error",
              category: "watchers",
              file: ctx.file.path,
              range: ctx.range(source.node.range[0], source.node.range[1]),
              fix: {
                kind: "suggestion",
                message: "Wrap the source in a getter.",
                edits: [
                  {
                    range: { start: source.node.range[0], end: source.node.range[1] },
                    text: `() => ${source.text}`,
                  },
                ],
              },
            },
          );
        }
      },
    };
  },
});

function propertySources(ctx: RuleContext): PropertySource[] {
  const script = indexedScript(ctx);
  if (!script) return [];
  const result: PropertySource[] = [];
  try {
    for (const call of script.nodes("CallExpression")) {
      if (!vueApiCall(script, call.callee, WATCH)) continue;
      const source = unwrapTs(call.arguments.at(0));
      const candidates = source?.type === "ArrayExpression" ? source.elements : [source];
      for (const candidate of candidates) {
        if (!candidate || !isPrimitiveProperty(ctx, script, unwrapTs(candidate))) continue;
        const node = scopeAstNode(candidate);
        result.push({ node, text: ctx.file.text.slice(node.range[0], node.range[1]) });
      }
    }
  } catch {
    // Scope analysis can throw on a script it cannot analyze; the file then has no sources.
    return [];
  }
  return result;
}

function isPrimitiveProperty(
  ctx: RuleContext,
  script: IndexedScript,
  node: Node | null | undefined,
): boolean {
  const path: string[] = [];
  let current = node;
  if (current?.type === "ChainExpression") current = current.expression;
  if (current?.type !== "MemberExpression") return false;
  while (current.type === "MemberExpression") {
    const name = memberName(current);
    if (name === undefined || /^\d+$/.test(name)) return false;
    path.unshift(name);
    current = unwrapTs(current.object);
  }
  if (current.type !== "Identifier") return false;
  const variable = script.references.get(current)?.resolved;
  const definition = variable?.defs.at(0);
  if (!variable || variable.defs.length !== 1 || definition?.type !== "Variable") return false;
  const declarator = scopeNode(definition.node);
  if (declarator.type !== "VariableDeclarator") return false;
  if (constBinding(script, declarator) !== variable) return false;
  const init = unwrapTs(declarator.init);
  if (init?.type === "CallExpression" && isDefineProps(script, init))
    return isPrimitiveProp(script, init, path);
  if (init?.type !== "CallExpression" || !vueApiCall(script, init.callee, REACTIVE)) return false;
  let value: Node | undefined = init.arguments.at(0);
  for (const key of path) value = dataProperties(value)?.get(key);
  return isPrimitiveLiteral(value) && stableProperty(ctx, script, variable, current.name, path);
}

/** `defineProps()` or `withDefaults(defineProps(), ...)`, the compiler macros. */
function isDefineProps(script: IndexedScript, node: Node | null | undefined): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = unwrapTs(node.callee);
  if (callee.type !== "Identifier" || script.references.get(callee)?.resolved) return false;
  if (callee.name === "withDefaults") return isDefineProps(script, unwrapTs(node.arguments.at(0)));
  return callee.name === "defineProps";
}

const PRIMITIVE_TYPES = new Set([
  "TSStringKeyword",
  "TSNumberKeyword",
  "TSBooleanKeyword",
  "TSBigIntKeyword",
  "TSSymbolKeyword",
  "TSNullKeyword",
  "TSUndefinedKeyword",
  "TSVoidKeyword",
]);
const PRIMITIVE_CONSTRUCTORS = new Set(["String", "Number", "Boolean", "BigInt", "Symbol"]);

function isPrimitiveProp(
  script: IndexedScript,
  outer: NodeOf<"CallExpression">,
  path: string[],
): boolean {
  let call = outer;
  const callee = unwrapTs(call.callee);
  if (callee.type === "Identifier" && callee.name === "withDefaults") {
    const defaults = dataProperties(call.arguments.at(1));
    const first = path.at(0);
    if (
      !defaults ||
      (first !== undefined && defaults.has(first) && !isPrimitiveLiteral(defaults.get(first)))
    )
      return false;
    const inner = unwrapTs(call.arguments.at(0));
    if (inner?.type !== "CallExpression") return false;
    call = inner;
  }
  const typeArgument = call.typeArguments?.params.at(0);
  if (typeArgument) {
    let type: Node | undefined = typeArgument;
    for (const key of path) {
      if (type?.type !== "TSTypeLiteral") return false;
      type = propertyType(type, key);
    }
    return isPrimitiveType(type);
  }
  const key = path.at(0);
  if (path.length !== 1 || key === undefined) return false;
  const declaration = dataProperties(call.arguments.at(0))?.get(key);
  const options = dataProperties(declaration);
  if (options?.has("default") && !isPrimitiveLiteral(options.get("default"))) return false;
  const constructor = unwrapTs(options ? options.get("type") : declaration);
  return (
    constructor?.type === "Identifier" &&
    PRIMITIVE_CONSTRUCTORS.has(constructor.name) &&
    !script.references.get(constructor)?.resolved
  );
}

/** The type of the non-computed member `key` of a type literal. */
function propertyType(literal: NodeOf<"TSTypeLiteral">, key: string): Node | undefined {
  for (const member of literal.members) {
    if (
      member.type === "TSPropertySignature" &&
      !member.computed &&
      propertyName(member.key) === key
    )
      return member.typeAnnotation?.typeAnnotation;
  }
  return undefined;
}

function isPrimitiveType(node: Node | null | undefined): boolean {
  return (
    (node !== undefined && node !== null && PRIMITIVE_TYPES.has(node.type)) ||
    (node?.type === "TSLiteralType" && isPrimitiveLiteral(node.literal)) ||
    (node?.type === "TSUnionType" && node.types.every(isPrimitiveType))
  );
}

function isPrimitiveLiteral(input: Node | null | undefined): boolean {
  const node = unwrapTs(input);
  return (
    node?.type === "TemplateLiteral" ||
    (node?.type === "UnaryExpression" &&
      (node.operator === "-" || node.operator === "+") &&
      node.argument.type === "Literal" &&
      typeof node.argument.value === "number") ||
    (node?.type === "Literal" &&
      (node.value === null ||
        ["boolean", "bigint", "number", "string"].includes(typeof node.value)))
  );
}

function dataProperties(input: Node | null | undefined): Map<string, Node> | undefined {
  const node = unwrapTs(input);
  if (node?.type !== "ObjectExpression") return undefined;
  const properties = new Map<string, Node>();
  for (const property of node.properties) {
    if (property.type !== "Property" || property.kind !== "init" || property.computed)
      return undefined;
    const { key } = property;
    const name =
      key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
    if (name === "__proto__") return undefined;
    properties.set(String(name), property.value);
  }
  return properties;
}

function writesPrimitive(node: Node | undefined): boolean {
  return (
    node?.type === "UpdateExpression" ||
    (node?.type === "AssignmentExpression" &&
      node.operator === "=" &&
      isPrimitiveLiteral(node.right))
  );
}

function stableProperty(
  ctx: RuleContext,
  script: IndexedScript,
  variable: ScopeVariable,
  name: string,
  path: PropertyPath,
): boolean {
  if (
    templateWrites(ctx, name).some(
      (write) =>
        matchesPrefix(write.path, path) &&
        (write.path.length !== path.length || !writesPrimitive(write.operation)),
    )
  )
    return false;
  for (const reference of variable.references) {
    if (reference.init) continue;
    const used: (string | undefined)[] = [];
    let node: Node | ScopeTreeNode = reference.identifier;
    for (;;) {
      const [parent, child]: [ScopeAstNode | undefined, ScopeAstNode] = valueParent(script, node);
      if (parent?.type !== "MemberExpression" || parent.object !== child) {
        if (!matchesPrefix(used, path)) break;
        if (used.length < path.length) return false;
        if (
          (parent?.type === "AssignmentExpression" && parent.left === child) ||
          (parent?.type === "UpdateExpression" && parent.argument === child)
        ) {
          if (!writesPrimitive(parent)) return false;
        } else if (
          (parent?.type === "UnaryExpression" &&
            parent.operator === "delete" &&
            parent.argument === child) ||
          (parent?.type === "Property" &&
            parent.value === child &&
            script.parent(parent)?.type === "ObjectPattern") ||
          parent?.type === "ArrayPattern" ||
          parent?.type === "RestElement" ||
          parent?.type === "AssignmentPattern" ||
          ((parent?.type === "ForInStatement" || parent?.type === "ForOfStatement") &&
            parent.left === child)
        )
          return false;
        break;
      }
      used.push(memberName(parent));
      node = parent;
    }
  }
  return true;
}
