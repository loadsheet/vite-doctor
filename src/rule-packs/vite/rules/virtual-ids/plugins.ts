import type { Expression } from "oxc-parser";
import { dirname, resolve } from "pathe";
import picomatch from "picomatch";
import {
  propertyName,
  unwrapExpression,
  walk,
  TYPE_AND_PARENS,
  defaultExportOf,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";
import { memberPath } from "../shared.js";
import { evaluate, type Scope, type Value } from "./evaluate.js";
import { scriptExtensions, within, type ModuleReader } from "./modules.js";

export interface ResolveIdHook {
  scope: Scope;
  fn: FunctionNode;
  filter: Expression | null;
  priority: number;
  enforce: number;
  beforeBuiltin: boolean;
}

export interface ViteApp {
  directory: string;
  root: string;
  hooks?: ResolveIdHook[];
}

export function viteApps(modules: ModuleReader, files: ReadonlySet<string>): ViteApp[] {
  const pattern = /^vite\.config\.[cm]?[jt]s$/;
  const directories = new Set(
    [...files].filter((file) => pattern.test(file.slice(file.lastIndexOf("/") + 1))).map(dirname),
  );
  const checked = new Set<string>();
  for (const file of files) {
    for (
      let directory = dirname(file);
      within(modules.ctx.project.root, directory);
      directory = dirname(directory)
    ) {
      if (directories.has(directory) || checked.has(directory)) break;
      checked.add(directory);
      if (
        scriptExtensions.some((extension) =>
          modules.ctx.fs.stat(resolve(directory, `vite.config${extension}`))?.isFile(),
        )
      ) {
        directories.add(directory);
        break;
      }
      if (directory === modules.ctx.project.root) break;
    }
  }
  return [...directories].map((directory) => viteApp(modules, directory, pattern));
}

function viteApp(modules: ModuleReader, directory: string, pattern: RegExp): ViteApp {
  const app: ViteApp = { directory, root: directory };
  const candidates = scriptExtensions
    .filter((extension) => pattern.test(`vite.config${extension}`))
    .map((extension) => resolve(directory, `vite.config${extension}`))
    .filter((file) => modules.ctx.fs.stat(file)?.isFile());
  const module = candidates.length === 1 ? modules.read(candidates[0]) : null;
  if (!module) return app;
  const scope: Scope = { module, modules, locals: new Map(), depth: 0 };
  let config: Node | null | undefined = unwrapExpression(
    defaultExportOf(module.program),
    TYPE_AND_PARENS,
  );
  if (config?.type === "CallExpression" && config.callee.type === "Identifier") {
    const binding = module.imports.get(config.callee.name);
    if (
      (binding?.source !== "vite" && binding?.source !== "vite-plus") ||
      binding.imported !== "defineConfig"
    )
      return app;
    config = unwrapExpression(config.arguments.at(0), TYPE_AND_PARENS);
  }
  if (config?.type === "Identifier")
    config = unwrapExpression(module.consts.get(config.name)?.init, TYPE_AND_PARENS);
  if (!staticObject(config)) return app;
  const object = config;
  if (["resolve", "environments", "experimental"].some((key) => filterProperty(object, key)))
    return app;
  const root = filterProperty(config, "root");
  if (root) {
    const value = evaluate(root, scope);
    if (typeof value !== "string") return app;
    app.root = resolve(directory, value);
  }
  const hooks: ResolveIdHook[] = [];
  const plugins = filterProperty(config, "plugins");
  if (plugins && !collectPlugins(plugins, scope, hooks)) return app;
  app.hooks = hooks.sort(
    (left, right) => left.priority - right.priority || left.enforce - right.enforce,
  );
  return app;
}

export interface StorybookApp extends ViteApp {
  config: string;
  matchesStory: (path: string) => boolean;
}

export function storybookApps(modules: ModuleReader, files: ReadonlySet<string>): StorybookApp[] {
  const { ctx } = modules;
  const roots = new Set([
    ctx.project.root,
    ...(ctx.project.workspacePackages ?? []).map(({ root }) => resolve(ctx.project.root, root)),
  ]);
  const apps: StorybookApp[] = [];
  for (const root of roots) {
    const directory = resolve(root, ".storybook");
    const candidates = scriptExtensions
      .map((extension) => resolve(directory, `main${extension}`))
      .filter((file) => ctx.fs.stat(file)?.isFile());
    if (candidates.length !== 1) continue;
    const configFile = candidates[0];
    if (!files.has(configFile)) continue;
    const module = modules.read(configFile);
    if (!module) continue;
    let config: Node | null | undefined = unwrapExpression(
      defaultExportOf(module.program),
      TYPE_AND_PARENS,
    );
    if (config?.type === "Identifier")
      config = unwrapExpression(module.consts.get(config.name)?.init, TYPE_AND_PARENS);
    if (!staticObject(config)) continue;
    const scope: Scope = { module, modules, locals: new Map(), depth: 0 };
    const framework = filterProperty(config, "framework");
    const name = evaluate(filterProperty(framework, "name") ?? framework, scope);
    if (typeof name !== "string" || !/^@storybook(?:-vue\/nuxt|\/[^/]+-vite)$/.test(name)) continue;
    const stories = evaluate(filterProperty(config, "stories"), scope);
    if (!Array.isArray(stories)) continue;
    const patterns = stories.filter((story): story is string => typeof story === "string");
    if (!patterns.length) continue;
    const matchesStory = picomatch(patterns, { dot: true });
    const hooks = storybookPreHooks(filterProperty(config, "viteFinal"), scope);
    if (hooks.length) apps.push({ directory, root, config: configFile, matchesStory, hooks });
  }
  return apps;
}

function storybookPreHooks(hook: Expression | null, scope: Scope): ResolveIdHook[] {
  if (hook?.type !== "FunctionExpression" && hook?.type !== "ArrowFunctionExpression") return [];
  const config = hook.params.at(0);
  if (config?.type !== "Identifier" || hook.body?.type !== "BlockStatement") return [];
  const param = config.name;
  const statements = hook.body.body;
  const last = statements.at(-1);
  if (
    last?.type !== "ReturnStatement" ||
    last.argument?.type !== "Identifier" ||
    last.argument.name !== param
  )
    return [];

  const hooks: ResolveIdHook[] = [];
  for (const statement of statements.slice(0, -1)) {
    const expression =
      statement.type === "ExpressionStatement"
        ? unwrapExpression(statement.expression, TYPE_AND_PARENS)
        : null;
    if (
      expression?.type === "AssignmentExpression" &&
      expression.operator === "??=" &&
      memberPath(expression.left) === `${param}.plugins` &&
      expression.right.type === "ArrayExpression" &&
      expression.right.elements.length === 0
    )
      continue;

    const method = expression?.type === "CallExpression" ? memberPath(expression.callee) : null;
    if (
      expression?.type !== "CallExpression" ||
      (method !== `${param}.plugins.unshift` && method !== `${param}.plugins.push`)
    ) {
      if (mayChangeStorybookPlugins(statement, param)) return [];
      continue;
    }
    const added: ResolveIdHook[] = [];
    if (
      !expression.arguments.every(
        (plugin) =>
          !mayChangeStorybookPlugins(plugin, param, false) && collectPlugins(plugin, scope, added),
      )
    )
      return [];
    if (method.endsWith(".unshift")) hooks.unshift(...added);
    else hooks.push(...added);
  }
  // viteFinal inherits Storybook's plugins. A prepend with enforce: pre runs before ordinary hooks.
  return hooks.sort(
    (left, right) => left.priority - right.priority || left.enforce - right.enforce,
  );
}

function mayChangeStorybookPlugins(node: Node, param: string, checkReturns = true): boolean {
  const otherConfigProperties = new Set<Node>();
  let uncertain = false;
  walk(node, (child) => {
    if (checkReturns && child.type === "ReturnStatement") uncertain = true;
    if (child.type === "MemberExpression" && child.object.type === "Identifier") {
      const property = child.computed ? literalKey(child.property) : child.property.name;
      if (property && property !== "plugins") otherConfigProperties.add(child.object);
    }
    if (child.type === "Identifier" && child.name === param && !otherConfigProperties.has(child))
      uncertain = true;
  });
  return uncertain;
}

/** The key a computed string or number literal spells: `"a"` and `1` in `x["a"]`, `x[1]`. */
function literalKey(node: Node): string | null {
  if (node.type !== "Literal") return null;
  return typeof node.value === "string" || typeof node.value === "number"
    ? String(node.value)
    : null;
}

export function owningApp(apps: ViteApp[], file: string): ViteApp | undefined {
  return apps
    .filter((app) => within(app.directory, file) || within(app.root, file))
    .sort((left, right) => ownershipDepth(right, file) - ownershipDepth(left, file))
    .at(0);
}

function ownershipDepth(app: ViteApp, file: string) {
  return within(app.root, file)
    ? Math.max(app.root.length, app.directory.length)
    : app.directory.length;
}

export function staticObject(node: Node | null | undefined): node is NodeOf<"ObjectExpression"> {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (property) => property.type === "Property" && !property.computed && property.kind === "init",
    )
  );
}

/** A function the analysis can call: oxc gives declarations without a body a `Function` node too. */
function isFunction(node: Node): node is FunctionNode {
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "TSDeclareFunction":
    case "TSEmptyBodyFunctionExpression":
      return true;
    default:
      return false;
  }
}

function collectPlugins(
  input: Node | null | undefined,
  scope: Scope,
  hooks: ResolveIdHook[],
): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || scope.depth > 24) return false;
  const next = { ...scope, depth: scope.depth + 1 };
  if (node.type === "ArrayExpression")
    return node.elements.every((element) => !element || collectPlugins(element, next, hooks));
  if (node.type === "CallExpression") return collectFactoryPlugins(node, scope, next.depth, hooks);
  if (node.type === "Identifier") {
    const target = resolvePluginBinding(node.name, scope);
    return (
      target !== undefined &&
      collectPlugins(target.node, { ...target.scope, depth: next.depth }, hooks)
    );
  }
  if (node.type === "Literal" && !node.value) return true;
  if (!staticObject(node)) return false;
  return collectPluginObject(node, scope, hooks);
}

/** `plugin(options)`: binds the factory's parameters and reads the plugin it returns. */
function collectFactoryPlugins(
  node: NodeOf<"CallExpression">,
  scope: Scope,
  depth: number,
  hooks: ResolveIdHook[],
): boolean {
  if (node.arguments.some((argument) => argument.type === "SpreadElement")) return false;
  const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
  if (callee.type !== "Identifier") return false;
  const target = resolvePluginBinding(callee.name, scope);
  if (!target || !isFunction(target.node) || target.node.async || target.node.generator)
    return false;
  const locals = new Map<string, Value>();
  const fn = target.node;
  for (const [index, param] of fn.params.entries()) {
    if (param.type !== "Identifier") return false;
    const argument = node.arguments.at(index);
    locals.set(param.name, argument ? evaluate(argument, scope) : undefined);
  }
  const body = fn.body;
  const only = body?.type === "BlockStatement" && body.body.length === 1 ? body.body.at(0) : null;
  const returned =
    body?.type === "BlockStatement"
      ? only?.type === "ReturnStatement"
        ? only.argument
        : null
      : body;
  return collectPlugins(returned, { ...target.scope, depth, locals }, hooks);
}

/** A plugin object literal: records its `resolveId` hook when Doctor can read when it runs. */
function collectPluginObject(
  node: NodeOf<"ObjectExpression">,
  scope: Scope,
  hooks: ResolveIdHook[],
): boolean {
  const apply = filterProperty(node, "apply");
  if (apply && evaluate(apply, scope) === "build") return true;
  if (apply && evaluate(apply, scope) !== "serve") return false;
  if (filterProperty(node, "config") || filterProperty(node, "configResolved")) return false;
  let fn = filterProperty(node, "resolveId");
  if (!fn) return true;
  if (filterProperty(node, "applyToEnvironment")) return false;
  let filter: Expression | null = null;
  let priority = 0;
  if (staticObject(fn)) {
    const order = filterProperty(fn, "order");
    if (order) {
      const value = evaluate(order, scope);
      if (value !== "pre" && value !== "post") return false;
      priority = value === "pre" ? -1 : 1;
    }
    filter = filterProperty(fn, "filter");
    fn = filterProperty(fn, "handler");
  }
  if (!fn || !isFunction(fn) || fn.generator) return false;
  const enforceNode = filterProperty(node, "enforce");
  const enforceValue = enforceNode ? evaluate(enforceNode, scope) : undefined;
  if (enforceValue !== undefined && enforceValue !== "pre" && enforceValue !== "post") return false;
  const enforce = enforceValue === "pre" ? -1 : enforceValue === "post" ? 1 : 0;
  hooks.push({
    scope,
    fn,
    filter,
    priority,
    enforce,
    beforeBuiltin: priority < 0 || (priority === 0 && enforce < 0),
  });
  return true;
}

function resolvePluginBinding(
  name: string,
  scope: Scope,
): { node: Node; scope: Scope } | undefined {
  if (scope.depth > 24 || scope.locals.has(name)) return undefined;
  const node =
    name === "*default*"
      ? defaultExportOf(scope.module.program)
      : (scope.module.consts.get(name)?.init ?? scope.module.functions.get(name));
  if (node)
    return {
      node: unwrapExpression(node, TYPE_AND_PARENS),
      scope: { ...scope, locals: new Map() },
    };
  const imported = scope.module.imports.get(name);
  if (!imported) return undefined;
  const file = scope.modules.resolveImport(scope.module.path, imported.source);
  const module = file ? scope.modules.read(file) : null;
  const exported = module?.exports.get(imported.imported);
  if (!module || !exported || !("local" in exported)) return undefined;
  return resolvePluginBinding(exported.local, {
    ...scope,
    module,
    locals: new Map(),
    depth: scope.depth + 1,
  });
}

/** The value of the last static `key` property of an object literal, without type wrappers. */
export function filterProperty(filter: Node | null | undefined, key: string): Expression | null {
  if (filter?.type !== "ObjectExpression") return null;
  for (const property of [...filter.properties].reverse()) {
    if (property.type === "Property" && !property.computed && propertyName(property) === key)
      return unwrapExpression(property.value, TYPE_AND_PARENS);
  }
  return null;
}
