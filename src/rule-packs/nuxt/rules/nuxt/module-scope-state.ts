import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  resolvesToModuleBinding,
  staticMemberName,
} from "../../../../core/internal/request-values.js";
import { findStatementBinding } from "../../../../core/internal/script-index.js";
import { nearestFunctionOrProgram } from "./shared.js";
import {
  isNodeOf,
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

export interface SourceRange {
  start: number;
  end: number;
}

// `<script setup>` bindings belong to one component instance and its top level runs on every
// render; only a plain `<script>` block is evaluated once per module.
export function blockRange(ctx: RuleContext, block: "script" | "scriptSetup"): SourceRange | null {
  // Boundary: SfcHandle types its descriptor as unknown; @vue/compiler-sfc parsed it.
  const loc = (ctx.sfc?.descriptor as SFCDescriptor | undefined)?.[block]?.loc;
  return loc ? { start: loc.start.offset, end: loc.end.offset } : null;
}

export function inRange(node: Node, range: SourceRange | null) {
  return Boolean(range && node.start >= range.start && node.end <= range.end);
}

const sfcScopes = new WeakMap<Program, Map<string, Program>>();

export function setupBinding(program: Node, name: string, setup: SourceRange | null) {
  return setup ? bindingInRange(program, name, setup) : null;
}

export function bindingInRange(program: Node, name: string, range: SourceRange) {
  // resolveLexicalBinding types its scope as a Node, but only ever passes the Program.
  if (program.type !== "Program") return null;
  let scopes = sfcScopes.get(program);
  if (!scopes) sfcScopes.set(program, (scopes = new Map()));
  const key = `${range.start}:${range.end}`;
  let scope = scopes.get(key);
  if (!scope) {
    scope = { ...program, body: program.body.filter((node) => inRange(node, range)) };
    scopes.set(key, scope);
  }
  return findStatementBinding(scope, name);
}

export function resolvesToModuleState(
  node: NodeOf<"Identifier">,
  program: Program,
  setup: SourceRange | null,
) {
  return (
    resolvesToModuleBinding(node, node.name) &&
    (!inRange(node, setup) || !setupBinding(program, node.name, setup))
  );
}

/** The range that holds module-scope declarations: the plain `<script>` block of an SFC. */
export function moduleScriptRange(ctx: RuleContext): SourceRange | null {
  return ctx.file.relativePath.endsWith(".vue")
    ? blockRange(ctx, "script")
    : { start: 0, end: Infinity };
}

/** A write that can run while the server renders a request, as far as the file shows. */
export function isRequestTimeWrite(ctx: RuleContext, node: Node, setup: SourceRange | null) {
  if (nearestFunctionOrProgram(node)?.type === "Program" && !inRange(node, setup)) return false;
  if (followsServerReturn(ctx, node)) return false;
  return !ctx.helpers.isClientOnlyExecutionContext(node, ctx.file.text, ctx.project.nuxt);
}

// An `if (import.meta.server) return` earlier in an enclosing block, including the blocks of
// functions that register the callback holding the write.
function followsServerReturn(ctx: RuleContext, node: Node) {
  for (let child = node, current = parentOf(node); current;) {
    if (current.type === "BlockStatement" || current.type === "Program") {
      for (const statement of current.body) {
        if (statement === child) break;
        if (isServerReturnGuard(ctx, statement)) return true;
      }
    }
    child = current;
    current = parentOf(current);
  }
  return false;
}

function isServerReturnGuard(ctx: RuleContext, statement: Node) {
  if (statement.type !== "IfStatement") return false;
  const exit =
    statement.consequent.type === "BlockStatement"
      ? statement.consequent.body.at(0)
      : statement.consequent;
  return (
    exit?.type === "ReturnStatement" &&
    isServerTest(ctx, unwrapExpression(statement.test, TYPE_AND_PARENS))
  );
}

function isServerTest(ctx: RuleContext, test: Node): boolean {
  if (test.type === "LogicalExpression" && test.operator === "||")
    return (
      isServerTest(ctx, unwrapExpression(test.left, TYPE_AND_PARENS)) ||
      isServerTest(ctx, unwrapExpression(test.right, TYPE_AND_PARENS))
    );
  const text = ctx.file.text.slice(test.start, test.end);
  return (
    text === "import.meta.server" ||
    /^typeof\s+(?:window|document|localStorage|sessionStorage|navigator)\s*={2,3}\s*["']undefined["']$/.test(
      text,
    )
  );
}

/**
 * The name `callee` imports when it resolves to an import whose source `fromSource` accepts, or to
 * a Nuxt auto-import from such a source. Null for locals, other modules, and unproven globals.
 */
export function importedName(
  ctx: RuleContext,
  callee: Node,
  fromSource: (source: string) => boolean,
  { fallbackOnStaleAutoImports = false } = {},
): string | null {
  const namespace = callee.type === "MemberExpression";
  const reference = namespace ? unwrapExpression(callee.object, TYPE_AND_PARENS) : callee;
  if (reference.type !== "Identifier") return null;
  if (!resolvesToModuleBinding(reference, reference.name)) return null;
  let root: Node = reference;
  for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
  const program = isNodeOf(root, "Program") ? root : undefined;
  const nuxt = ctx.project.nuxt;
  const staleFallback = fallbackOnStaleAutoImports && !nuxt?.autoImportsAuthoritative;
  const registryName = (name: string) => {
    const entry = nuxt?.autoImports.get(name);
    if (entry && entry.from !== "#imports") {
      if (!fromSource(entry.from)) return null;
      if (!staleFallback) return entry.name;
      if (entry.name !== name) return null;
    }
    return nuxt?.autoImportsAuthoritative ? null : name;
  };
  const setup = blockRange(ctx, "scriptSetup");
  const script = moduleScriptRange(ctx);
  const setupDeclaration = program ? setupBinding(program, reference.name, setup) : null;
  const binding = ctx.file.relativePath.endsWith(".vue")
    ? ((inRange(reference, setup) || parentOf(setupDeclaration)?.type === "ImportDeclaration"
        ? setupDeclaration
        : null) ?? (script && program ? bindingInRange(program, reference.name, script) : null))
    : findStatementBinding(root, reference.name);
  if (binding) {
    const declaration = parentOf(binding);
    if (declaration?.type !== "ImportDeclaration" || declaration.importKind === "type") return null;
    let name: string | undefined;
    if (namespace) {
      if (binding.type !== "ImportNamespaceSpecifier") return null;
      name = staticMemberName(callee);
    } else {
      if (binding.type !== "ImportSpecifier" || binding.importKind === "type") return null;
      name =
        binding.imported.type === "Identifier" ? binding.imported.name : binding.imported.value;
    }
    if (!name) return null;
    const source = declaration.source.value;
    if (source !== "#imports") return fromSource(source) ? name : null;
    return registryName(name);
  }
  if (namespace || !nuxt || (!staleFallback && !nuxt.autoImportEnabled)) return null;
  return registryName(reference.name);
}
