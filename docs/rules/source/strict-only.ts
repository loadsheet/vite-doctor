import type {
  ArrayExpressionElement,
  ImportDeclaration,
  Node,
  Program,
  Statement,
} from "oxc-parser";
import { dirname, join } from "pathe";
import { findMetaObjects, loadParser, parseModule } from "./ast.js";
import { repoRoot } from "./repo.js";

const strictOnlyRuleIndexes = [
  "src/rule-packs/nitro/rules/index.ts",
  "src/rule-packs/nuxt/rules/nuxt/index.ts",
  "src/rule-packs/typescript/rules/index.ts",
  "src/rule-packs/vite/rules/index.ts",
  "src/rule-packs/vue/rules/vue/index.ts",
];

let cachedStrictOnlyRuleIds: Set<string> | null = null;

export function getStrictOnlyRuleIds() {
  cachedStrictOnlyRuleIds ??= new Set(
    strictOnlyRuleIndexes.flatMap((file) => [...strictOnlyRuleIdsFromIndex(join(repoRoot, file))]),
  );
  return cachedStrictOnlyRuleIds;
}

/** Maps each top-level array variable, or `[...].map(...)` variable, to its elements. */
function collectArrays(ast: Program) {
  const arrays = new Map<string, ArrayExpressionElement[]>();
  for (const statement of ast.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const init = declarator.init;
      if (init?.type === "ArrayExpression") arrays.set(declarator.id.name, init.elements);
      else if (
        init?.type === "CallExpression" &&
        init.callee.type === "MemberExpression" &&
        init.callee.property.type === "Identifier" &&
        init.callee.property.name === "map" &&
        init.callee.object.type === "ArrayExpression"
      )
        arrays.set(declarator.id.name, init.callee.object.elements);
    }
  }
  return arrays;
}

/** Collects the identifiers an array lists, following spreads of other arrays. */
function collectNames(
  arrays: Map<string, ArrayExpressionElement[]>,
  name: string,
  seen = new Set<string>(),
): Set<string> {
  if (seen.has(name)) return new Set();
  seen.add(name);
  const result = new Set<string>();
  for (const element of arrays.get(name) ?? []) {
    if (element?.type === "Identifier") result.add(element.name);
    else if (element?.type === "SpreadElement" && element.argument.type === "Identifier")
      for (const nested of collectNames(arrays, element.argument.name, seen)) result.add(nested);
  }
  return result;
}

/** Names of the rules an index lists as strict only: its strict array minus its recommended one. */
function strictOnlyNames(ast: Program) {
  const arrays = collectArrays(ast);
  const strictName = ["strictOnlyRules", "strictRules", "rules"].find((name) => arrays.has(name));
  if (!strictName) return new Set<string>();
  const recommendedName = ["recommendedRules", "recommended"].find((name) => arrays.has(name));
  const names = collectNames(arrays, strictName);
  if (recommendedName) for (const name of collectNames(arrays, recommendedName)) names.delete(name);
  return names;
}

function importedNames(statement: ImportDeclaration, names: Set<string>) {
  return new Set(
    statement.specifiers
      .filter((specifier) => names.has(specifier.local.name))
      .map((specifier) =>
        specifier.type === "ImportSpecifier" && specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.local.name,
      ),
  );
}

function isStringConstantDeclaration(statement: Statement) {
  return (
    statement.type === "VariableDeclaration" &&
    statement.kind === "const" &&
    statement.declarations.every(
      (declarator) =>
        declarator.init?.type === "Literal" && typeof declarator.init.value === "string",
    )
  );
}

function declares(declaration: Node | null, names: Set<string>) {
  return (
    declaration?.type === "VariableDeclaration" &&
    declaration.declarations.some(
      (declarator) => declarator.id.type === "Identifier" && names.has(declarator.id.name),
    )
  );
}

function strictOnlyRuleIdsFromIndex(indexFile: string) {
  const { visitorKeys } = loadParser();
  const ast = parseModule(indexFile);
  const names = strictOnlyNames(ast);

  const ids = new Set<string>();
  for (const statement of ast.body) {
    if (statement.type !== "ImportDeclaration" || !statement.source.value.startsWith("./"))
      continue;
    const imported = importedNames(statement, names);
    if (!imported.size) continue;
    const ruleAst = parseModule(
      join(dirname(indexFile), `${statement.source.value.slice(0, -3)}.ts`),
    );
    const constants = ruleAst.body.filter(isStringConstantDeclaration);
    for (const ruleStatement of ruleAst.body) {
      const declaration =
        ruleStatement.type === "ExportNamedDeclaration" ? ruleStatement.declaration : ruleStatement;
      if (!declares(declaration, imported)) continue;
      for (const { id } of findMetaObjects(
        { ...ruleAst, body: [...constants, ruleStatement] },
        visitorKeys,
      ))
        ids.add(id);
    }
  }
  return ids;
}
