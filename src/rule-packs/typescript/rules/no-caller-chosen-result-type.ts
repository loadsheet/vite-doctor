import { createRule, type RuleContext } from "../../../core/index.js";
import { fileScriptScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { collectTypeIdentifiers, report } from "./shared.js";
import { isNode, isNodeOf, parentOf, type Node, type NodeOf } from "../../../core/ast.js";
import type { TSType, TSTypeParameter } from "oxc-parser";

const ruleId = "typescript/evidence/no-caller-chosen-result-type";
const functionTypes: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "TSCallSignatureDeclaration",
  "TSConstructSignatureDeclaration",
  "TSConstructorType",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
  "TSFunctionType",
  "TSMethodSignature",
]);

type FunctionLike = NodeOf<
  | "ArrowFunctionExpression"
  | "FunctionDeclaration"
  | "FunctionExpression"
  | "TSCallSignatureDeclaration"
  | "TSConstructSignatureDeclaration"
  | "TSConstructorType"
  | "TSDeclareFunction"
  | "TSEmptyBodyFunctionExpression"
  | "TSFunctionType"
  | "TSMethodSignature"
>;

function isFunctionLike(node: Node): node is FunctionLike {
  return functionTypes.has(node.type);
}

export const noCallerChosenResultType = createRule({
  meta: {
    id: "typescript/evidence/no-caller-chosen-result-type",
    title: "Do not let callers invent result types",
    description:
      "Reject function type parameters used in the result type without appearing in any input.",
    why: "A generic result type needs evidence from an argument or an owning type. When a function returns a caller-selected type without receiving that evidence, calls such as parse<User>() ask TypeScript to trust a claim the implementation cannot verify. A type parameter that appears anywhere in a parameter type, including a callback's parameters, counts as evidence, because TypeScript infers it from the argument.",
    recommendedReplacement:
      "Accept a parser, schema, constructor, or typed input that determines the result type.",
    examples: [
      {
        title: "Pass the parser that proves the result",
        language: "ts",
        invalid: "function parse<T>(text: string): T { return JSON.parse(text) }",
        valid:
          "function parse<T>(text: string, schema: Schema<T>): T { return schema.parse(JSON.parse(text)) }",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "proven",
    fixable: "structural-review",
    docsUrl: "https://www.typescriptlang.org/docs/handbook/2/generics.html",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    let resolveLocalType: LocalTypes["resolve"] | undefined;
    const visitFunction = (node: FunctionLike) => {
      if (node.type === "TSFunctionType" && isConditionalTypeOperand(node)) return;
      const typeParameters = node.typeParameters?.params ?? [];
      const returnType = node.returnType?.typeAnnotation;
      if (!typeParameters.length || !returnType) return;
      const inputTypes = new Set<string>();
      for (const parameter of node.params) {
        collectTypeIdentifiers(parameter, inputTypes);
      }
      expandInputEvidence(inputTypes, typeParameters);
      resolveLocalType ??= localTypeResolver(ctx);
      const resultTypes = unprovenResultTypes(returnType, resolveLocalType);
      for (const parameter of typeParameters) {
        const name = parameter.name.name;
        if (!resultTypes.has(name) || inputTypes.has(name)) continue;
        report(
          ctx,
          parameter,
          ruleId,
          `Type parameter "${name}" affects the result but no input provides evidence for it.`,
          "Accept a schema, parser, constructor, or typed value that determines the result type.",
        );
      }
    };
    return {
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

type LocalType = NodeOf<"TSInterfaceDeclaration" | "TSTypeAliasDeclaration">;
type LocalTypes = {
  resolve: (identifier: NodeOf<"Identifier">) => LocalType | undefined;
  results: Map<LocalType, Set<string>>;
};

// Interfaces and type aliases declared once at the top of the file.
function localTypeResolver(ctx: RuleContext): LocalTypes["resolve"] {
  const program = ctx.file.scriptAst;
  const found = new Map<string, LocalType[]>();
  for (const statement of isNodeOf(program, "Program") ? program.body : []) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (
      (declaration?.type === "TSInterfaceDeclaration" ||
        declaration?.type === "TSTypeAliasDeclaration") &&
      declaration.id.name
    )
      found.set(declaration.id.name, [...(found.get(declaration.id.name) ?? []), declaration]);
  }
  let references: Map<number, ScopeReference> | undefined;
  return (identifier) => {
    const declarations = found.get(identifier.name);
    if (declarations?.length !== 1) return;
    if (!references) {
      references = new Map();
      for (const reference of fileScriptScope(ctx)?.references.values() ?? []) {
        if (reference.isTypeReference) references.set(reference.identifier.range[0], reference);
      }
    }
    const definitions = references
      .get(identifier.start)
      ?.resolved?.defs.filter((definition) => definition.isTypeDefinition);
    if (definitions?.length === 1 && definitions[0]?.name.range[0] === declarations[0].id.start)
      return declarations[0];
  };
}

function unprovenResultTypes(node: TSType, resolve: LocalTypes["resolve"]): Set<string> {
  const local: LocalTypes = { resolve, results: new Map() };
  let changed: boolean;
  let result: Set<string>;
  do {
    changed = false;
    result = collectUnprovenResultTypeIdentifiers(node, new Set(), local);
    for (const [type, known] of local.results) {
      const body =
        type.type === "TSInterfaceDeclaration" ? [type.body, type.extends] : type.typeAnnotation;
      const size = known.size;
      const discovered = collectUnprovenResultTypeIdentifiers(body, new Set(), local);
      for (const name of discovered) known.add(name);
      changed ||= known.size !== size;
    }
  } while (changed);
  return result;
}

function localResultEvidence(local: LocalTypes, type: LocalType): Set<string> {
  let evidence = local.results.get(type);
  if (!evidence) local.results.set(type, (evidence = new Set()));
  return evidence;
}

function collectUnprovenResultTypeIdentifiers(
  node: unknown,
  names: Set<string>,
  local?: LocalTypes,
): Set<string> {
  if (!node || typeof node !== "object") return names;
  if (Array.isArray(node)) {
    for (const child of node) collectUnprovenResultTypeIdentifiers(child, names, local);
    return names;
  }
  if (isNode(node)) {
    if (isFunctionLike(node)) {
      const callableResults = collectUnprovenResultTypeIdentifiers(
        node.returnType?.typeAnnotation,
        new Set(),
        local,
      );
      const callableInputs = new Set<string>();
      for (const parameter of node.params) collectTypeIdentifiers(parameter, callableInputs);
      const typeParameters = node.typeParameters?.params ?? [];
      expandInputEvidence(callableInputs, typeParameters, true);
      for (const parameter of typeParameters) {
        callableResults.delete(parameter.name.name);
      }
      for (const name of callableResults) {
        if (!callableInputs.has(name)) names.add(name);
      }
      return names;
    }
    if (node.type === "TSConditionalType") {
      collectUnprovenResultTypeIdentifiers(node.checkType, names);
      collectUnprovenResultTypeIdentifiers(node.extendsType, names);
      return collectUnprovenResultTypeIdentifiers([node.trueType, node.falseType], names, local);
    }
    if (
      node.type === "TSIndexedAccessType" ||
      (node.type === "TSTypeOperator" && node.operator === "keyof")
    ) {
      local = undefined;
    }
    if (node.type === "TSTypeReference" || node.type === "TSInterfaceHeritage") {
      const typeName = node.type === "TSTypeReference" ? node.typeName : node.expression;
      if (node.type === "TSTypeReference" && typeName.type === "Identifier")
        names.add(typeName.name);
      const typeArguments = node.typeArguments?.params ?? [];
      const declaration =
        local && typeName.type === "Identifier" && typeArguments.length
          ? local.resolve(typeName)
          : undefined;
      const parameters = declaration?.typeParameters?.params;
      if (local && declaration && parameters?.length) {
        const unproven = new Set(localResultEvidence(local, declaration));
        for (let index = parameters.length - 1; index >= typeArguments.length; index--) {
          const parameter = parameters[index];
          if (parameter.default && unproven.has(parameter.name.name)) {
            collectUnprovenResultTypeIdentifiers(parameter.default, unproven);
          }
        }
        typeArguments.forEach((argument, index) => {
          const parameter = parameters.at(index);
          if (!parameter || unproven.has(parameter.name.name))
            collectUnprovenResultTypeIdentifiers(argument, names);
        });
        return names;
      }
      return collectUnprovenResultTypeIdentifiers(typeArguments, names);
    }
    if (node.type === "Identifier" && parentOf(node)?.type === "TSTypeQuery") {
      names.add(node.name);
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "__doctorParent" || key === "parent") continue;
    collectUnprovenResultTypeIdentifiers(value, names, local);
  }
  return names;
}

function isConditionalTypeOperand(node: Node): boolean {
  let current = node;
  let parent = parentOf(current);
  while (parent?.type === "TSParenthesizedType") {
    current = parent;
    parent = parentOf(current);
  }
  return (
    parent?.type === "TSConditionalType" &&
    (parent.checkType === current || parent.extendsType === current)
  );
}

function expandInputEvidence(
  inputTypes: Set<string>,
  typeParameters: TSTypeParameter[],
  includeOuterTypes = false,
): void {
  const parametersByName = new Map<string, TSTypeParameter>();
  for (const parameter of typeParameters) {
    parametersByName.set(parameter.name.name, parameter);
  }

  const pending = [...inputTypes];
  while (pending.length) {
    const name = pending.pop();
    if (!name) continue;
    const constraint = parametersByName.get(name)?.constraint;
    if (!constraint) continue;
    for (const dependency of collectTypeIdentifiers(constraint)) {
      if ((!includeOuterTypes && !parametersByName.has(dependency)) || inputTypes.has(dependency))
        continue;
      inputTypes.add(dependency);
      pending.push(dependency);
    }
  }
}
