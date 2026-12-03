import { dirname, resolve } from "pathe";
import picomatch from "picomatch";
import { unwrapExpression, TYPE_AND_PARENS } from "../../../../core/ast.js";
import { walkAstFacts } from "../../../../core/internal/facts.js";
import { memberPath, propertyName, type AnyNode } from "../shared.js";
import { evaluate, type Scope, type Value } from "./evaluate.js";
import { scriptExtensions, within, type ModuleReader } from "./modules.js";

export interface ResolveIdHook {
  scope: Scope;
  fn: AnyNode;
  filter: AnyNode;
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
    [...files].filter((file) => pattern.test(file.split("/").at(-1)!)).map(dirname),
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
  return [...directories].map((directory) => {
    const app: ViteApp = { directory, root: directory };
    const candidates = scriptExtensions
      .filter((extension) => pattern.test(`vite.config${extension}`))
      .map((extension) => resolve(directory, `vite.config${extension}`))
      .filter((file) => modules.ctx.fs.stat(file)?.isFile());
    const module = candidates.length === 1 ? modules.read(candidates[0]!) : null;
    if (!module) return app;
    const scope: Scope = { module, modules, locals: new Map(), depth: 0 };
    let config = unwrapExpression(
      module.program.body.find((node: AnyNode) => node.type === "ExportDefaultDeclaration")
        ?.declaration,
      TYPE_AND_PARENS,
    );
    if (config?.type === "CallExpression" && config.callee.type === "Identifier") {
      const binding = module.imports.get(config.callee.name);
      if (
        (binding?.source !== "vite" && binding?.source !== "vite-plus") ||
        binding.imported !== "defineConfig"
      )
        return app;
      config = unwrapExpression(config.arguments[0], TYPE_AND_PARENS);
    }
    if (config?.type === "Identifier")
      config = unwrapExpression(module.consts.get(config.name)?.init, TYPE_AND_PARENS);
    if (
      !staticObject(config) ||
      ["resolve", "environments", "experimental"].some((key) => filterProperty(config, key))
    )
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
  });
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
    const configFile = candidates[0]!;
    if (!files.has(configFile)) continue;
    const module = modules.read(configFile);
    if (!module) continue;
    const exported = module.program.body.find(
      (node: AnyNode) => node.type === "ExportDefaultDeclaration",
    );
    let config = unwrapExpression(exported?.declaration, TYPE_AND_PARENS);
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

function storybookPreHooks(hook: AnyNode, scope: Scope): ResolveIdHook[] {
  if (
    !["FunctionExpression", "ArrowFunctionExpression"].includes(hook?.type) ||
    hook.params[0]?.type !== "Identifier" ||
    hook.body.type !== "BlockStatement"
  )
    return [];
  const param = hook.params[0].name;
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

    const method = expression?.type === "CallExpression" && memberPath(expression.callee);
    if (method !== `${param}.plugins.unshift` && method !== `${param}.plugins.push`) {
      if (mayChangeStorybookPlugins(statement, param)) return [];
      continue;
    }
    const added: ResolveIdHook[] = [];
    if (
      !expression.arguments.every(
        (plugin: AnyNode) =>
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

function mayChangeStorybookPlugins(node: AnyNode, param: string, checkReturns = true): boolean {
  const otherConfigProperties = new Set<AnyNode>();
  let uncertain = false;
  walkAstFacts(node, (entry) => {
    const child = entry as AnyNode;
    if (checkReturns && child.type === "ReturnStatement") uncertain = true;
    if (child.type === "MemberExpression" && child.object?.type === "Identifier") {
      const property =
        !child.computed || child.property?.type === "Literal" ? propertyName(child.property) : null;
      if (property && property !== "plugins") otherConfigProperties.add(child.object);
    }
    if (child.type === "Identifier" && child.name === param && !otherConfigProperties.has(child))
      uncertain = true;
  });
  return uncertain;
}

export function owningApp(apps: ViteApp[], file: string): ViteApp | undefined {
  return apps
    .filter((app) => within(app.directory, file) || within(app.root, file))
    .sort((left, right) => ownershipDepth(right, file) - ownershipDepth(left, file))[0];
}

function ownershipDepth(app: ViteApp, file: string) {
  return within(app.root, file)
    ? Math.max(app.root.length, app.directory.length)
    : app.directory.length;
}

export function staticObject(node: AnyNode): boolean {
  return (
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (property: AnyNode) =>
        property.type === "Property" && !property.computed && property.kind === "init",
    )
  );
}

function collectPlugins(input: AnyNode, scope: Scope, hooks: ResolveIdHook[]): boolean {
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (!node || scope.depth > 24) return false;
  const next = { ...scope, depth: scope.depth + 1 };
  if (node.type === "ArrayExpression")
    return node.elements.every(
      (element: AnyNode) => !element || collectPlugins(element, next, hooks),
    );
  if (node.type === "CallExpression") {
    if (node.arguments.some((argument: AnyNode) => argument.type === "SpreadElement")) return false;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee?.type !== "Identifier") return false;
    const target = resolvePluginBinding(callee.name, scope);
    if (!target || !/Function/.test(target.node.type) || target.node.async || target.node.generator)
      return false;
    const locals = new Map<string, Value>();
    const fn = target.node;
    for (const [index, param] of fn.params.entries()) {
      if (param.type !== "Identifier") return false;
      const value = node.arguments[index] ? evaluate(node.arguments[index], scope) : undefined;
      locals.set(param.name, value);
    }
    const body = fn.body;
    const returned =
      body.type === "BlockStatement"
        ? body.body.length === 1 && body.body[0].type === "ReturnStatement"
          ? body.body[0].argument
          : null
        : body;
    return collectPlugins(returned, { ...target.scope, depth: next.depth, locals }, hooks);
  }
  if (node.type === "Identifier") {
    const target = resolvePluginBinding(node.name, scope);
    return (
      target !== undefined &&
      collectPlugins(target.node, { ...target.scope, depth: next.depth }, hooks)
    );
  }
  if (node.type === "Literal" && !node.value) return true;
  if (!staticObject(node)) return false;
  const apply = filterProperty(node, "apply");
  if (apply && evaluate(apply, scope) === "build") return true;
  if (apply && evaluate(apply, scope) !== "serve") return false;
  if (filterProperty(node, "config") || filterProperty(node, "configResolved")) return false;
  let fn = filterProperty(node, "resolveId");
  if (!fn) return true;
  if (filterProperty(node, "applyToEnvironment")) return false;
  let filter: AnyNode = null;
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
  if (!fn || !/Function/.test(fn.type) || fn.generator) return false;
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
): { node: AnyNode; scope: Scope } | undefined {
  if (scope.depth > 24 || scope.locals.has(name)) return undefined;
  const node =
    name === "*default*"
      ? scope.module.program.body.find(
          (statement: AnyNode) => statement.type === "ExportDefaultDeclaration",
        )?.declaration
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
  if (!module || !exported?.local) return undefined;
  return resolvePluginBinding(exported.local, {
    ...scope,
    module,
    locals: new Map(),
    depth: scope.depth + 1,
  });
}

export function filterProperty(filter: AnyNode, key: string): AnyNode {
  if (filter?.type !== "ObjectExpression") return null;
  for (const property of [...filter.properties].reverse()) {
    if (property.type === "Property" && !property.computed && propertyName(property.key) === key)
      return unwrapExpression(property.value, TYPE_AND_PARENS);
  }
  return null;
}
