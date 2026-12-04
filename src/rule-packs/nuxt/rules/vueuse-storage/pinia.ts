import type { ImportGraph, RuleContext } from "../../../../core/index.js";
import { analyzeScript, type ScopeReference } from "../../../../core/internal/script-scope.js";
import { createVueScriptForParsing, parseSfcFile } from "../../../../core/internal/sfc.js";
import { walkScriptLocal } from "../../../../core/rule-authoring.js";
import {
  isPiniaSource,
  isTransformedAppFile,
  nuxtForFile,
  resolvedCalleeImport,
} from "../../../pinia/rules/shared.js";
import { storageRendersOnServer } from "../nuxt/storage-render-context.js";
import { isRenderedTemplateName } from "../nuxt/shared.js";
import {
  parentOf,
  scopeNode,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import {
  type Call,
  type Identifier,
  type KeyValue,
  ownerFunction,
  storageFieldKey,
} from "./syntax.js";

type ReferenceOf = (identifier: Identifier) => ScopeReference | undefined;

type PiniaCall = (node: Node | null | undefined, name: string) => boolean;

export function piniaCallResolver(ctx: RuleContext, referenceOf: ReferenceOf): PiniaCall {
  const nuxt = nuxtForFile(ctx, ctx.file.path);
  const implicit =
    !!nuxt?.autoImportEnabled && isTransformedAppFile(ctx.file.path, ctx.file.relativePath, nuxt);
  return (call, name) => {
    if (call?.type !== "CallExpression" || call.optional) return false;
    const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
    const binding = resolvedCalleeImport(
      callee,
      (identifier) => {
        const reference = referenceOf(identifier);
        return implicit || reference?.resolved ? reference : undefined;
      },
      nuxt,
    );
    if (binding) return binding.name === name && isPiniaSource(binding.from);
    return (
      name === "defineStore" &&
      implicit &&
      !nuxt.autoImportsAuthoritative &&
      !nuxt.autoImports.has(name) &&
      callee.type === "Identifier" &&
      callee.name === name &&
      referenceOf(callee)?.resolved === null
    );
  };
}

function constDefinition(node: Node | null | undefined, referenceOf: ReferenceOf) {
  if (node?.type !== "Identifier") return undefined;
  const variable = referenceOf(node)?.resolved;
  if (variable?.defs.length !== 1) return undefined;
  const definition = variable.defs.at(0);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return undefined;
  const declarator = scopeNode(definition.node);
  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

export function returnedStorage(
  call: Call,
  setup: FunctionNode,
  returns: NodeOf<"ReturnStatement">[],
  calls: Call[],
  referenceOf: ReferenceOf,
  isPiniaCall: PiniaCall,
) {
  function trace(
    node: Node | null | undefined,
    seen = new Set<number>(),
  ): "ref" | "marked" | "delegated" | undefined {
    const value = unwrapExpression(node, TYPE_AND_PARENS);
    if (!value || seen.has(value.start)) return undefined;
    if (value.type === "CallExpression" && value.start === call.start && value.end === call.end)
      return "ref";
    seen.add(value.start);
    if (value.type === "CallExpression" && isPiniaCall(value, "skipHydrate")) {
      const source = trace(value.arguments[0], seen);
      return source === "ref" || source === "marked" ? "marked" : undefined;
    }
    const definition = constDefinition(value, referenceOf);
    if (!definition || definition.start >= value.start) return undefined;
    const init = unwrapExpression(definition.init, TYPE_AND_PARENS);
    if (definition.id.type === "Identifier") return trace(init, seen);
    if (
      definition.id.type === "ObjectPattern" &&
      init?.type === "CallExpression" &&
      init.arguments.some((arg) => {
        const object = unwrapExpression(arg, TYPE_AND_PARENS);
        return (
          object.type === "ObjectExpression" &&
          object.properties.some(
            (property) =>
              property.type === "Property" && trace(property.value, new Set(seen)) === "ref",
          )
        );
      })
    )
      return "delegated";
    return undefined;
  }

  const block = setup.body?.type === "BlockStatement";
  const setupReturns = block ? returns.filter((node) => ownerFunction(node) === setup) : [];
  const markedAt = calls.find(
    (candidate) =>
      parentOf(candidate)?.type === "ExpressionStatement" &&
      parentOf(parentOf(candidate)) === setup.body &&
      isPiniaCall(candidate, "skipHydrate") &&
      trace(candidate.arguments[0]) === "ref",
  )?.start;
  const results = block
    ? setupReturns.map((node) => unwrapExpression(node.argument, TYPE_AND_PARENS))
    : [unwrapExpression(setup.body, TYPE_AND_PARENS)];
  const keys = new Set<KeyValue>();
  let unprotected = false;
  let delegated = false;
  for (const result of results) {
    if (!result) continue;
    const definition = constDefinition(result, referenceOf);
    const object =
      definition?.id.type === "Identifier"
        ? unwrapExpression(definition.init, TYPE_AND_PARENS)
        : result;
    if (object?.type !== "ObjectExpression") continue;
    for (const property of object.properties) {
      if (property.type !== "Property" || property.kind !== "init") continue;
      const origin = trace(property.value);
      if (origin === "delegated") delegated = true;
      const marked =
        origin === "marked" ||
        (origin === "ref" && markedAt !== undefined && markedAt < result.start);
      if (origin === "ref" && !marked) unprotected = true;
      const key = storageFieldKey(property);
      if (marked && key !== undefined) keys.add(key);
    }
  }
  return { unprotected, delegated, keys: [...keys] };
}

export async function storeKeysReachRender(
  ctx: RuleContext,
  graph: ImportGraph,
  store: Call,
  keys: KeyValue[],
) {
  const declaration = parentOf(store);
  const exported =
    declaration?.type === "VariableDeclarator" &&
    declaration.id.type === "Identifier" &&
    parentOf(parentOf(declaration))?.type === "ExportNamedDeclaration"
      ? declaration.id.name
      : undefined;
  if (!exported) return false;
  const importers = new Map<string, Set<string>>();
  for (const edge of graph.importersOf(ctx.file.path)) {
    if (edge.typeOnly || !edge.from.endsWith(".vue") || /\.(client|server)\.vue$/.test(edge.from))
      continue;
    if (edge.kind !== "import" && edge.kind !== "auto-import") continue;
    const sources = importers.get(edge.from) ?? new Set<string>();
    sources.add(edge.kind === "import" ? edge.specifier : "");
    importers.set(edge.from, sources);
  }
  for (const [file, sources] of importers) {
    const text = ctx.fs.readText(file);
    if (!text || !storageRendersOnServer(ctx, file)) continue;
    const sfc = await parseSfcFile(file, text);
    const setup = sfc.descriptor.scriptSetup;
    const templateAst = sfc.getTemplateAst();
    if (!setup || !templateAst) continue;
    const script = createVueScriptForParsing(sfc.descriptor, text);
    const scope = analyzeScript(script.text, /[jt]sx$/.test(script.lang) ? "tsx" : "ts");
    if (!scope) continue;
    const consumer = { ...ctx, file: { ...ctx.file, templateAst } };
    const declarators: NodeOf<"VariableDeclarator">[] = [];
    walkScriptLocal(scope.ast, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        node.start >= setup.loc.start.offset &&
        node.start < setup.loc.end.offset
      )
        declarators.push(node);
    });
    const rendered = declarators.some((node) => {
      if (node.id.type !== "Identifier") return false;
      const call = unwrapExpression(node.init, TYPE_AND_PARENS);
      if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return false;
      const reference = scope.references.get(call.callee);
      if (!reference || reference.from.type !== "module") return false;
      const definition = reference.resolved?.defs[0];
      const matches = !reference.resolved
        ? sources.has("") && call.callee.name === exported
        : definition?.type === "ImportBinding" &&
          definition.parent.type === "ImportDeclaration" &&
          definition.parent.importKind !== "type" &&
          definition.node.type === "ImportSpecifier" &&
          definition.node.importKind !== "type" &&
          sources.has(String(definition.parent.source.value)) &&
          ("name" in definition.node.imported
            ? definition.node.imported.name
            : definition.node.imported.value) === exported;
      const name = node.id.name;
      // A number key reaches the template's `===` member check as a number, as `store[1]` does.
      return matches && keys.some((key) => isRenderedTemplateName(consumer, name, key as string));
    });
    if (rendered) return true;
  }
  return false;
}
