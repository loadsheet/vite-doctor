import type { ImportGraphEdge, RuleContext } from "../../../../core/index.js";
import { parseScript } from "../../../../core/internal/script.js";
import { parseSfcFile } from "../../../../core/internal/sfc.js";
import { createLocalEvidence } from "../../../typescript/rules/local-evidence.js";
import { type AnyNode, walkScriptLocal } from "./shared.js";

export async function nativeSetupContext(ctx: RuleContext) {
  const graph = await ctx.inventory.importGraph();
  const importers = graph.importersOf(ctx.file.path).filter((edge) => !edge.typeOnly);
  const conventionalName = defaultComposableName(ctx.file.path);
  if (
    conventionalName &&
    ctx.project.nuxt?.autoImportEnabled &&
    !ctx.project.nuxt.autoImportsAuthoritative &&
    !graph.files.some(
      (file) => file !== ctx.file.path && defaultComposableName(file) === conventionalName,
    )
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
  const local = createLocalEvidence(ctx.file.scriptAst);
  const localSetup = setupRange(ctx.sfc);
  const callers = new Map<string, SetupScript | null>();
  await Promise.all(
    [...new Set(importers.map((edge) => edge.from))].map(async (file) => {
      callers.set(file, await readSetupScript(ctx, file));
    }),
  );

  const results = new Map<AnyNode, boolean>();
  return (fn: AnyNode): boolean => {
    if (!fn || fn.type === "Program") return false;
    const cached = results.get(fn);
    if (cached !== undefined) return cached;
    const parent = fn.__doctorParent;
    const binding =
      fn.type === "FunctionDeclaration"
        ? fn.id
        : parent?.type === "VariableDeclarator" &&
            parent.init === fn &&
            parent.__doctorParent?.kind === "const"
          ? parent.id
          : null;
    const exported =
      (fn.type === "FunctionDeclaration" ? parent : parent?.__doctorParent?.__doctorParent)
        ?.type === "ExportNamedDeclaration";
    let active = false;
    if (binding?.type === "Identifier") {
      const references = local.references(binding);
      const entries = exported
        ? importers.map((edge) => entryThroughSetup(edge, binding.name, callers.get(edge.from)))
        : [];
      active =
        references.every((reference) => directlyAwaitedInSetup(reference, local, localSetup)) &&
        (exported ? entries.includes(true) && !entries.includes(false) : references.length > 0);
    }
    results.set(fn, active);
    return active;
  };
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
    ? { program, local: createLocalEvidence(program), setup: setupRange(sfc) }
    : null;
  ctx.cache.set(key, result);
  return result;
}

function entryThroughSetup(
  edge: ImportGraphEdge,
  name: string,
  script: SetupScript | null | undefined,
): boolean | undefined {
  if (edge.kind === "auto-import" && edge.specifier !== name) return undefined;
  if (!script) return false;
  const { program, local, setup } = script;
  const references: AnyNode[] = [];
  if (edge.kind === "auto-import") {
    walkScriptLocal(program, (node) => {
      if (node.type !== "Identifier" || node.name !== name || local.binding(node)) return;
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
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") return false;
        if (specifier.imported?.name === name && specifier.importKind !== "type")
          references.push(...local.references(specifier.local));
      }
    }
  } else return false;
  return references.length
    ? references.every((ref) => directlyAwaitedInSetup(ref, local, setup))
    : undefined;
}

function directlyAwaitedInSetup(ref: AnyNode, local: LocalEvidence, setup: SetupRange | undefined) {
  const call = local.parent(ref);
  const awaited = call && local.parent(call);
  return (
    !!setup &&
    call?.type === "CallExpression" &&
    call.callee === ref &&
    awaited?.type === "AwaitExpression" &&
    awaited.argument === call &&
    awaited.start >= setup.start &&
    awaited.end <= setup.end &&
    local.owner(ref)?.type === "Program"
  );
}
