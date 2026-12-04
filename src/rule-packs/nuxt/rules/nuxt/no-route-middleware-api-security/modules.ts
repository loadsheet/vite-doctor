import type { RuleContext, RuleFileSystem } from "../../../../../core/primitives.js";
import type { Directive, Program, Statement } from "oxc-parser";
import { dirname, extname, join, resolve } from "pathe";
import {
  isFunctionNode,
  scopeNode,
  type FunctionNode,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { parseScriptSync } from "../../../../../core/internal/script.js";
import {
  analyzeScriptProgram,
  type ScopeReference,
} from "../../../../../core/internal/script-scope.js";
import { exportedName } from "../../../../../core/internal/shared-state-sources.js";

export const ON_REQUEST_SOURCES = ["h3", "nitro/h3", "#imports"];

export function staticPropertyName(node: Node): string {
  if (node.type !== "MemberExpression" && node.type !== "Property") return "";
  const key = node.type === "MemberExpression" ? node.property : node.key;
  if (!node.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : "";
}

export type ScriptReferences = Map<unknown, ScopeReference>;

const referencesByProgram = new WeakMap<object, ScriptReferences>();

export function scriptReferences(program: Program): ScriptReferences {
  let references = referencesByProgram.get(program);
  if (!references) {
    references = new Map(
      analyzeScriptProgram(program, "module").scopes.flatMap((scope) =>
        scope.references.map((reference) => [reference.identifier, reference] as const),
      ),
    );
    referencesByProgram.set(program, references);
  }
  return references;
}

export function serverImportName(
  references: ScriptReferences,
  callee: Node | null | undefined,
  sources: string[],
): string | undefined {
  if (callee?.type !== "Identifier") return;
  const reference = references.get(callee);
  if (!reference) return;
  if (!reference.resolved) return callee.name;
  const definition = reference.resolved.defs.at(0);
  if (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type" &&
    definition.parent.type === "ImportDeclaration" &&
    definition.parent.importKind !== "type" &&
    sources.includes(definition.parent.source.value)
  ) {
    const imported = definition.node.imported;
    return imported.type === "Identifier" ? imported.name : imported.value;
  }
}

export function localConst(
  references: ScriptReferences,
  node: Node | null | undefined,
): NodeOf<"VariableDeclarator"> | undefined {
  if (node?.type !== "Identifier") return;
  const definition = references.get(node)?.resolved?.defs.at(0);
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return;
  const declarator = scopeNode(definition.node);
  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

export function bindsName(pattern: Node | null | undefined, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "ObjectPattern")
    return pattern.properties.some((item) =>
      bindsName(item.type === "RestElement" ? item.argument : item.value, name),
    );
  if (pattern.type === "ArrayPattern")
    return pattern.elements.some((item) => bindsName(item, name));
  if (pattern.type === "AssignmentPattern") return bindsName(pattern.left, name);
  if (pattern.type === "RestElement") return bindsName(pattern.argument, name);
  return false;
}

type RequestCall = NodeOf<"CallExpression"> & { callee: NodeOf<"Identifier"> };

// `toWebRequest(event)`: a call of an identifier with the event as its only argument.
export function isCurrentRequest(
  node: Node | null | undefined,
  event: string,
): node is RequestCall {
  if (node?.type !== "CallExpression" || node.callee.type !== "Identifier") return false;
  const argument = node.arguments.at(0);
  return node.arguments.length === 1 && argument?.type === "Identifier" && argument.name === event;
}

export interface ParsedModule {
  file: string;
  program: Program;
}

// A function that may guard, or an `onRequest(...)` middleware bound to a const.
type GuardFn = FunctionNode | NodeOf<"CallExpression">;

export interface GuardFunction {
  module: ParsedModule;
  fn: GuardFn;
}

export interface GuardResolver {
  ctx: RuleContext;
  configured: Set<string>;
  verdicts: Map<string, GuardVerdict | null>;
  modules: Map<string, ParsedModule | null>;
  autoImports?: Map<string, GuardFunction[]>;
}

// `sync` guards throw before returning, so a caller does not need to await them.
export type GuardVerdict = { sync: boolean };

const resolvers = new WeakMap<RuleContext, GuardResolver>();

export function guardResolver(ctx: RuleContext): GuardResolver {
  let resolver = resolvers.get(ctx);
  if (!resolver) {
    const options = ctx.options;
    const guards =
      options && typeof options === "object" && "guards" in options ? options.guards : undefined;
    resolver = {
      ctx,
      configured: new Set(
        Array.isArray(guards) ? guards.filter((name) => typeof name === "string") : [],
      ),
      verdicts: new Map(),
      modules: new Map(),
    };
    resolvers.set(ctx, resolver);
  }
  return resolver;
}

function parseModule(resolver: GuardResolver, file: string): ParsedModule | null {
  if (resolver.modules.has(file)) return resolver.modules.get(file) ?? null;
  let module: ParsedModule | null = null;
  try {
    const parsed = parseScriptSync(file, readProjectFile(resolver.ctx.fs, file), {
      astType: "ts",
      range: true,
    });
    if (!parsed.errors.length) module = { file, program: parsed.program };
  } catch {
    module = null;
  }
  resolver.modules.set(file, module);
  return module;
}

export function findGuardFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
): GuardFunction | undefined {
  const local = localFunction(module, name);
  if (local !== undefined) return local ?? undefined;
  for (const statement of module.program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const specifier = statement.specifiers.find((item) => item.local.name === name);
    if (!specifier) continue;
    if (
      specifier.type === "ImportNamespaceSpecifier" ||
      (specifier.type === "ImportSpecifier" && specifier.importKind === "type")
    )
      return undefined;
    const exportName =
      specifier.type === "ImportDefaultSpecifier" ? "default" : exportedName(specifier.imported);
    if (statement.source.value === "#imports") {
      const candidates = serverUtilExports(resolver).get(exportName) ?? [];
      return candidates.length === 1 ? candidates[0] : undefined;
    }
    const target = resolveProjectModule(resolver.ctx, module.file, statement.source.value);
    const imported = target ? parseModule(resolver, target) : null;
    if (!imported) return undefined;
    return exportedFunction(resolver, imported, exportName, new Set());
  }
  // Unbound: Nitro auto-imports server utils, so accept one unambiguous exported definition.
  const candidates = serverUtilExports(resolver).get(name) ?? [];
  return candidates.length === 1 ? candidates[0] : undefined;
}

// undefined when the module does not bind the name, null when it binds something else.
export function localFunction(
  module: ParsedModule,
  name: string,
  statements: (Directive | Statement)[] = module.program.body,
): GuardFunction | null | undefined {
  for (const item of statements) {
    const statement =
      item.type === "ExportNamedDeclaration" && item.declaration ? item.declaration : item;
    if (statement.type === "FunctionDeclaration" && statement.id?.name === name)
      return statement.body ? { module, fn: statement } : null;
    if (statement.type === "ClassDeclaration" && statement.id?.name === name) return null;
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of statement.declarations) {
      if (!bindsName(declarator.id, name)) continue;
      const init = declarator.init;
      const guard =
        init?.type === "ArrowFunctionExpression" ||
        init?.type === "FunctionExpression" ||
        (init?.type === "CallExpression" &&
          serverImportName(scriptReferences(module.program), init.callee, ON_REQUEST_SOURCES) ===
            "onRequest")
          ? init
          : undefined;
      return statement.kind === "const" && declarator.id.type === "Identifier" && guard
        ? { module, fn: guard }
        : null;
    }
  }
  return undefined;
}

function exportedFunction(
  resolver: GuardResolver,
  module: ParsedModule,
  name: string,
  visited: Set<string>,
): GuardFunction | undefined {
  const key = `${module.file}\0${name}`;
  if (visited.has(key)) return undefined;
  visited.add(key);
  for (const statement of module.program.body) {
    if (name === "default" && statement.type === "ExportDefaultDeclaration") {
      const value = statement.declaration;
      if (isFunctionNode(value)) return value.body ? { module, fn: value } : undefined;
      return value.type === "Identifier"
        ? (localFunction(module, value.name) ?? undefined)
        : undefined;
    }
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    if (statement.declaration) {
      const local = localFunction(module, name, [statement]);
      if (local) return { module, fn: local.fn };
      continue;
    }
    const specifier = statement.specifiers.find(
      (item) => item.exportKind !== "type" && exportedName(item.exported) === name,
    );
    if (!specifier) continue;
    const local = exportedName(specifier.local);
    if (!statement.source) return findGuardFunction(resolver, module, local);
    const target = resolveProjectModule(resolver.ctx, module.file, statement.source.value);
    const reexported = target ? parseModule(resolver, target) : null;
    return reexported ? exportedFunction(resolver, reexported, local, visited) : undefined;
  }
  return undefined;
}

export function serverUtilExports(resolver: GuardResolver): Map<string, GuardFunction[]> {
  if (resolver.autoImports) return resolver.autoImports;
  const { ctx } = resolver;
  const exports = new Map<string, GuardFunction[]>();
  const directories = new Set([
    resolve(ctx.project.root, "server/utils"),
    ...(ctx.project.nuxt?.layers ?? []).map((layer) =>
      resolve(ctx.project.root, layer.serverDir ?? join(layer.root, "server"), "utils"),
    ),
  ]);
  for (const directory of directories) {
    for (const entry of ctx.fs.readDirRecursive(directory) ?? []) {
      const file = resolve(directory, entry);
      if (!/\.[cm]?[jt]s$/.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
      const module = parseModule(resolver, file);
      if (!module) continue;
      for (const statement of module.program.body) {
        if (statement.type !== "ExportNamedDeclaration" || !statement.declaration) continue;
        const declaration = statement.declaration;
        const names =
          declaration.type === "FunctionDeclaration"
            ? [declaration.id?.name]
            : declaration.type === "VariableDeclaration"
              ? declaration.declarations.map((item) =>
                  item.id.type === "Identifier" ? item.id.name : undefined,
                )
              : [];
        for (const name of names) {
          const fn = name && localFunction(module, name);
          if (!fn) continue;
          exports.set(name, [...(exports.get(name) ?? []), fn]);
        }
      }
    }
  }
  resolver.autoImports = exports;
  return exports;
}

export function resolveProjectModule(
  ctx: RuleContext,
  file: string,
  source: string,
): string | undefined {
  // The rule requires a Nuxt project, so every caller has one.
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return undefined;
  const layer = [...nuxt.layers]
    .filter((layer) => {
      const root = resolve(ctx.project.root, layer.root);
      return root !== ctx.project.root && file.startsWith(`${root}/`);
    })
    .sort((a, b) => b.root.length - a.root.length)
    .at(0);
  const aliases: Record<string, string> = {
    "~~": ctx.project.root,
    "@@": ctx.project.root,
    "~": nuxt.appDir,
    "@": nuxt.appDir,
    ...(nuxt.manifest?.isCurrent ? nuxt.manifest.aliases : {}),
    ...(layer && nuxt.localLayerAliases === true
      ? {
          "~~": resolve(ctx.project.root, layer.root),
          "@@": resolve(ctx.project.root, layer.root),
          "~": resolve(ctx.project.root, layer.srcDir ?? layer.root),
          "@": resolve(ctx.project.root, layer.srcDir ?? layer.root),
        }
      : {}),
  };
  const alias = Object.keys(aliases)
    .sort((a, b) => b.length - a.length)
    .find((key) => source === key || source.startsWith(`${key}/`));
  const base = source.startsWith(".")
    ? resolve(dirname(file), source)
    : alias
      ? resolve(ctx.project.root, aliases[alias], source.slice(alias.length + 1))
      : undefined;
  if (!base) return undefined;
  const candidates = extname(base)
    ? [base]
    : [
        ...["ts", "js", "mts", "mjs", "cts", "cjs"].map((extension) => `${base}.${extension}`),
        ...["ts", "js", "mts", "mjs", "cts", "cjs"].map((extension) =>
          resolve(base, `index.${extension}`),
        ),
      ];
  return candidates.find((candidate) => ctx.fs.exists(candidate));
}

export function readProjectFile(fs: RuleFileSystem, file: string): string {
  return fs.readText(file) ?? "";
}
