import { createRule, type RuleContext, type SourceRange } from "../../../core/index.js";
import type { Program } from "oxc-parser";
import { parseScriptScope, type ScopeVariable } from "../../../core/internal/script-scope.js";
import { exportName, isViteConfigFile, propertyName, staticString } from "./shared.js";
import { scopeNode, type Node, type NodeOf } from "../../../core/ast.js";
import { diagnostics } from "../../../diagnostics.js";

export const noDisabledFsStrict = createRule({
  meta: {
    id: "vite/server/no-disabled-fs-strict",
    title: "Keep Vite server.fs.strict enabled",
    description: "Avoid disabling Vite dev server filesystem strict mode.",
    category: "security",
    severity: "error",
    confidence: "proven",
    docsUrl: "https://vite.dev/config/server-options.html#server-fs-strict",
    requires: { script: true },
  },
  create(ctx) {
    if (!isViteConfigFile(ctx.file.relativePath)) return;
    return {
      Program() {
        for (const fact of serverFsFacts(ctx)) {
          if (fact.strict?.value !== false) continue;
          ctx.report(
            diagnostics.VITE0017({
              why: "Vite dev server filesystem strict mode is disabled.",
              fix: "Keep server.fs.strict enabled and grant only specific paths with fs.allow.",
            }),
            {
              ruleId: "vite/server/no-disabled-fs-strict",
              severity: ctx.severity,
              category: "security",
              file: ctx.file.path,
              range: fact.strict.range,
            },
          );
        }
      },
    };
  },
});

export const noBroadFsAllow = createRule({
  meta: {
    id: "vite/server/no-broad-fs-allow",
    title: "Avoid broad Vite server.fs.allow entries",
    description: "Keep Vite dev server filesystem allow lists scoped to project paths.",
    category: "security",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/config/server-options.html#server-fs-allow",
    requires: { script: true },
  },
  create(ctx) {
    if (!isViteConfigFile(ctx.file.relativePath)) return;
    return {
      Program() {
        for (const fact of serverFsFacts(ctx)) {
          for (const entry of fact.allow) {
            if (!isBroadAllowedPath(entry.value)) continue;
            ctx.report(
              diagnostics.VITE0016({
                why: `Vite server.fs.allow entry "${entry.value}" is broader than a project path.`,
                fix: "Allow only the specific workspace/package directories the dev server needs.",
              }),
              {
                ruleId: "vite/server/no-broad-fs-allow",
                severity: ctx.severity,
                category: "security",
                file: ctx.file.path,
                range: entry.range,
              },
            );
          }
        }
      },
    };
  },
});

function isBroadAllowedPath(value: string): boolean {
  return (
    value === "/" ||
    value === "~" ||
    value === ".." ||
    value === "../" ||
    /^\/Users\/[^/]+\/?$/.test(value) ||
    /^\/home\/[^/]+\/?$/.test(value)
  );
}

interface ServerFsFact {
  strict?: { value: boolean; range: SourceRange };
  allow: Array<{ value: string; range: SourceRange }>;
}

/** `mergeConfig(left, right)`, kept as a pair because either side may be read later. */
interface ConfigMerge {
  type: "DoctorConfigMerge";
  left: ConfigValue;
  right: ConfigValue;
}

/** The array `mergeConfig` builds when it concatenates two array values. */
interface MergedArray {
  type: "DoctorMergedArray";
  elements: Array<ConfigValue | null>;
}

type ConfigValue = Node | ConfigMerge | MergedArray;

interface FsScan {
  ctx: RuleContext;
  references: Map<unknown, ScopeVariable | null>;
}

const absent = Symbol("absent");

function serverFsFacts(ctx: RuleContext): ServerFsFact[] {
  const cacheKey = `vite:server-fs:${ctx.file.path}`;
  const cached = ctx.cache.get<ServerFsFact[]>(cacheKey);
  if (cached) return cached;
  const facts: ServerFsFact[] = [];
  try {
    const { ast, scopeManager } = parseScriptScope(ctx.file.text, { sourceType: "module" });
    // `ScriptScope.ast` is untyped; it is the oxc Program the scope was built from.
    const program: Program = ast;
    const scan: FsScan = {
      ctx,
      references: new Map(
        scopeManager.scopes.flatMap((scope) =>
          scope.references.map((reference) => [reference.identifier, reference.resolved] as const),
        ),
      ),
    };
    const roots = configRoots(scan, program);
    const seenFs = new Set<ConfigValue>();
    for (const root of roots) {
      const fs = propertyValue(scan, propertyValue(scan, root, "server"), "fs");
      if (!isObjectValue(fs) || seenFs.has(fs)) continue;
      seenFs.add(fs);
      const strict = propertyValue(scan, fs, "strict");
      const allow = propertyValue(scan, fs, "allow");
      facts.push({
        strict:
          isConfigValue(strict) && strict.type === "Literal" && typeof strict.value === "boolean"
            ? { value: strict.value, range: range(ctx, strict) }
            : undefined,
        allow: allowEntries(scan, allow),
      });
    }
  } catch {
    ctx.cache.set(cacheKey, []);
    return [];
  }
  ctx.cache.set(cacheKey, facts);
  return facts;
}

function configRoots(scan: FsScan, program: Program): Set<ConfigValue> {
  const roots = new Set<ConfigValue>();
  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration")
      collectRoots(scan, roots, statement.declaration);
    if (statement.type === "TSExportAssignment") collectRoots(scan, roots, statement.expression);
    if (statement.type === "ExportNamedDeclaration" && !statement.source) {
      for (const specifier of statement.specifiers) {
        if (exportName(specifier.exported) === "default")
          collectRoots(scan, roots, specifier.local);
      }
    }
    const expression = statement.type === "ExpressionStatement" ? statement.expression : undefined;
    if (expression?.type !== "AssignmentExpression" || expression.operator !== "=") continue;
    const left = expression.left;
    if (
      left.type === "MemberExpression" &&
      left.object.type === "Identifier" &&
      left.object.name === "module" &&
      !scan.references.get(left.object) &&
      (left.computed ? staticString(left.property) : left.property.name) === "exports"
    )
      collectRoots(scan, roots, expression.right);
  }
  return roots;
}

function isConfigValue(value: ConfigValue | typeof absent | undefined): value is ConfigValue {
  return value !== undefined && value !== absent;
}

function isObjectValue(
  value: ConfigValue | typeof absent | undefined,
): value is NodeOf<"ObjectExpression"> | ConfigMerge {
  return (
    isConfigValue(value) &&
    (value.type === "ObjectExpression" || value.type === "DoctorConfigMerge")
  );
}

function arrayElements(value: ConfigValue | typeof absent | undefined) {
  if (!isConfigValue(value)) return undefined;
  return value.type === "ArrayExpression" || value.type === "DoctorMergedArray"
    ? value.elements
    : undefined;
}

function asNode(value: ConfigValue | undefined): Node | undefined {
  return value?.type === "DoctorConfigMerge" || value?.type === "DoctorMergedArray"
    ? undefined
    : value;
}

function range(ctx: RuleContext, node: Node): SourceRange {
  return ctx.helpers.rangeFromOffsets(ctx.file.path, ctx.file.text, node.start, node.end);
}

function resolveNode(
  scan: FsScan,
  node: ConfigValue | null | undefined,
  seen = new Set<ConfigValue>(),
): ConfigValue | undefined {
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  )
    return resolveNode(scan, node.expression, seen);
  if (node.type === "AwaitExpression") return resolveNode(scan, node.argument, seen);
  if (node.type === "CallExpression" && isViteHelper(scan, node.callee, "mergeConfig")) {
    const left = resolveNode(scan, node.arguments.at(0), new Set(seen));
    const right = resolveNode(scan, node.arguments.at(1), new Set(seen));
    if (!isObjectValue(left) || !isObjectValue(right)) return undefined;
    return { type: "DoctorConfigMerge", left, right };
  }
  if (node.type !== "Identifier") return node;
  const variable = scan.references.get(node);
  const definition = variable?.defs.find(
    (definition) =>
      definition.type === "FunctionName" ||
      (definition.type === "Variable" && definition.parent.kind === "const"),
  );
  if (definition?.type === "FunctionName") return scopeNode(definition.node);
  return definition?.type === "Variable"
    ? resolveNode(scan, scopeNode(definition.node.init), seen)
    : undefined;
}

function staticKey(property: NodeOf<"Property">): string | null {
  return property.computed && property.key.type !== "Literal"
    ? staticString(property.key)
    : propertyName(property.key);
}

function isNullLiteral(value: ConfigValue | typeof absent | undefined): boolean {
  return isConfigValue(value) && value.type === "Literal" && value.value == null;
}

function propertyValue(
  scan: FsScan,
  input: ConfigValue | typeof absent | undefined,
  key: string,
  seen = new Set<ConfigValue>(),
): ConfigValue | typeof absent | undefined {
  const object = input === absent ? undefined : resolveNode(scan, input);
  if (!object || seen.has(object)) return undefined;
  if (object.type === "DoctorConfigMerge") {
    const left = propertyValue(scan, object.left, key, new Set(seen).add(object));
    const right = propertyValue(scan, object.right, key, new Set(seen).add(object));
    if (right === absent || isNullLiteral(right)) return left;
    if (left === absent || isNullLiteral(left)) return right;
    if (arrayElements(left) && !right) return left;
    if (arrayElements(right) && !left) return right;
    if (!left || !right) return undefined;
    const leftElements = arrayElements(left);
    const rightElements = arrayElements(right);
    if (leftElements || rightElements)
      return {
        type: "DoctorMergedArray",
        elements: [...(leftElements ?? [left]), ...(rightElements ?? [right])],
      };
    if (isObjectValue(left) && isObjectValue(right))
      return { type: "DoctorConfigMerge", left, right };
    return right;
  }
  if (object.type !== "ObjectExpression") return undefined;
  seen.add(object);
  for (const property of [...object.properties].reverse()) {
    if (property.type === "SpreadElement") {
      const value = propertyValue(scan, property.argument, key, new Set(seen));
      if (value !== absent) return value;
      continue;
    }
    const name = staticKey(property);
    if (name === null) return undefined;
    if (name === key)
      return property.kind === "init" ? resolveNode(scan, property.value) : undefined;
  }
  return absent;
}

function isViteHelper(scan: FsScan, node: Node, helper: string): boolean {
  const namespace =
    node.type === "MemberExpression" &&
    (node.computed ? staticString(node.property) : node.property.name) === helper;
  const target = namespace ? node.object : node;
  if (target.type !== "Identifier") return false;
  return Boolean(
    scan.references.get(target)?.defs.some((definition) => {
      if (
        definition.type !== "ImportBinding" ||
        definition.parent.type !== "ImportDeclaration" ||
        definition.parent.importKind === "type" ||
        !["vite", "vite-plus", "vitest/config"].includes(String(definition.parent.source.value))
      )
        return false;
      return namespace
        ? definition.node.type === "ImportNamespaceSpecifier"
        : definition.node.type === "ImportSpecifier" &&
            definition.node.importKind !== "type" &&
            (definition.node.imported.type === "Identifier"
              ? definition.node.imported.name
              : definition.node.imported.value) === helper;
    }),
  );
}

function collectReturns(
  scan: FsScan,
  node: Node | null,
  visit: (value: Node | null) => void,
): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement") {
    visit(node.argument);
    return true;
  }
  if (node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") {
    for (const statement of node.body) if (collectReturns(scan, statement, visit)) return true;
  }
  if (node.type === "IfStatement") {
    const test = asNode(resolveNode(scan, node.test));
    if (test?.type === "Literal")
      return collectReturns(scan, test.value ? node.consequent : node.alternate, visit);
    const left = collectReturns(scan, node.consequent, visit);
    const right = collectReturns(scan, node.alternate, visit);
    return left && right;
  }
  return false;
}

function collectRoots(
  scan: FsScan,
  roots: Set<ConfigValue>,
  input: Node | null,
  seen = new Set<ConfigValue>(),
) {
  const node = resolveNode(scan, input);
  if (!node || seen.has(node)) return;
  seen.add(node);
  const visit = (child: Node | null) => collectRoots(scan, roots, child, new Set(seen));
  if (isObjectValue(node)) roots.add(node);
  else if (node.type === "CallExpression" && isViteHelper(scan, node.callee, "defineConfig"))
    visit(node.arguments.at(0) ?? null);
  else if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  ) {
    if (node.body?.type === "BlockStatement") collectReturns(scan, node.body, visit);
    else visit(node.body);
  } else if (node.type === "ConditionalExpression") {
    const test = asNode(resolveNode(scan, node.test));
    if (test?.type === "Literal") visit(test.value ? node.consequent : node.alternate);
    else {
      visit(node.consequent);
      visit(node.alternate);
    }
  }
}

function allowEntries(
  scan: FsScan,
  input: ConfigValue | typeof absent | undefined,
  seen = new Set<ConfigValue>(),
): ServerFsFact["allow"] {
  const array = input === absent ? undefined : resolveNode(scan, input);
  const elements = arrayElements(array);
  if (!array || !elements || seen.has(array)) return [];
  seen.add(array);
  return elements.flatMap((element) => {
    if (element?.type === "SpreadElement")
      return allowEntries(scan, element.argument, new Set(seen));
    const value = staticString(asNode(resolveNode(scan, element)));
    const node = asNode(element ?? undefined);
    return value === null || !node ? [] : [{ value, range: range(scan.ctx, node) }];
  });
}
