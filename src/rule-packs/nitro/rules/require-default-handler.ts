import type { Declaration, ParamPattern, Program } from "oxc-parser";
import { relative } from "pathe";
import type { ProjectInfo, RuleContext } from "../../../core/index.js";
import { isRecord } from "../../../core/internal/utils.js";
import { diagnostics } from "../diagnostics.js";
import { createRule } from "./shared.js";
import {
  nitroFileRoutePath,
  type NitroServerFile,
  nitroRouteFile,
  runtimeMajor,
} from "./server-layout.js";
import {
  PARENS,
  patternNames,
  unwrapExpression,
  type Node,
  type NodeOf,
  type WrapperSet,
} from "../../../core/ast.js";

const RULE_ID = "nitro/routes/require-default-handler";
// Unlike TYPE_AND_PARENS, a `<T>value` assertion is not looked through.
const DEFAULT_EXPORT_WRAPPERS: WrapperSet = new Set([
  ...PARENS,
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);
interface RuntimeExport {
  node: Node;
  names: string[];
}

const NON_EVENT_TYPE_KEYWORDS = new Set([
  "TSArrayType",
  "TSBigIntKeyword",
  "TSBooleanKeyword",
  "TSLiteralType",
  "TSNumberKeyword",
  "TSStringKeyword",
  "TSSymbolKeyword",
  "TSTupleType",
]);
const NON_EVENT_TYPE_NAMES = new Set(["Array", "Date", "Map", "ReadonlyArray", "Record", "Set"]);

export const requireDefaultHandler = createRule({
  meta: {
    id: RULE_ID,
    title: "Default-export a handler from every Nitro route file",
    category: "routing",
    severity: "error",
    confidence: "proven",
    fixable: "suggestion",
    diagnosticCodes: ["NITRO0019", "NITRO0020"],
    docsUrl: "https://nitro.build/docs/routing",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    const route = nitroRouteFile(ctx, ctx.file.path);
    if (!route) return;
    const allowedExports = new Set(allowedExportsOption(ctx.options));
    return {
      Program(node) {
        const { defaultExport, defaultLocal, defaultValue, runtimeExports } = moduleExports(node);
        if (!defaultExport) {
          if (hasCommonJsDefault(node)) return;
          reportMissingHandler(ctx, route, runtimeExports);
          return;
        }
        const notHandler = defaultValue && nonHandlerDescription(defaultValue, node);
        if (notHandler) {
          reportNonHandlerDefault(ctx, route, defaultValue, notHandler);
          return;
        }
        for (const runtimeExport of runtimeExports) {
          const names = runtimeExport.names.filter(
            (name) => name !== defaultLocal && !allowedExports.has(name),
          );
          if (!names.length) continue;
          reportExtraExports(ctx, route, runtimeExport.node, names);
        }
      },
    };
  },
});

function reportMissingHandler(
  ctx: RuleContext,
  route: NitroServerFile,
  runtimeExports: RuntimeExport[],
) {
  const names = runtimeExports.flatMap((item) => item.names);
  const exported = names.length
    ? `exports ${formatNames(names)} but has no default export`
    : "has no default export";
  const handler =
    (runtimeMajor(ctx.project, "nitro") ?? 2) >= 3 ? "defineHandler" : "defineEventHandler";
  const path = nitroFileRoutePath(ctx, route);
  ctx.helpers.report(
    ctx,
    null,
    diagnostics.NITRO0019({
      why: `Nitro registers this file as the ${path} route, but it ${exported}. The route has no working handler.`,
      fix: names.length
        ? `Move ${formatNames(names)} to ${utilsDir(ctx.project, route)}/ and import them where needed, or default-export a ${handler}() if this file should serve ${path}.`
        : `Default-export a ${handler}() if this file should serve ${path}; otherwise move it out of ${route.dir}/.`,
    }),
    {
      ruleId: RULE_ID,
      severity: "error",
      category: "routing",
      range: ctx.range(runtimeExports.at(0)?.node ?? 0),
    },
  );
}

function reportNonHandlerDefault(
  ctx: RuleContext,
  route: NitroServerFile,
  node: Node,
  description: { label: string; name?: string },
) {
  const handler =
    (runtimeMajor(ctx.project, "nitro") ?? 2) >= 3 ? "defineHandler" : "defineEventHandler";
  const moved = description.name ?? "this module";
  const path = nitroFileRoutePath(ctx, route);
  ctx.helpers.report(
    ctx,
    node,
    diagnostics.NITRO0019({
      why: `Nitro registers this file as the ${path} route, but its default export is ${description.label}, not an event handler. The route has no working handler.`,
      fix: `Move ${moved} to ${utilsDir(ctx.project, route)}/ and import it where needed, or default-export a ${handler}() if this file should serve ${path}.`,
    }),
    { ruleId: RULE_ID, severity: "error", category: "routing" },
  );
}

function reportExtraExports(ctx: RuleContext, route: NitroServerFile, node: Node, names: string[]) {
  ctx.helpers.report(
    ctx,
    node,
    diagnostics.NITRO0020({
      why: `This ${nitroFileRoutePath(ctx, route)} route module also exports ${formatNames(names)}. Nitro only uses the default export, so these exports are only reachable by importing the route module, which also loads its handler and dependencies.`,
      fix: `Move ${formatNames(names)} to ${utilsDir(ctx.project, route)}/ and keep the handler as this file's only runtime export. Type-only exports can stay. If a build step reads these exports intentionally, list them in this rule's allowedExports option.`,
    }),
    { ruleId: RULE_ID, severity: "warn", category: "routing" },
  );
}

function moduleExports(program: Program) {
  let defaultExport = false;
  let defaultLocal: string | undefined;
  let defaultValue: Node | undefined;
  const runtimeExports: RuntimeExport[] = [];
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      defaultExport = true;
      defaultLocal = declaredName(statement.declaration);
      defaultValue = statement.declaration;
    } else if (statement.type === "TSExportAssignment") {
      defaultExport = true;
    } else if (statement.type === "ExportAllDeclaration") {
      if (statement.exportKind === "type") continue;
      const exported = moduleExportName(statement.exported);
      if (exported === "default") defaultExport = true;
      else
        runtimeExports.push({
          node: statement,
          names: [exported ?? `* from "${statement.source.value}"`],
        });
    } else if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      const names: string[] = [];
      if (statement.declaration) {
        if (!isTypeOnlyDeclaration(statement.declaration))
          names.push(...declarationNames(statement.declaration));
      }
      for (const specifier of statement.specifiers) {
        if (specifier.exportKind === "type") continue;
        const exported = moduleExportName(specifier.exported);
        if (exported === "default") {
          defaultExport = true;
          if (!statement.source) {
            defaultLocal = moduleExportName(specifier.local);
            defaultValue = specifier.local;
          }
        } else if (exported) names.push(exported);
      }
      if (names.length) runtimeExports.push({ node: statement, names });
    }
  }
  return { defaultExport, defaultLocal, defaultValue, runtimeExports };
}

function allowedExportsOption(options: unknown): string[] {
  const allowed = isRecord(options) ? options.allowedExports : undefined;
  return Array.isArray(allowed)
    ? allowed.filter((name): name is string => typeof name === "string")
    : [];
}

// Unknown calls and imports may produce handlers, so only shapes that can never serve an event count.
function nonHandlerDescription(
  node: Node,
  program: Program,
  resolved = false,
): { label: string; name?: string } | undefined {
  const value = unwrapExpression(node, DEFAULT_EXPORT_WRAPPERS);
  if (value.type === "Identifier") {
    if (resolved) return undefined;
    const binding = localBinding(program, value.name);
    const description = binding && nonHandlerDescription(binding, program, true);
    return description && { ...description, name: description.name ?? value.name };
  }
  if (
    value.type === "FunctionDeclaration" ||
    value.type === "FunctionExpression" ||
    value.type === "ArrowFunctionExpression"
  ) {
    if (!hasNonEventParameters(value.params)) return undefined;
    const name = moduleExportName(value.id);
    const params = value.params.flatMap((param) => patternNames(param)).join(", ");
    return { label: `${name ? `${name}(), ` : ""}a function that takes (${params})`, name };
  }
  if (value.type === "ClassDeclaration" || value.type === "ClassExpression") {
    const name = moduleExportName(value.id);
    return { label: name ? `the class ${name}` : "a class", name };
  }
  if (value.type === "ObjectExpression") {
    return isHandlerObject(value, program) ? undefined : { label: "a plain object" };
  }
  if (value.type === "ArrayExpression") return { label: "an array" };
  if (value.type === "Literal" || value.type === "TemplateLiteral")
    return { label: "a constant value" };
  return undefined;
}

function localBinding(program: Program, name: string): Node | undefined {
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (
      (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") &&
      declaration.id?.name === name
    )
      return declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === "Identifier" && declarator.id.name === name)
        return declarator.init ?? undefined;
    }
  }
  return undefined;
}

// Nitro calls a route handler with the event alone, so a second required parameter is never filled.
function hasNonEventParameters(params: ParamPattern[]) {
  const first = params.at(0);
  const second = params.at(1);
  if (second && isRequiredParameter(second)) return true;
  if (!first) return false;
  if (first.type === "ArrayPattern") return true;
  const type = "typeAnnotation" in first ? first.typeAnnotation?.typeAnnotation : undefined;
  if (!type) return false;
  if (NON_EVENT_TYPE_KEYWORDS.has(type.type)) return true;
  return (
    type.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    NON_EVENT_TYPE_NAMES.has(type.typeName.name)
  );
}

function isRequiredParameter(param: ParamPattern) {
  if (param.type === "AssignmentPattern" || param.type === "RestElement") return false;
  if (param.type === "TSParameterProperty") return false;
  // oxc types a binding's `optional` as `false`, but `b?: T` parses with `optional: true`.
  const optional: unknown = param.optional;
  return optional !== true;
}

function isHandlerObject(node: NodeOf<"ObjectExpression">, program?: Program) {
  let hasUnknown = false;
  let hasCallable = false;
  let hasNonCallable = false;
  for (const property of node.properties) {
    if (property.type !== "Property") {
      hasUnknown = true;
      continue;
    }
    const key = property.computed ? undefined : moduleExportName(property.key);
    if (key === undefined) {
      hasUnknown = true;
      continue;
    }
    if (key !== "handler" && key !== "fetch") continue;
    if (isPlausiblyCallable(property.value, program)) hasCallable = true;
    else hasNonCallable = true;
  }
  return hasCallable || (hasUnknown && !hasNonCallable);
}

function isPlausiblyCallable(node: Node, program?: Program): boolean {
  const value = unwrapExpression(node, DEFAULT_EXPORT_WRAPPERS);
  if (
    value.type === "FunctionExpression" ||
    value.type === "ArrowFunctionExpression" ||
    value.type === "FunctionDeclaration"
  )
    return true;
  if (value.type === "Identifier" && program) {
    const binding = localBinding(program, value.name);
    return binding ? isPlausiblyCallable(binding, undefined) : true;
  }
  if (
    value.type === "Literal" ||
    value.type === "TemplateLiteral" ||
    value.type === "ArrayExpression" ||
    value.type === "ObjectExpression" ||
    value.type === "ClassExpression" ||
    value.type === "ClassDeclaration"
  )
    return false;
  return true;
}

function hasCommonJsDefault(program: Program) {
  return program.body.some((statement) => {
    const expression = statement.type === "ExpressionStatement" ? statement.expression : undefined;
    if (expression?.type !== "AssignmentExpression") return false;
    const left = expression.left;
    if (left.type !== "MemberExpression" || left.computed) return false;
    const object = left.object;
    const property = left.property;
    return (
      (object.type === "Identifier" &&
        object.name === "module" &&
        property.type === "Identifier" &&
        property.name === "exports") ||
      (object.type === "Identifier" &&
        object.name === "exports" &&
        property.type === "Identifier" &&
        property.name === "default")
    );
  });
}

function isTypeOnlyDeclaration(declaration: Declaration) {
  return (
    ("declare" in declaration && declaration.declare === true) ||
    declaration.type === "TSTypeAliasDeclaration" ||
    declaration.type === "TSInterfaceDeclaration" ||
    (declaration.type === "TSEnumDeclaration" && declaration.const === true)
  );
}

function declarationNames(declaration: Declaration): string[] {
  if (declaration.type === "VariableDeclaration")
    return declaration.declarations.flatMap((item) => patternNames(item.id));
  const name = moduleExportName(declaration.id);
  return name ? [name] : [];
}

function declaredName(node: Node): string | undefined {
  if (node.type === "Identifier") return node.name;
  if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration")
    return moduleExportName(node.id);
  return undefined;
}

function moduleExportName(node: Node | null | undefined): string | undefined {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function utilsDir(project: ProjectInfo, route: NitroServerFile) {
  const serverDir = relative(project.root, route.serverDir);
  return serverDir && serverDir !== "." ? `${serverDir}/utils` : "utils";
}

function formatNames(names: string[]) {
  const quoted = names.map((name) => (name.startsWith("* from") ? `export ${name}` : name));
  if (quoted.length <= 1) return quoted[0] ?? "";
  return `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}
