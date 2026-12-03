import type { ArrowFunctionExpression, Function as OxcFunction } from "oxc-parser";
import { createRule } from "../../../core/index.js";
import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import { isTypeAssertion, parameterType, report } from "./shared.js";

import { createLocalEvidence, expression } from "./local-evidence.js";
import { createTypeAliasResolver } from "./type-aliases.js";
import { isNode, parentOf, type Node, type NodeOf } from "../../../core/ast.js";

const ruleId = "typescript/evidence/no-object-parameters";
type LocalEvidence = ReturnType<typeof createLocalEvidence>;
// OxcFunction: its `type` is a union, so NodeOf<"FunctionDeclaration"> is never.
type FunctionLike =
  | OxcFunction
  | ArrowFunctionExpression
  | NodeOf<
      | "TSCallSignatureDeclaration"
      | "TSConstructSignatureDeclaration"
      | "TSConstructorType"
      | "TSFunctionType"
      | "TSMethodSignature"
    >;

export const noObjectParameters = createRule({
  meta: {
    id: "typescript/evidence/no-object-parameters",
    title: "Use concrete input contracts instead of object",
    description: "Reject function parameters typed as the broad object type.",
    why: "The object type proves only that a value is not primitive. It gives the function no usable property contract and usually postpones parsing until after the input has crossed its owner boundary.",
    recommendedReplacement:
      "Accept a named owner type or parse unknown input before calling the function.",
    examples: [
      {
        title: "Name the accepted contract",
        language: "ts",
        invalid: "function save(value: object) {}",
        valid: "function save(value: SavedRecord) {}",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://github.com/dmmulroy/anti-slop#no-object-parameters",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    let evidence: LocalEvidence;
    let resolver: ReturnType<typeof createTypeAliasResolver>;
    const visitFunction = (node: FunctionLike) => {
      for (const parameter of node.params) {
        const annotation = parameterType(parameter);
        if (!annotation || !resolver.resolvesToKeyword(annotation, "TSObjectKeyword")) continue;
        if (usedOnlyAsAnyObject(node, parameter, evidence)) continue;
        report(
          ctx,
          annotation,
          ruleId,
          "This parameter accepts the broad object type without describing the properties the function owns.",
          "Replace object with a named input type, or parse unknown input before this call.",
        );
      }
    };
    return {
      Program(node) {
        resolver = createTypeAliasResolver(node);
        evidence = createLocalEvidence(node);
      },
      ArrowFunctionExpression: visitFunction,
      FunctionDeclaration: visitFunction,
      FunctionExpression: visitFunction,
      TSCallSignatureDeclaration: visitFunction,
      TSConstructSignatureDeclaration: visitFunction,
      TSConstructorType: visitFunction,
      TSDeclareFunction: visitFunction,
      TSEmptyBodyFunctionExpression: visitFunction,
      TSFunctionType: visitFunction,
      TSMethodSignature: visitFunction,
    };
  },
});

const COLLECTION_KEY_METHODS = new Set(["get", "set", "has", "delete", "add"]);
const OBJECT_REFLECTION = new Set([
  "keys",
  "values",
  "entries",
  "getOwnPropertyNames",
  "getOwnPropertySymbols",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getPrototypeOf",
  "defineProperty",
  "defineProperties",
  "hasOwn",
  "isFrozen",
  "isSealed",
  "isExtensible",
  "freeze",
  "seal",
  "preventExtensions",
]);

// `object` is the exact contract for a value that is only a WeakMap or WeakSet key, a Reflect or
// Object reflection argument, the right side of `in`, a JSON.stringify argument, an `unknown`
// binding, or the source of keys the function first probes with `in`: none of them reads a property
// the caller has to promise.
function usedOnlyAsAnyObject(fn: FunctionLike, parameter: Node, evidence: LocalEvidence): boolean {
  const binding = parameter.type === "AssignmentPattern" ? parameter.left : parameter;
  if (binding.type !== "Identifier" || !("body" in fn) || !fn.body) return false;
  const uses: NodeOf<"Identifier">[] = [];
  const visit = (node: unknown) => {
    if (!isNode(node)) return;
    if (
      node.type === "Identifier" &&
      node.name === binding.name &&
      isValueReference(node) &&
      evidence.binding(node)?.node === binding
    )
      uses.push(node);
    for (const key of getNodeVisitorKeys(node)) {
      const value: unknown = Reflect.get(node, key);
      for (const child of Array.isArray(value) ? value : [value]) visit(child);
    }
  };
  visit(fn.body);
  return uses.length > 0 && uses.every((use) => isAnyObjectUse(unwrap(use), binding, evidence));
}

function unwrap(node: Node): Node {
  let parent = parentOf(node);
  while (parent?.type === "TSNonNullExpression" || parent?.type === "ParenthesizedExpression") {
    node = parent;
    parent = parentOf(node);
  }
  return node;
}

function isValueReference(node: Node): boolean {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
    return false;
  if (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
    return false;
  return parent?.type !== "TSTypeQuery" && parent?.type !== "TSQualifiedName";
}

function isAnyObjectUse(
  current: Node,
  binding: NodeOf<"Identifier">,
  evidence: LocalEvidence,
  mutableAlias = false,
): boolean {
  const parent = parentOf(current);
  if (parent?.type === "BinaryExpression")
    return parent.operator === "in" && parent.right === current;
  if (parent?.type === "MemberExpression" && parent.object === current) {
    const outer = parentOf(unwrap(parent));
    return (
      !mutableAlias &&
      !evidence.written(parent) &&
      !(outer?.type === "UnaryExpression" && outer.operator === "delete") &&
      keyIsGuarded(parent, memberKey(parent), binding, evidence)
    );
  }
  if (isTypeAssertion(parent) && parent.expression === current)
    return !mutableAlias && readsOnlyGuardedUnknownKeys(parent, binding, evidence);
  if (parent?.type === "VariableDeclarator" && parent.init === current)
    return (
      parent.id.type === "Identifier" &&
      parent.id.typeAnnotation?.typeAnnotation.type === "TSUnknownKeyword" &&
      isOpaqueAlias(parent.id, evidence)
    );
  if (parent?.type !== "CallExpression" || parent.arguments[0] !== current) return false;
  const callee = parent.callee;
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  const method = callee.property.name;
  const receiver = callee.object;
  if (receiver.type === "Identifier" && receiver.name === "Reflect" && !evidence.binding(receiver))
    return true;
  if (receiver.type === "Identifier" && receiver.name === "Object" && !evidence.binding(receiver))
    return OBJECT_REFLECTION.has(method);
  if (receiver.type === "Identifier" && receiver.name === "JSON" && !evidence.binding(receiver))
    return method === "stringify";
  if (!COLLECTION_KEY_METHODS.has(method)) return false;
  const collectionBinding = evidence.binding(receiver);
  if (!collectionBinding || collectionBinding.written) return false;
  const init = expression(collectionBinding.init, true);
  const constructed =
    init?.type === "NewExpression" &&
    init.callee.type === "Identifier" &&
    !evidence.binding(init.callee)
      ? init.callee.name
      : undefined;
  const collection = ["Map", "WeakMap", "Set", "WeakSet"].find(
    (name) => constructed === name || evidence.globalType(collectionBinding.annotation, name),
  );
  return ["Map", "WeakMap"].includes(collection ?? "")
    ? method !== "add"
    : ["Set", "WeakSet"].includes(collection ?? "") && ["has", "delete", "add"].includes(method);
}

// Not memberName: a computed key goes through literalKey (sees through `!`, `satisfies`; numbers count).
function memberKey(node: NodeOf<"MemberExpression">): string | undefined {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  return node.computed ? literalKey(node.property) : undefined;
}

function literalKey(node: Node | null | undefined): string | undefined {
  const literal = expression(node);
  if (literal?.type === "Literal" && ["string", "number"].includes(typeof literal.value))
    return String(literal.value);
  return undefined;
}

function keyIsGuarded(
  use: Node,
  key: string | undefined,
  binding: NodeOf<"Identifier">,
  evidence: LocalEvidence,
): boolean {
  return (
    key !== undefined &&
    hasGuard(
      use,
      (test, truthy) =>
        truthy &&
        test.type === "BinaryExpression" &&
        test.operator === "in" &&
        evidence.binding(test.right)?.node === binding &&
        literalKey(test.left) === key,
    )
  );
}

function readsOnlyGuardedUnknownKeys(
  assertion: NodeOf<"TSAsExpression" | "TSTypeAssertion">,
  binding: NodeOf<"Identifier">,
  evidence: LocalEvidence,
) {
  const type = assertion.typeAnnotation;
  return (
    type.type === "TSTypeLiteral" &&
    type.members.length > 0 &&
    type.members.every(
      (member) =>
        member.type === "TSPropertySignature" &&
        !member.computed &&
        member.typeAnnotation?.typeAnnotation.type === "TSUnknownKeyword" &&
        keyIsGuarded(
          assertion,
          member.key.type === "Identifier" || member.key.type === "PrivateIdentifier"
            ? member.key.name
            : literalKey(member.key),
          binding,
          evidence,
        ),
    )
  );
}

function isOpaqueAlias(binding: NodeOf<"Identifier">, evidence: LocalEvidence): boolean {
  const references = evidence.references(binding).filter(isValueReference);
  const writes = references.filter(evidence.written);
  if (writes.length > 1) return false;
  const write = writes.at(0);
  const assignment = write && parentOf(write);
  if (
    write &&
    (assignment?.type !== "AssignmentExpression" ||
      assignment.operator !== "=" ||
      assignment.left !== write ||
      !isGuardedProjection(assignment.right, binding, evidence))
  )
    return false;
  const assigned =
    assignment?.type === "AssignmentExpression" ? expression(assignment.right) : undefined;

  return references.every((reference) => {
    if (reference === write) return true;
    const use = unwrap(reference);
    const parent = parentOf(use);
    if (parent?.type === "UnaryExpression" && ["typeof", "!"].includes(parent.operator))
      return true;
    if (parent?.type === "LogicalExpression" && parent.operator === "&&" && parent.left === use)
      return true;
    if (nullComparison(parent, binding, evidence) !== undefined) return true;
    if (parent?.type === "ReturnStatement") return true;
    if (
      parent?.type === "ConditionalExpression" &&
      parent.test !== use &&
      parentOf(unwrap(parent))?.type === "ReturnStatement"
    )
      return true;
    if (isAnyObjectUse(use, binding, evidence, !!write)) return true;
    if (parent?.type !== "TSAsExpression") return false;
    const member = parentOf(unwrap(parent));
    return (!write || member === assigned) && isGuardedProjection(member, binding, evidence);
  });
}

function isGuardedProjection(
  node: Node | null | undefined,
  binding: NodeOf<"Identifier">,
  evidence: LocalEvidence,
): boolean {
  const member = expression(node);
  if (member?.type !== "MemberExpression" || !member.computed) return false;
  const assertion = expression(member.object);
  if (
    assertion.type !== "TSAsExpression" ||
    evidence.binding(assertion.expression)?.node !== binding
  )
    return false;
  const type = assertion.typeAnnotation;
  if (type.type !== "TSTypeReference" || !evidence.globalType(type, "Record")) return false;
  // `Record` may have no arguments, which the array type does not show.
  const params = type.typeArguments?.params ?? [];
  const key = params.at(0);
  const value = params.at(1);
  if (key?.type !== "TSStringKeyword" || value?.type !== "TSUnknownKeyword") return false;
  return (
    hasGuard(member, (test, truthy) => nullComparison(test, binding, evidence) === !truthy) &&
    hasGuard(member, (test, truthy) => {
      if (test.type !== "BinaryExpression") return false;
      if (!(truthy ? ["===", "=="] : ["!==", "!="]).includes(test.operator)) return false;
      const [typeofNode, literal] =
        test.right.type === "Literal" ? [test.left, test.right] : [test.right, test.left];
      return (
        typeofNode.type === "UnaryExpression" &&
        typeofNode.operator === "typeof" &&
        evidence.binding(typeofNode.argument)?.node === binding &&
        literal.type === "Literal" &&
        literal.value === "object"
      );
    })
  );
}

function nullComparison(
  test: Node | null | undefined,
  binding: NodeOf<"Identifier">,
  evidence: LocalEvidence,
): boolean | undefined {
  if (test?.type !== "BinaryExpression" || !["==", "===", "!=", "!=="].includes(test.operator))
    return undefined;
  const [value, literal] =
    test.right.type === "Literal" ? [test.left, test.right] : [test.right, test.left];
  if (
    literal.type !== "Literal" ||
    literal.value !== null ||
    evidence.binding(value)?.node !== binding
  )
    return undefined;
  return test.operator.startsWith("=");
}

function hasGuard(use: Node, proves: (test: Node, truthy: boolean) => boolean): boolean {
  function fromCondition(condition: Node, truthy: boolean): boolean {
    const test = expression(condition);
    if (test.type === "UnaryExpression" && test.operator === "!")
      return fromCondition(test.argument, !truthy);
    if (test.type === "LogicalExpression" && test.operator === (truthy ? "&&" : "||"))
      return fromCondition(test.left, truthy) || fromCondition(test.right, truthy);
    return proves(test, truthy);
  }

  for (
    let child = use, parent = parentOf(child);
    parent;
    child = parent, parent = parentOf(child)
  ) {
    if (/Function|MethodDefinition|StaticBlock|^(For|While|DoWhile)/.test(parent.type))
      return false;
    if (
      (parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
      (parent.consequent === child || parent.alternate === child) &&
      fromCondition(parent.test, parent.consequent === child)
    )
      return true;
    if (
      parent.type === "LogicalExpression" &&
      parent.right === child &&
      ["&&", "||"].includes(parent.operator) &&
      fromCondition(parent.left, parent.operator === "&&")
    )
      return true;
    if (parent.type !== "BlockStatement") continue;
    for (const statement of parent.body) {
      if (statement === child) break;
      if (statement.type !== "IfStatement") continue;
      if (exits(statement.consequent) && fromCondition(statement.test, false)) return true;
      if (exits(statement.alternate) && fromCondition(statement.test, true)) return true;
    }
  }
  return false;
}

function exits(node: Node | null | undefined): boolean {
  return node?.type === "BlockStatement"
    ? exits(node.body.at(-1))
    : ["ReturnStatement", "ThrowStatement", "ContinueStatement"].includes(node?.type ?? "");
}
