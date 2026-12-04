import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";
import type { RuleContext } from "../../../../../core/index.js";
import {
  analyzeScriptProgram,
  fileScriptScope,
  perFile,
  type ScopeReference,
} from "../../../../../core/internal/script-scope.js";
import { isNodeOf, type Node } from "../../../../../core/ast.js";
import type { CallNode } from "./syntax.js";

export function importReferences(ctx: RuleContext): Map<number, ScopeReference> {
  return perFile(ctx, "nuxt:async-data-import-references", () => {
    // Boundary: SfcHandle types its descriptor as unknown; @vue/compiler-sfc parsed it.
    const descriptor = ctx.file.sfc?.descriptor as SFCDescriptor | undefined;
    const program = ctx.file.scriptAst;
    if (!descriptor?.script || !descriptor.scriptSetup || !isNodeOf(program, "Program")) {
      const references = fileScriptScope(ctx)?.references.values() ?? [];
      return new Map(Array.from(references, (ref) => [ref.identifier.range[0], ref]));
    }

    const { start, end } = descriptor.scriptSetup.loc;
    const moduleBody: unknown[] = [];
    const setupBody: unknown[] = [];
    for (const statement of program.body) {
      if (
        statement.start >= start.offset &&
        statement.start < end.offset &&
        statement.type !== "ImportDeclaration"
      ) {
        setupBody.push(statement);
      } else {
        moduleBody.push(statement);
      }
    }
    const range = [start.offset, end.offset];
    const setup = {
      type: "FunctionDeclaration",
      id: null,
      params: [],
      range,
      body: { type: "BlockStatement", body: setupBody, range },
    };
    // Boundary: scope analysis reads only the fields this synthetic setup function sets.
    const scoped = { ...program, body: [...moduleBody, setup] } as Program;
    const manager = analyzeScriptProgram(scoped, "module");
    return new Map(
      manager.scopes.flatMap((scope) =>
        scope.references.map((ref) => [ref.identifier.range[0], ref] as const),
      ),
    );
  });
}

export function isOtherPackageCall(ctx: RuleContext, call: CallNode): boolean {
  if (call.callee.type !== "Identifier" || !hasOtherPackageImports(ctx)) return false;

  const references = importReferences(ctx);
  const seen = new Set<unknown>();
  let identifier: unknown = call.callee;
  while (isNodeOf(identifier, "Identifier") && !seen.has(identifier)) {
    seen.add(identifier);
    const definition = references.get(identifier.start)?.resolved?.defs.at(0);
    if (definition?.type === "ImportBinding") {
      const { node, parent } = definition;
      return (
        parent.type === "ImportDeclaration" &&
        parent.importKind !== "type" &&
        !(node.type === "ImportSpecifier" && node.importKind === "type") &&
        isOtherPackageSource(parent.source.value)
      );
    }
    if (definition?.type !== "Variable" || definition.node.id.type !== "Identifier") break;
    identifier = definition.node.init;
  }
  return false;
}

function hasOtherPackageImports(ctx: RuleContext): boolean {
  const key = `nuxt:other-package-imports:${ctx.file.hash}`;
  const cached = ctx.cache.get<boolean>(key);
  if (cached !== undefined) return cached;
  const program = ctx.file.scriptAst;
  const hasImports =
    isNodeOf(program, "Program") &&
    program.body.some(
      (statement) =>
        statement.type === "ImportDeclaration" &&
        statement.importKind !== "type" &&
        isOtherPackageSource(statement.source.value) &&
        statement.specifiers.some(
          (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
        ),
    );
  ctx.cache.set(key, hasImports);
  return hasImports;
}

// `vue`, `@vueuse/core`, `ofetch/node`; not `./x`, `/x`, `~/x`, `@/x`, `#x` or `node:x`.
const PACKAGE_SPECIFIER = /^(?:@[\w.-]+\/)?[\w][\w.-]*(?:\/.*)?$/;
const NUXT_PACKAGE = /^nuxt(?:\/|$)/;

function isOtherPackageSource(source: string): boolean {
  return PACKAGE_SPECIFIER.test(source) && !NUXT_PACKAGE.test(source);
}

export function isNuxtRequestBinding(ctx: RuleContext, callee: Node, name: string): boolean {
  if (callee.type !== "Identifier") return false;
  const reference = importReferences(ctx).get(callee.start);
  if (!reference) return false;
  let exposed = callee.name;
  if (reference.resolved) {
    const definition = reference.resolved.defs.at(0);
    if (reference.resolved.defs.length !== 1 || definition?.type !== "ImportBinding") return false;
    const { node: specifier, parent } = definition;
    if (specifier.type !== "ImportSpecifier" || parent.type !== "ImportDeclaration") return false;
    exposed =
      specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
    const source = parent.source.value;
    if (source !== "#imports")
      return name === "useRequestURL" && exposed === name && /^(?:#app|nuxt\/app)$/.test(source);
  }
  if (exposed !== name) return false;
  const nuxt = ctx.project.nuxt;
  if (nuxt?.runtimeAutoImportHasResolver) return false;
  const entries = nuxt?.runtimeAutoImportEntries?.filter(
    (entry) => !entry.type && (entry.as ?? entry.name) === name,
  );
  if (entries?.length) {
    const [entry] = entries;
    // split() returns at least one part.
    const from = entry.from.split("/node_modules/").at(-1)!;
    return (
      name === "useRequestURL" &&
      entries.length === 1 &&
      entry.name === name &&
      /^(?:#app(?:\/composables\/url)?|nuxt\/(?:app|dist\/app\/composables\/url(?:\.js)?))$/.test(
        from,
      )
    );
  }
  if (name === "useRequestURL" && nuxt?.autoImportEnabled === false) return false;
  return !reference.resolved;
}
