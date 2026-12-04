import { parseSync, type Expression, type Program } from "oxc-parser";
import { join, resolve } from "pathe";
import {
  createRule,
  defineRulePack,
  type DoctorRule,
  type NuxtProjectInfo,
  type RuleContext,
} from "../../../core/index.js";
import { diagnostics } from "../diagnostics.js";
import {
  defaultExportOf,
  isFunctionNode,
  isNode,
  unwrapExpression,
  type FunctionNode,
  type Node,
  type WrapperSet,
} from "../../../core/ast.js";

// Modules that mount the Better Auth handler at /api/auth/** themselves; nuxt-better-auth does it
// through its nitro-better-auth Nitro module.
const HANDLER_MODULES = new Set(["@nuxtjs/better-auth", "nuxt-better-auth"]);
const SCRIPT = "{ts,js,mts,mjs,cts,cjs}";
// Where Better Auth's CLI looks for the auth instance, plus the Nitro server directory.
const INSTANCE_GLOBS = [
  `server/**/*.${SCRIPT}`,
  ...["", "app/", "src/"].flatMap((dir) => [
    `${dir}{lib,utils}/**/*.${SCRIPT}`,
    `${dir}auth.${SCRIPT}`,
  ]),
];
const NUXT_CONFIG_FILES = ["ts", "mts", "cts", "js", "mjs", "cjs"].map(
  (extension) => `nuxt.config.${extension}`,
);
const AUTH_CATCH_ALL_ROUTE = /^\/api\/auth\/(?:\*\*(?::\w+)?|\[\.\.\.\w*\])$/;
// Unlike core's TYPE_AND_PARENS, the config read does not look through `x!` or `<T>x`.
const CONFIG_WRAPPERS: WrapperSet = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);

export const requireStandardAuthHandlerMount = createRule({
  meta: {
    id: "nuxt-better-auth/require-standard-auth-handler-mount",
    title: "Mount Better Auth at the standard catch-all route",
    category: "auth",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    execution: "manifest",
    requires: { nuxt: true, crossFile: true },
  },
  create(ctx) {
    return {
      NuxtManifest(nuxt) {
        const root = resolve(ctx.project.root, nuxt.layers[0]?.root ?? ".");
        // An installed Better Auth package is not evidence: without a server instance there is
        // nothing to mount.
        const instance = findAuthInstance(ctx, root);
        if (!instance || hasAuthHandler(ctx, nuxt, root)) return;
        ctx.report(
          diagnostics.NUXT0003({
            why: "Nuxt Better Auth should expose the standard server/api/auth/[...all] handler.",
            fix: "Add server/api/auth/[...all].ts using the Better Auth Nuxt handler, or register @nuxtjs/better-auth, which mounts it.",
          }),
          {
            ruleId: "nuxt-better-auth/require-standard-auth-handler-mount",
            severity: "warn",
            category: "auth",
            file: instance.file,
            range: instance.range,
          },
        );
      },
    };
  },
});

function hasAuthHandler(ctx: RuleContext, nuxt: NuxtProjectInfo, root: string): boolean {
  if (
    [...nuxt.serverDirs.api, ...nuxt.serverDirs.routes].some((file) =>
      /server\/api\/auth\/\[\.\.\.all\]\.[cm]?[jt]s$/.test(file),
    )
  )
    return true;
  const manifest = nuxt.manifest?.isCurrent ? nuxt.manifest : undefined;
  if (
    [...(manifest?.serverHandlers ?? []), ...(manifest?.resolvedServerHandlers ?? [])].some(
      (handler) => !handler.middleware && AUTH_CATCH_ALL_ROUTE.test(handler.route ?? ""),
    )
  )
    return true;
  const layerRoots = [root, ...nuxt.layers.map((layer) => resolve(ctx.project.root, layer.root))];
  return [...new Set(layerRoots)].some((layer) =>
    NUXT_CONFIG_FILES.some((name) => registersHandlerModule(join(layer, name), ctx)),
  );
}

/** Whether a Nuxt config's `modules` names a handler module; unreadable `modules` counts. */
function registersHandlerModule(file: string, ctx: RuleContext): boolean {
  const text = ctx.fs.readText(file);
  if (text === undefined) return false;
  const modules = configModules(file, text);
  if (!modules) return true;
  return modules.some((name) => HANDLER_MODULES.has(name));
}

/** Statically named entries of `modules`, or `undefined` when they cannot be read. */
function configModules(file: string, text: string): string[] | undefined {
  const program = parseProgram(file, text);
  if (!program) return undefined;
  const imports = new Map<string, string>();
  for (const statement of program.body)
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers)
        if (specifier.type === "ImportDefaultSpecifier")
          imports.set(specifier.local.name, statement.source.value);
  let config: Node | undefined = unwrapExpression(defaultExportOf(program), CONFIG_WRAPPERS);
  if (config?.type === "CallExpression" && config.arguments.length === 1)
    config = config.arguments.at(0);
  if (config?.type !== "ObjectExpression") return undefined;
  let modules: Expression | undefined;
  let modulesUnknown = false;
  for (const property of config.properties) {
    if (property.type === "SpreadElement") {
      // A later spread may replace an earlier static modules property.
      if (modules) modulesUnknown = true;
      continue;
    }
    // Dynamic unrelated properties do not prevent us from reading a static modules entry.
    if (property.computed) continue;
    const { key } = property;
    if (
      (key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined) ===
      "modules"
    ) {
      modules = property.value;
      modulesUnknown = false;
    }
  }
  if (modulesUnknown) return undefined;
  if (!modules) return [];
  if (modules.type !== "ArrayExpression") return undefined;
  const names: string[] = [];
  for (const entry of modules.elements) {
    const name = entry?.type === "ArrayExpression" ? entry.elements.at(0) : entry;
    if (name?.type === "Literal" && typeof name.value === "string") names.push(name.value);
    else if (name?.type === "Identifier") {
      const source = imports.get(name.name);
      if (source === undefined) return undefined;
      names.push(source);
    } else if (name?.type !== "CallExpression") return undefined;
  }
  return names;
}

function parseProgram(file: string, text: string): Program | undefined {
  try {
    const parsed = parseSync(file, text, { sourceType: "module", lang: "ts" });
    return parsed.errors.length ? undefined : parsed.program;
  } catch {
    return undefined;
  }
}

/** The first call to `betterAuth` imported from better-auth, under any local name. */
function betterAuthCall(file: string, text: string): { start: number; end: number } | undefined {
  if (!text.includes("better-auth")) return undefined;
  const program = parseProgram(file, text);
  if (!program) return undefined;
  const callees = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== "better-auth")
      continue;
    if (statement.importKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
      else if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        (specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value) === "betterAuth"
      )
        callees.add(specifier.local.name);
    }
  }
  if (!callees.size && !namespaces.size) return undefined;
  let found: Node | undefined;
  const visit = (node: unknown, shadowed = new Set<string>()) => {
    if (found || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, shadowed));
      return;
    }
    if (!isNode(node)) {
      for (const key in node) visit(Reflect.get(node, key), shadowed);
      return;
    }
    const callee = node.type === "CallExpression" ? node.callee : undefined;
    if (
      (callee?.type === "Identifier" && callees.has(callee.name) && !shadowed.has(callee.name)) ||
      (callee?.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "Identifier" &&
        namespaces.has(callee.object.name) &&
        !shadowed.has(callee.object.name) &&
        callee.property.name === "betterAuth")
    ) {
      found = callee;
      return;
    }
    if (isFunctionNode(node)) {
      const nestedShadowed = new Set(shadowed);
      addFunctionBindings(node, nestedShadowed);
      if (node.type === "FunctionExpression" && node.id?.name) nestedShadowed.add(node.id.name);
      for (const key in node) visit(Reflect.get(node, key), nestedShadowed);
      return;
    }
    if (node.type === "CatchClause") {
      const nestedShadowed = new Set(shadowed);
      addPatternNames(node.param, nestedShadowed);
      visit(node.body, nestedShadowed);
      return;
    }
    if (node.type === "BlockStatement") {
      const nestedShadowed = new Set(shadowed);
      for (const statement of node.body) {
        if (statement.type === "VariableDeclaration" && statement.kind !== "var")
          for (const declaration of statement.declarations)
            addPatternNames(declaration.id, nestedShadowed);
        else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration")
          addPatternNames(statement.id, nestedShadowed);
      }
      for (const statement of node.body) visit(statement, nestedShadowed);
      return;
    }
    if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      const nestedShadowed = new Set(shadowed);
      const parts =
        node.type === "ForStatement"
          ? [node.init, node.test, node.update, node.body]
          : [node.left, node.right, node.body];
      const binding = parts[0];
      if (binding?.type === "VariableDeclaration" && binding.kind !== "var")
        for (const declaration of binding.declarations)
          addPatternNames(declaration.id, nestedShadowed);
      // A lexical loop binding is in scope throughout the loop expressions and body.
      // Use the nested set for every part so shadowed calls in an initializer, test,
      // update, or for-in/of RHS cannot be mistaken for the imported factory.
      for (const part of parts) visit(part, nestedShadowed);
      return;
    }
    for (const key in node) visit(Reflect.get(node, key), shadowed);
  };
  visit(program.body);
  return found && { start: found.start, end: found.end };
}

function addPatternNames(pattern: Node | null | undefined, names: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === "Identifier") names.add(pattern.name);
  else if (pattern.type === "AssignmentPattern") addPatternNames(pattern.left, names);
  else if (pattern.type === "RestElement") addPatternNames(pattern.argument, names);
  else if (pattern.type === "ArrayPattern")
    pattern.elements.forEach((item) => addPatternNames(item, names));
  else if (pattern.type === "ObjectPattern")
    pattern.properties.forEach((property) =>
      addPatternNames(property.type === "RestElement" ? property.argument : property.value, names),
    );
}

/** Adds the names `node`'s parameters and body declare, outside nested functions, to `names`. */
function addFunctionBindings(node: FunctionNode, names: Set<string>): void {
  for (const param of node.params) addPatternNames(param, names);
  const scan = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(scan);
    if (isNode(value)) {
      if (value !== node && isFunctionNode(value)) return;
      if (value.type === "VariableDeclarator") addPatternNames(value.id, names);
      if (value.type === "FunctionDeclaration" || value.type === "ClassDeclaration")
        addPatternNames(value.id, names);
    }
    for (const key in value) scan(Reflect.get(value, key));
  };
  scan(node.body);
}

/** The first `betterAuth()` call, the server instance whose handler must be mounted. */
function findAuthInstance(ctx: RuleContext, root: string) {
  for (const pattern of INSTANCE_GLOBS) {
    for (const file of ctx.fs.glob(pattern, { cwd: root, exclude: ["**/node_modules/**"] })) {
      const text = ctx.fs.readText(file);
      const call = text === undefined ? undefined : betterAuthCall(file, text);
      if (text !== undefined && call)
        return { file, range: ctx.helpers.rangeFromOffsets(file, text, call.start, call.end) };
    }
  }
  return undefined;
}

const rules: DoctorRule[] = [requireStandardAuthHandlerMount];

export const nuxtBetterAuthRulePack = defineRulePack({
  name: "vite-doctor/nuxt-better-auth",
  version: "0.0.0",
  activation: {
    nuxt: ">=4",
    packages: ["better-auth", "nuxt-better-auth"],
    modules: ["nuxt-better-auth"],
  },
  rules,
  presets: { recommended: rules.map((rule) => rule.meta.id) },
});
