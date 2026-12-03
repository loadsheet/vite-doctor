import { isAbsolute, relative, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { fileScriptScope, type ScopeReference } from "../../../core/internal/script-scope.js";
import { nitroServerFile, readStaticConfigOptions, staticOptionValue } from "./server-layout.js";
import { createRule, isNitroServerFile, report, sourceForNode, type AnyNode } from "./shared.js";
import { parentOf, unwrapExpression, TYPE_AND_PARENS } from "../../../core/ast.js";

const RULE_ID = "nitro/config/require-absolute-generated-paths";
const NUXT_KIT_SOURCES = new Set(["@nuxt/kit", "nuxt/kit"]);

// Files that register Nitro handlers for someone else: Vite plugins, Nuxt modules, Nitro modules.
const INTEGRATION_SOURCE_RE =
  /^(?:vite|nitro|nitropack|@nuxt\/kit|nuxt\/kit|@nuxt\/schema)(?:\/|$)/;

const KIT_PLUGIN_METHODS = new Set(["addPlugin", "addServerPlugin"]);
const KIT_FACTORIES = new Set(["createNitroServerKit", "createNitroConfigKit"]);
const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const STRAIGHT_LINE_STATEMENTS = new Set([
  "VariableDeclaration",
  "ExpressionStatement",
  "FunctionDeclaration",
  "EmptyStatement",
]);
const PATH_MODULES = new Set(["node:path", "path", "pathe"]);
const FS_MODULES = new Set(["node:fs", "node:fs/promises", "fs", "fs/promises"]);
const HANDLER_SHAPE_KEYS = new Set(["route", "middleware", "method", "lazy"]);
const CONFIG_FILE_RE = /(?:^|\/)(?:nuxt|nitro|vite|vitest|app)\.config\.[cm]?[jt]s$/;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
// App and server runtime directories, relative to the workspace package that owns the file.
const RUNTIME_DIR_RE =
  /^(?:app\/)?(?:api|components|composables|layouts|middleware|pages|plugins|routes|server)\//;

export const requireAbsoluteGeneratedPaths = createRule({
  meta: {
    id: RULE_ID,
    title: "Register Nitro handlers and plugins with absolute paths",
    category: "modules",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/config#handlers",
    requires: { script: true },
    activationScope: "workspace",
    prefilter: { names: ["handler", "plugins", "addPlugin", "addServerPlugin"] },
  },
  create(ctx) {
    const path = ctx.file.relativePath.replace(/\\/g, "/");
    if (CONFIG_FILE_RE.test(path) || TEST_FILE_RE.test(path)) return;
    if (isRuntimeFile(ctx, path)) return;
    let integration = false;
    const kitFunctions = new Set<string>();
    const kitNamespaces = new Set<string>();
    const strings: Array<{ name: string; scope: AnyNode | undefined; value: AnyNode }> = [];
    const declarations: Array<{ name: string; scope: AnyNode | undefined }> = [];
    const kitCalls: Array<{ call: AnyNode; receiver: AnyNode; path: AnyNode }> = [];
    const calls: AnyNode[] = [];
    const declare = (name: string, node: AnyNode) =>
      declarations.push({ name, scope: declarationScope(node) });
    const declareFunction = (node: AnyNode) => {
      if (node.id?.name) declare(node.id.name, node);
      for (const parameter of node.params ?? [])
        for (const name of patternNames(parameter)) declare(name, parameter);
    };
    const candidates: Array<{ node: AnyNode; kind: "handler" | "plugin" }> = [];
    return {
      ImportDeclaration(node: AnyNode) {
        const source = String(node.source?.value);
        if (INTEGRATION_SOURCE_RE.test(source)) integration = true;
        if (!NUXT_KIT_SOURCES.has(source)) return;
        for (const specifier of node.specifiers ?? []) {
          if (specifier.type === "ImportSpecifier") kitFunctions.add(specifier.local.name);
          if (specifier.type === "ImportNamespaceSpecifier")
            kitNamespaces.add(specifier.local.name);
        }
      },
      VariableDeclarator(node: AnyNode) {
        for (const name of patternNames(node.id)) declare(name, node.id);
        if (node.id?.type !== "Identifier" || parentOf(node)?.kind !== "const") return;
        const value = unwrapExpression(node.init, TYPE_AND_PARENS);
        if (staticStringValue(value) !== undefined)
          strings.push({ name: node.id.name, scope: lexicalScope(node), value });
      },
      FunctionDeclaration: declareFunction,
      FunctionExpression: declareFunction,
      ArrowFunctionExpression: declareFunction,
      ClassDeclaration(node: AnyNode) {
        if (node.id?.name) declare(node.id.name, node);
      },
      CatchClause(node: AnyNode) {
        for (const name of patternNames(node.param)) declare(name, node.param);
      },
      ObjectExpression(node: AnyNode) {
        const handler = node.properties?.find(
          (property: AnyNode) => propertyKeyName(property) === "handler",
        );
        if (!handler) return;
        if (
          !node.properties.some((property: AnyNode) =>
            HANDLER_SHAPE_KEYS.has(propertyKeyName(property) ?? ""),
          )
        )
          return;
        if (isKitHelperArgument(node, kitFunctions, kitNamespaces)) return;
        candidates.push({ node: handler.value, kind: "handler" });
      },
      CallExpression(node: AnyNode) {
        calls.push(node);
        const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
        if (callee?.type !== "MemberExpression" || callee.computed) return;
        if (KIT_PLUGIN_METHODS.has(callee.property?.name)) {
          if (node.arguments?.length)
            kitCalls.push({
              call: node,
              receiver: unwrapExpression(callee.object, TYPE_AND_PARENS),
              path: node.arguments[0],
            });
          return;
        }
        if (callee.property?.name !== "push" && callee.property?.name !== "unshift") return;
        const target = unwrapExpression(callee.object, TYPE_AND_PARENS);
        if (target?.type !== "MemberExpression" || target.property?.name !== "plugins") return;
        if (!isNitroOptions(target.object)) return;
        for (const argument of node.arguments ?? [])
          candidates.push({ node: argument, kind: "plugin" });
      },
      AssignmentExpression(node: AnyNode) {
        const target = unwrapExpression(node.left, TYPE_AND_PARENS);
        const value = unwrapExpression(node.right, TYPE_AND_PARENS);
        if (target?.type !== "MemberExpression" || target.computed) return;
        if (target.property?.name !== "plugins" || value?.type !== "ArrayExpression") return;
        if (!isNitroOptions(target.object)) return;
        for (const element of value.elements ?? [])
          candidates.push({ node: element, kind: "plugin" });
      },
      Property(node: AnyNode) {
        if (
          propertyKeyName(node) !== "plugins" ||
          unwrapExpression(node.value, TYPE_AND_PARENS)?.type !== "ArrayExpression"
        )
          return;
        const owner = parentOf(outerExpression(parentOf(node)));
        if (owner?.type !== "Property" || propertyKeyName(owner) !== "nitro") return;
        for (const element of unwrapExpression(node.value, TYPE_AND_PARENS).elements ?? [])
          candidates.push({ node: element, kind: "plugin" });
      },
      "Program:exit"() {
        if (!integration) return;
        if (kitCalls.length) reportKitPaths(ctx, kitCalls, calls);
        for (const { node, kind } of candidates) {
          const value = unwrapExpression(node, TYPE_AND_PARENS);
          // A name declared more than once may resolve to another scope's value, so skip it.
          const literal =
            value?.type === "Identifier"
              ? resolveString(value, strings, declarations)
              : staticStringValue(value) !== undefined
                ? value
                : undefined;
          const text = staticStringValue(literal);
          if (text === undefined || !isRelativeFilePath(text)) continue;
          reportPath(ctx, value, text, kind);
        }
      },
    };
  },
});

function reportPath(ctx: RuleContext, node: AnyNode, text: string, kind: "handler" | "plugin") {
  const raw = sourceForNode(node, ctx.file.text);
  const base =
    "Nitro resolves registered paths against its project root, not against this file or the directory the file was written to";
  report(
    ctx,
    node,
    RULE_ID,
    ctx.severity,
    "modules",
    `This Nitro ${kind} is registered with the relative path ${JSON.stringify(text)}. ${base}, so the path breaks when those differ.`,
    `Register an absolute path: resolve it from the same root you write the file to, such as resolve(root, ${raw}), or from this package with createResolver(import.meta.url).resolve(${raw}).`,
  );
}

function isRuntimeFile(ctx: RuleContext, path: string) {
  if (RUNTIME_DIR_RE.test(packageRelativePath(ctx, path)) || isNitroServerFile(ctx)) return true;
  if (ctx.project.framework !== "nuxt") return false;
  // Configured Nuxt serverDir, srcDir and appDir move runtime code away from the default paths.
  const file = resolve(ctx.project.root, ctx.file.path);
  if (nitroServerFile(ctx, file)) return true;
  const packageRoot = resolve(ctx.project.root, owningPackagePrefix(ctx, path));
  const srcDir = staticOptionValue(
    readStaticConfigOptions(ctx, "nuxt"),
    (option) => option.join(".") === "srcDir",
  );
  const appDirs = [
    ctx.project.nuxt?.appDir,
    typeof srcDir === "string" ? resolve(ctx.project.root, srcDir) : undefined,
  ];
  // An app directory that is the project or package root itself says nothing about the file.
  return appDirs.some(
    (dir) => dir && dir !== ctx.project.root && dir !== packageRoot && isInside(dir, file),
  );
}

function lexicalScope(node: AnyNode): AnyNode | undefined {
  let current = parentOf(node);
  while (current) {
    if (
      current.type === "Program" ||
      current.type === "BlockStatement" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression" ||
      current.type === "CatchClause" ||
      current.type === "ForStatement" ||
      current.type === "ForInStatement" ||
      current.type === "ForOfStatement"
    )
      return current;
    current = parentOf(current);
  }
  return undefined;
}

function declarationScope(node: AnyNode): AnyNode | undefined {
  // `var` bindings belong to the containing function or program, even when
  // declared inside a block or loop lexical environment.
  const declarator = node?.type === "VariableDeclarator" ? node : parentOf(node);
  const declaration = parentOf(declarator);
  if (declaration?.type === "VariableDeclaration" && declaration.kind === "var")
    return functionScope(node);
  return lexicalScope(node);
}

function functionScope(node: AnyNode): AnyNode | undefined {
  let current = parentOf(node);
  while (current) {
    if (
      current.type === "Program" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    )
      return current;
    current = parentOf(current);
  }
  return undefined;
}

function scopeDepth(scope: AnyNode | undefined) {
  let depth = 0;
  for (let current = scope; current; current = lexicalScope(current)) depth++;
  return depth;
}

function isScopeInside(scope: AnyNode | undefined, ancestor: AnyNode | undefined) {
  for (let current = scope; current; current = lexicalScope(current))
    if (current === ancestor) return true;
  return ancestor === undefined;
}

function resolveString(
  value: AnyNode,
  strings: Array<{ name: string; scope: AnyNode | undefined; value: AnyNode }>,
  declarations: Array<{ name: string; scope: AnyNode | undefined }>,
) {
  return resolveBinding(value, strings, declarations)?.value;
}

function reportKitPaths(
  ctx: RuleContext,
  kitCalls: Array<{ call: AnyNode; receiver: AnyNode; path: AnyNode }>,
  calls: AnyNode[],
) {
  const scope = fileScriptScope(ctx);
  if (!scope) return;
  const references = new Map<number, ScopeReference>();
  for (const reference of scope.references.values())
    if (reference.isValueReference) references.set(reference.identifier.range[0], reference);

  const start = (node: AnyNode) => node.range?.[0] ?? node.start;

  function definition(node: AnyNode) {
    if (node?.type !== "Identifier") return undefined;
    const variable = references.get(start(node))?.resolved;
    if (variable?.defs.length !== 1) return undefined;
    if (variable.references.some((reference) => reference.isWrite() && !reference.init))
      return undefined;
    return variable.defs[0];
  }

  function constValue(node: AnyNode): AnyNode {
    const value = unwrapExpression(node, TYPE_AND_PARENS);
    const def = definition(value);
    return def?.type === "Variable" &&
      def.parent.kind === "const" &&
      def.node.id.type === "Identifier"
      ? unwrapExpression<AnyNode>(def.node.init, TYPE_AND_PARENS)
      : value;
  }

  function importedFunction(node: AnyNode) {
    const def = definition(unwrapExpression(node, TYPE_AND_PARENS));
    if (
      def?.type !== "ImportBinding" ||
      def.parent.type !== "ImportDeclaration" ||
      def.parent.importKind === "type" ||
      def.node.type !== "ImportSpecifier" ||
      def.node.importKind === "type"
    )
      return undefined;
    return {
      name:
        def.node.imported.type === "Identifier" ? def.node.imported.name : def.node.imported.value,
      source: def.parent.source.value,
    };
  }

  function configParameter(config: AnyNode) {
    let input = config;
    if (config?.type === "ConditionalExpression") {
      const branches = [config.consequent, config.alternate].map(constValue);
      if (!branches.every((branch) => branch?.type === "ObjectExpression")) return undefined;
      const empty = branches.findIndex((branch) => branch.properties.length === 0);
      if (empty === -1) return undefined;
      const properties = branches[1 - empty].properties;
      if (properties.length !== 1 || properties[0].type !== "SpreadElement") return undefined;
      input = unwrapExpression(properties[0].argument, TYPE_AND_PARENS);
    }
    const def = definition(input);
    return def?.type === "Parameter" && def.node.params.includes(def.name) ? def : undefined;
  }

  function localHelper(def: ReturnType<typeof definition>) {
    if (def?.type === "FunctionName" && def.node.type === "FunctionDeclaration") return def.node;
    if (
      def?.type !== "Variable" ||
      def.parent.kind !== "const" ||
      def.node.id.type !== "Identifier"
    )
      return undefined;
    const init = unwrapExpression<AnyNode>(def.node.init, TYPE_AND_PARENS);
    return FUNCTION_TYPES.has(init?.type) ? init : undefined;
  }

  const directCalls = new Set<number>();
  const callers = new Map<number, AnyNode[]>();
  for (const call of calls) {
    const callee = unwrapExpression(call.callee, TYPE_AND_PARENS);
    const helper = localHelper(definition(callee));
    if (!helper) continue;
    directCalls.add(start(callee));
    if (helper.generator && callExecution(call).statement?.type === "ExpressionStatement") continue;
    const sites = callers.get(start(helper)) ?? [];
    sites.push(call);
    callers.set(start(helper), sites);
  }

  const trackedHelpers = new Set<number>();
  for (const variable of scope.scopeManager.variables) {
    const helper = variable.defs.length === 1 ? localHelper(variable.defs[0]) : undefined;
    if (
      helper &&
      variable.references.every((ref) => ref.init || directCalls.has(start(ref.identifier)))
    )
      trackedHelpers.add(start(helper));
  }

  function writeRelationship(writer: AnyNode, registration: AnyNode) {
    const registrationOwner = generationOwner(registration);
    const pending = [{ site: writer, proven: true }];
    const seen = new Map<AnyNode, boolean>();
    let uncertain = false;
    for (const { site, proven } of pending) {
      if (seen.get(site) === true || (seen.has(site) && !proven)) continue;
      seen.set(site, proven);
      const owner = generationOwner(site);
      const { expression, statement, awaited } = callExecution(site);
      if (owner === registrationOwner) {
        const block = parentOf(statement);
        if (
          proven &&
          (site === writer || awaited) &&
          statement?.type === "ExpressionStatement" &&
          (block?.type === "BlockStatement" || block?.type === "Program") &&
          start(site) < start(registration) &&
          isWithin(registration, block)
        )
          return "related";
        uncertain = true;
        continue;
      }
      if (
        !FUNCTION_TYPES.has(owner.type) ||
        !trackedHelpers.has(start(owner)) ||
        helperIsExported(owner)
      )
        uncertain = true;
      const executes =
        proven &&
        !owner.generator &&
        (expression === owner.body ||
          (statement &&
            owner.body?.type === "BlockStatement" &&
            parentOf(statement) === owner.body &&
            (site === writer || awaited || statement.type === "ReturnStatement") &&
            owner.body.body
              .slice(0, owner.body.body.indexOf(statement))
              .every((previous: AnyNode) => STRAIGHT_LINE_STATEMENTS.has(previous.type))));
      if (FUNCTION_TYPES.has(owner.type)) {
        for (const caller of callers.get(start(owner)) ?? [])
          pending.push({ site: caller, proven: executes });
      }
    }
    return uncertain ? "unknown" : "unrelated";
  }

  const writes = new Map<
    string,
    Array<{ root: AnyNode; site: AnyNode; pathBinding: ReturnType<typeof definition> }>
  >();
  for (const call of calls) {
    const writer = importedFunction(call.callee);
    if (
      !writer ||
      !(
        (FS_MODULES.has(writer.source) && /^(?:writeFile|writeFileSync)$/.test(writer.name)) ||
        writer.name === "writeFileIfChanged"
      )
    )
      continue;
    const dest = constValue(call.arguments[0]);
    if (dest?.type !== "CallExpression" || dest.arguments.length !== 2) continue;
    const resolver = importedFunction(dest.callee);
    if (resolver?.name !== "resolve" || !PATH_MODULES.has(resolver.source)) continue;
    const writtenPath = unwrapExpression(dest.arguments[1], TYPE_AND_PARENS);
    const text = staticStringValue(constValue(writtenPath));
    if (text === undefined || !isRelativeFilePath(text)) continue;
    const matches = writes.get(text) ?? [];
    matches.push({
      root: constValue(dest.arguments[0]),
      site: call,
      pathBinding: definition(writtenPath),
    });
    writes.set(text, matches);
  }

  for (const { call: registration, receiver, path } of kitCalls) {
    if (receiver?.type !== "Identifier") continue;
    const value = unwrapExpression(path, TYPE_AND_PARENS);
    const text = staticStringValue(constValue(value));
    if (text === undefined) continue;
    const matches = writes.get(text);
    if (!matches) continue;
    const owner = generationOwner(registration);

    const init = constValue(receiver);
    const call =
      init?.type === "AwaitExpression" ? unwrapExpression(init.argument, TYPE_AND_PARENS) : init;
    if (call?.type !== "CallExpression") continue;
    const factory = importedFunction(call.callee);
    if (!factory || NUXT_KIT_SOURCES.has(factory.source) || !KIT_FACTORIES.has(factory.name))
      continue;

    const config = constValue(call.arguments[0]);
    if (config?.type === "ObjectExpression") {
      if (config.properties.some((prop: AnyNode) => prop.type !== "Property" || prop.computed))
        continue;
      const rootOptions = config.properties.filter(
        (prop: AnyNode) => propertyKeyName(prop) === "rootDir",
      );
      if (rootOptions.length !== 1) continue;
      const nitroRoot = staticStringValue(constValue(rootOptions[0].value));
      if (!nitroRoot || !isAbsolute(nitroRoot)) continue;
      const loadedPath = resolve(nitroRoot, text);
      let related = false;
      let competing = false;
      for (const write of matches) {
        const relationship = writeRelationship(write.site, registration);
        if (relationship === "unrelated") continue;
        const writeRoot = staticStringValue(write.root);
        if (!writeRoot || !isAbsolute(writeRoot) || resolve(writeRoot, text) === loadedPath) {
          competing = true;
          break;
        }
        if (relationship === "related") related = true;
      }
      if (!related || competing) continue;
    } else {
      const configDef = configParameter(config);
      const pathBinding = definition(value);
      const localWrites = matches.filter((write) => generationOwner(write.site) === owner);
      const related = localWrites.length
        ? localWrites
        : matches.filter((write) => pathBinding && write.pathBinding === pathBinding);
      if (
        !configDef ||
        related.length === 0 ||
        (localWrites.length === 0 && related.length !== 1) ||
        !related.every(({ root }) => {
          const input =
            root?.type === "MemberExpression" && !root.computed && root.property.name === "root"
              ? root.object
              : root;
          const rootDef = definition(input);
          return (
            rootDef?.type === "Parameter" &&
            rootDef.node.params.includes(rootDef.name) &&
            rootDef !== configDef
          );
        })
      )
        continue;
    }
    reportPath(ctx, value, text, "plugin");
  }
}

function callExecution(call: AnyNode) {
  let expression = outerExpression(call);
  const awaited = parentOf(expression)?.type === "AwaitExpression";
  if (awaited) expression = outerExpression(parentOf(expression));
  const parent = parentOf(expression);
  const statement =
    parent?.type === "ExpressionStatement" || parent?.type === "ReturnStatement"
      ? parent
      : undefined;
  return { expression, statement, awaited };
}

function isWithin(node: AnyNode, ancestor: AnyNode) {
  for (let current = node; current; current = parentOf(current))
    if (current === ancestor) return true;
  return false;
}

function helperIsExported(node: AnyNode) {
  const parent = parentOf(outerExpression(node));
  const declaration = parent?.type === "VariableDeclarator" ? parentOf(parentOf(parent)) : parent;
  return (
    declaration?.type === "ExportNamedDeclaration" ||
    declaration?.type === "ExportDefaultDeclaration"
  );
}

function generationOwner(node: AnyNode): AnyNode {
  let owner = node;
  while (parentOf(owner) && !FUNCTION_TYPES.has(owner.type)) owner = parentOf(owner);
  return owner;
}

function resolveBinding<T extends { name: string; scope: AnyNode | undefined }>(
  value: AnyNode,
  bindings: T[],
  declarations: Array<{ name: string; scope: AnyNode | undefined }>,
): T | undefined {
  const scope = lexicalScope(value);
  const visible = declarations.filter(
    (item) => item.name === value.name && isScopeInside(scope, item.scope),
  );
  if (!visible.length) return undefined;
  const nearest = Math.max(...visible.map((item) => scopeDepth(item.scope)));
  if (visible.filter((item) => scopeDepth(item.scope) === nearest).length !== 1) return undefined;
  return bindings.find(
    (item) =>
      item.name === value.name &&
      item.scope &&
      scopeDepth(item.scope) === nearest &&
      isScopeInside(scope, item.scope),
  );
}

function patternNames(pattern: AnyNode): string[] {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left);
  if (pattern.type === "RestElement") return patternNames(pattern.argument);
  if (pattern.type === "TSParameterProperty") return patternNames(pattern.parameter);
  if (pattern.type === "ArrayPattern") return (pattern.elements ?? []).flatMap(patternNames);
  if (pattern.type === "ObjectPattern")
    return (pattern.properties ?? []).flatMap((property: AnyNode) =>
      patternNames(property.type === "RestElement" ? property : property.value),
    );
  return [];
}

function isInside(directory: string, file: string) {
  const path = relative(directory, file);
  return Boolean(path) && !path.startsWith("../") && !isAbsolute(path);
}

function packageRelativePath(ctx: RuleContext, path: string) {
  return path.slice(owningPackagePrefix(ctx, path).length);
}

function owningPackagePrefix(ctx: RuleContext, path: string) {
  let owner = "";
  for (const item of ctx.project.workspacePackages ?? []) {
    const root = item.root === "." ? "" : `${item.root.replace(/\\/g, "/")}/`;
    if (root.length > owner.length && path.startsWith(root)) owner = root;
  }
  return owner;
}

function isRelativeFilePath(value: string) {
  if (value.startsWith("./handlers/") || value.startsWith("./plugins/")) return false;
  return value.startsWith("./") || value.startsWith("../") || /^\.[\w-]+[\\/]/.test(value);
}

const EXPRESSION_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

function staticStringValue(node: AnyNode): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions?.length && node.quasis?.length === 1)
    return node.quasis[0].value?.cooked ?? node.quasis[0].value?.raw;
  return undefined;
}

function propertyKeyName(property: AnyNode): string | undefined {
  if (property?.type !== "Property" || property.computed) return undefined;
  if (property.key?.type === "Identifier") return property.key.name;
  return staticStringValue(property.key);
}

function isKitHelperArgument(node: AnyNode, kitFunctions: Set<string>, kitNamespaces: Set<string>) {
  let parent = parentOf(outerExpression(node));
  if (parent?.type === "ArrayExpression") parent = parentOf(outerExpression(parent));
  if (parent?.type !== "CallExpression") return false;
  const callee = unwrapExpression(parent.callee, TYPE_AND_PARENS);
  if (callee?.type === "Identifier") return kitFunctions.has(callee.name);
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    kitNamespaces.has(callee.object.name)
  );
}

function outerExpression(node: AnyNode): AnyNode {
  let current = node;
  while (EXPRESSION_WRAPPERS.has(parentOf(current)?.type)) current = parentOf(current);
  return current;
}

function isNitroOptions(node: AnyNode): boolean {
  for (
    let current = unwrapExpression(node, TYPE_AND_PARENS);
    current;
    current = unwrapExpression(current.object, TYPE_AND_PARENS)
  ) {
    const name = current.type === "MemberExpression" ? current.property?.name : current.name;
    if (typeof name === "string" && /nitro/i.test(name)) return true;
    if (current.type !== "MemberExpression") return isNitroConfigHookParameter(current);
  }
  return false;
}

function isNitroConfigHookParameter(identifier: AnyNode): boolean {
  if (identifier?.type !== "Identifier") return false;
  for (let current = parentOf(identifier); current; current = parentOf(current)) {
    if (
      (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression") &&
      current.params?.[0]?.type === "Identifier" &&
      current.params[0].name === identifier.name
    ) {
      const call = parentOf(current);
      return (
        call?.type === "CallExpression" &&
        call.arguments?.[1] === current &&
        staticStringValue(call.arguments[0]) === "nitro:config"
      );
    }
  }
  return false;
}
