import { relative } from "pathe";
import type { ImportGraphEdge, RuleContext } from "../../../../core/index.js";
import { isNuxtAppCall } from "../../../../core/internal/doctor-helpers/nuxt-hooks.js";
import { appAliases, sourcePath } from "../../../../core/internal/nuxt-import-paths.js";
import { parseScript } from "../../../../core/internal/script.js";
import { parseSfcFile } from "../../../../core/internal/sfc.js";
import { createLocalEvidence, expression } from "../../../typescript/rules/local-evidence.js";
import { type AnyNode, walkScriptLocal } from "./shared.js";
import { parentOf } from "../../../../core/ast.js";

export async function nativeSetupContext(ctx: RuleContext) {
  const graph = await ctx.inventory.importGraph();
  const importers = graph.importersOf(ctx.file.path).filter((edge) => !edge.typeOnly);
  const virtualImports = graph.edges.filter(
    (edge) => edge.kind === "import" && !edge.typeOnly && edge.specifier === "#imports",
  );
  const nuxt = ctx.project.nuxt;
  const conventionalName = defaultComposableName(ctx.file.path);
  const hasUnambiguousConventionalName =
    conventionalName &&
    !nuxt?.autoImportsAuthoritative &&
    !nuxt?.autoImports.has(conventionalName) &&
    !graph.files.some(
      (file) => file !== ctx.file.path && defaultComposableName(file) === conventionalName,
    );
  if (
    hasUnambiguousConventionalName &&
    nuxt?.autoImportEnabled === true &&
    nuxt.autoImportHasResolver !== true
  ) {
    for (const file of graph.files) {
      if (file === ctx.file.path || !ctx.fs.readText(file)?.includes(conventionalName)) continue;
      importers.push({
        from: file,
        to: ctx.file.path,
        kind: "auto-import",
        specifier: conventionalName,
        typeOnly: false,
      });
    }
  }
  // Boundary: core types the script AST as a record.
  const local = createLocalEvidence(ctx.file.scriptAst as AnyNode);
  const localSetup = setupRange(ctx.sfc);
  const registry = new Map(
    (nuxt?.runtimeAutoImportEntries ?? [...(nuxt?.autoImports.values() ?? [])])
      .filter((entry) => !entry.type)
      .map((entry) => [entry.as ?? entry.name, entry]),
  );
  const aliases = nuxt ? appAliases(nuxt) : [];
  const callers = new Map<string, SetupScript | null>();
  await Promise.all(
    [...new Set([...importers, ...virtualImports].map((edge) => edge.from))].map(async (file) => {
      callers.set(file, await readSetupScript(ctx, file));
    }),
  );

  const results = new Map<AnyNode, boolean>();
  return (fn: AnyNode): boolean => {
    if (!fn || fn.type === "Program") return false;
    const cached = results.get(fn);
    if (cached !== undefined) return cached;
    const managed = managedEntry(ctx, fn);
    if (managed) {
      const active = importers.every(
        (edge) =>
          entryThroughSetup(
            edge,
            "default",
            callers.get(edge.from),
            () => undefined,
            managed === "middleware" ? "direct-calls" : "all-references",
          ) !== false,
      );
      results.set(fn, active);
      return active;
    }
    const parent = parentOf(fn);
    const binding =
      fn.type === "FunctionDeclaration"
        ? fn.id
        : parent?.type === "VariableDeclarator" &&
            parent.init === fn &&
            parentOf(parent)?.kind === "const"
          ? parent.id
          : null;
    const exported =
      (fn.type === "FunctionDeclaration" ? parent : parentOf(parentOf(parent)))?.type ===
      "ExportNamedDeclaration";
    let active = false;
    if (binding?.type === "Identifier") {
      const references = local.references(binding);
      const virtualBinding = (name: string): boolean | undefined => {
        const entry = registry.get(name);
        if (entry) {
          if (entry.name !== binding.name) return undefined;
          const path = sourcePath(entry.from, aliases, ctx.project.root);
          if (!path) return name === binding.name && entry.kind !== "nuxt" ? false : undefined;
          if (path !== ctx.file.path && path !== ctx.file.path.replace(/\.[cm]?[jt]sx?$/, ""))
            return undefined;
          return !nuxt?.autoImportHasResolver;
        }
        if (name !== binding.name) return undefined;
        return (
          !!hasUnambiguousConventionalName &&
          name === conventionalName &&
          !nuxt?.autoImportHasResolver
        );
      };
      const entries = exported
        ? [
            ...importers.map((edge) =>
              entryThroughSetup(edge, binding.name, callers.get(edge.from), virtualBinding),
            ),
            ...virtualImports.map((edge) =>
              entryThroughSetup(edge, binding.name, callers.get(edge.from), virtualBinding),
            ),
          ]
        : [];
      active =
        references.every((reference) => directlyAwaitedInSetup(reference, local, localSetup)) &&
        (exported ? entries.includes(true) && !entries.includes(false) : references.length > 0);
    }
    results.set(fn, active);
    return active;
  };
}

function managedEntry(ctx: RuleContext, fn: AnyNode): "plugin" | "middleware" | false {
  const nuxt = ctx.project.nuxt;
  if (!nuxt) return false;
  const path = relative(nuxt.appDir, ctx.file.path);
  const plugin = /^plugins\/(?:[^/]+\/index|[^/]+)\.[cm]?[jt]s$/.test(path);
  const middleware = /^middleware\/[^/]+\.[cm]?[jt]s$/.test(path);
  if (!plugin && !middleware) return false;
  let entry = fn;
  const property = parentOf(fn);
  if (plugin && property?.type === "Property" && property.value === fn) {
    const options = parentOf(property);
    if (options?.type !== "ObjectExpression") return false;
    const setup = options.properties.findLast(
      (item: AnyNode) =>
        item.type !== "Property" || item.computed || (item.key.name ?? item.key.value) === "setup",
    );
    if (setup !== property || property.kind !== "init" || property.computed) return false;
    entry = options;
  }
  const call = parentOf(entry);
  const declaration = parentOf(call);
  return declaration?.type === "ExportDefaultDeclaration" &&
    declaration.declaration === call &&
    call.arguments?.[0] === entry &&
    isNuxtAppCall(call, plugin ? "defineNuxtPlugin" : "defineNuxtRouteMiddleware", nuxt)
    ? plugin
      ? "plugin"
      : "middleware"
    : false;
}

type LocalEvidence = ReturnType<typeof createLocalEvidence>;
type SetupRange = { start: number; end: number };
type SetupScript = { program: AnyNode; local: LocalEvidence; setup: SetupRange | undefined };

function defaultComposableName(file: string) {
  return /(?:^|\/)composables\/([\w$]+)\.[cm]?[jt]sx?$/.exec(file)?.[1];
}

function setupRange(sfc: RuleContext["sfc"]): SetupRange | undefined {
  const location = (sfc?.descriptor as AnyNode)?.scriptSetup?.loc;
  return location && { start: location.start.offset, end: location.end.offset };
}

async function readSetupScript(ctx: RuleContext, file: string): Promise<SetupScript | null> {
  const key = `nuxt:native-setup-context:${file}`;
  const cached = ctx.cache.get<SetupScript | null>(key);
  if (cached !== undefined) return cached;
  const text = ctx.fs.readText(file);
  const sfc =
    text !== undefined && file.endsWith(".vue") ? await parseSfcFile(file, text) : undefined;
  const program = sfc ? sfc.getScriptAst() : text === undefined ? null : parseScript(file, text);
  const result = program
    ? // Boundary: core types the script AST as a record.
      { program, local: createLocalEvidence(program as AnyNode), setup: setupRange(sfc) }
    : null;
  ctx.cache.set(key, result);
  return result;
}

function entryThroughSetup(
  edge: ImportGraphEdge,
  name: string,
  script: SetupScript | null | undefined,
  virtualBinding: (name: string) => boolean | undefined,
  evidence: "direct-calls" | "all-references" = "all-references",
): boolean | undefined {
  if (edge.kind === "auto-import" && edge.specifier !== name && !virtualBinding(edge.specifier))
    return undefined;
  if (!script) return false;
  const { program, local, setup } = script;
  const references: AnyNode[] = [];
  if (edge.kind === "auto-import") {
    walkScriptLocal(program, (node) => {
      if (node.type !== "Identifier" || node.name !== edge.specifier || local.binding(node)) return;
      const parent = local.parent(node);
      if (
        (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) ||
        (parent?.type === "ImportSpecifier" && parent.imported === node)
      )
        return;
      references.push(node);
    });
  } else if (edge.kind === "import") {
    for (const statement of program.body) {
      if (statement.type !== "ImportDeclaration" || statement.source.value !== edge.specifier)
        continue;
      if (statement.importKind === "type") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") return false;
        const imported =
          specifier.type === "ImportDefaultSpecifier"
            ? "default"
            : (specifier.imported?.name ?? specifier.imported?.value);
        if (!imported || specifier.importKind === "type") continue;
        const matches =
          edge.specifier === "#imports" ? virtualBinding(imported) : imported === name || undefined;
        if (matches === undefined) continue;
        const reads = local
          .references(specifier.local)
          .filter((ref) => local.parent(ref) !== specifier);
        if (!matches && reads.length) return false;
        references.push(...reads);
      }
    }
  } else return false;
  const entries =
    evidence === "direct-calls" ? references.filter((ref) => directCall(ref, local)) : references;
  return entries.length
    ? entries.every((ref) => directlyAwaitedInSetup(ref, local, setup))
    : undefined;
}

function directCall(ref: AnyNode, local: LocalEvidence): AnyNode {
  let callee = ref;
  let parent = local.parent(callee);
  while (parent && expression(parent, true) === ref) {
    callee = parent;
    parent = local.parent(callee);
  }
  return parent?.type === "CallExpression" && parent.callee === callee ? parent : null;
}

function directlyAwaitedInSetup(ref: AnyNode, local: LocalEvidence, setup: SetupRange | undefined) {
  const call = directCall(ref, local);
  const parent = call && local.parent(call);
  const value = parent?.type === "ChainExpression" ? parent : call;
  const awaited = value && local.parent(value);
  return (
    !!setup &&
    awaited?.type === "AwaitExpression" &&
    awaited.argument === value &&
    awaited.start >= setup.start &&
    awaited.end <= setup.end &&
    local.owner(ref)?.type === "Program"
  );
}
