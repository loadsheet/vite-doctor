import { createHash } from "node:crypto";
import type { SFCDescriptor, SFCScriptBlock } from "@vue/compiler-sfc";
import { markJoinedScripts } from "../ast.js";
import type { RuleFileSystem, SfcBlockHashes, SfcHandle, SourceRange } from "../primitives.js";
import { loadTypeScript, loadVueCompilerSfc } from "./lazy-parsers.js";
import { lineColumnAt } from "./line-index.js";
import { parseScriptResult, type ParsedScriptAst, type ScriptParseLang } from "./script.js";
import { SFC_TEMPLATE_PARSE_OPTIONS, templateAstFromDescriptor } from "./template.js";

// Boundary: a dynamic `import()` of a computed specifier is typed `any`; callers name the module type.
export const optionalImport = <T>(specifier: string) =>
  import(/* @vite-ignore */ specifier) as Promise<T>;

export const NUXT_CLIENT_ONLY_TAG = /^(?:Lazy|lazy-)?(?:ClientOnly|client-only)$/;
const NUXT_CLIENT_ONLY_SSR_NAME = /^_component_(?:Lazy|lazy_)?(?:ClientOnly|client_only)$/;

function compileBindings(descriptor: SFCDescriptor, file: string, fs: RuleFileSystem) {
  const { compileScript, registerTS, invalidateTypeCache } = loadVueCompilerSfc();
  registerTS(loadTypeScript);
  const typeFiles = new Set([file]);
  try {
    const compiled = compileScript(descriptor, {
      id: file,
      isProd: true,
      fs: {
        fileExists: (path) => fs.stat(path)?.isFile() ?? false,
        readFile: (path) => {
          typeFiles.add(path);
          return fs.readText(path);
        },
        realpath: (path) => fs.realpath(path) ?? path,
      },
    });
    for (const path of compiled.deps ?? []) typeFiles.add(path);
    return compiled.bindings;
  } finally {
    for (const path of typeFiles) invalidateTypeCache(path);
  }
}

export function sfcSetupBindings(file: string, source: string, fs: RuleFileSystem) {
  try {
    const { descriptor, errors } = loadVueCompilerSfc().parse(source, { filename: file });
    if (!errors.length && descriptor.scriptSetup) return compileBindings(descriptor, file, fs);
  } catch {
    // Vue cannot parse or compile this file, so it has no bindings to report.
    return undefined;
  }
}

/** Use Vue's import retention check without compiling the author's script or resolving its types. */
export function templateUsedImports(sfc: SfcHandle | undefined, names: readonly string[]) {
  const used = new Set<string>();
  if (!sfc || !names.length) return used;
  // Boundary: `SfcHandle.descriptor` is `unknown`; `parseSfcFile` builds it with compiler-sfc.
  const descriptor = sfc.descriptor as SFCDescriptor;
  const template = descriptor.template;
  if (!descriptor.scriptSetup || !template || template.src || template.lang) return used;
  const imports = names.map((name) => `binding as ${name}`).join(", ");
  const { parse, compileScript } = loadVueCompilerSfc();
  try {
    const probe = parse(
      `<script setup lang="ts">import { ${imports} } from '#imports'</script>\n<template>${template.content}</template>`,
      { sourceMap: false },
    );
    if (probe.errors.length) return used;
    const { imports: bindings } = compileScript(probe.descriptor, { id: sfc.file });
    for (const name of names) if (bindings?.[name]?.isUsedInTemplate) used.add(name);
  } catch {
    // Vue cannot compile the probe, so no import counts as used in the template.
    return used;
  }
  return used;
}

/** Classify emitted slot paths; missing offsets are unknown, not evidence that a slot survives. */
export function nuxtDefaultSlotSsr(
  file: string,
  source: string,
  fs: RuleFileSystem,
): Map<number, "pruned" | "retained"> {
  const slotsByOffset = new Map<number, "pruned" | "retained">();
  try {
    const { parse, compileTemplate } = loadVueCompilerSfc();
    const { descriptor, errors: parseErrors } = parse(source, { filename: file, sourceMap: false });
    const template = descriptor.template;
    if (
      parseErrors.length ||
      !template ||
      template.src ||
      (template.lang && template.lang !== "html")
    )
      return slotsByOffset;
    const bindings =
      descriptor.script || descriptor.scriptSetup
        ? compileBindings(descriptor, file, fs)
        : undefined;
    const { ast, errors } = compileTemplate({
      filename: file,
      source: template.content,
      id: file,
      ssr: true,
      isProd: true,
      ssrCssVars: descriptor.cssVars,
      compilerOptions: { bindingMetadata: bindings },
    });
    if (!ast?.codegenNode || errors.length) return slotsByOffset;
    const emitted = new Set<object>();
    const vnodeOffsets = new Set<number>();
    collectCodegen(ast.codegenNode);
    const templateOffset = template.loc.start.offset;
    visit(ast.children);

    function collectCodegen(value: unknown) {
      if (!value || typeof value !== "object" || emitted.has(value)) return;
      emitted.add(value);
      if (isLocatedVNode(value)) vnodeOffsets.add(value.loc.start.offset);
      for (const [key, child] of Object.entries(value)) if (key !== "loc") collectCodegen(child);
    }

    function visit(nodes: NonNullable<typeof ast>["children"]) {
      for (const node of nodes) {
        if (node.type === 9) {
          for (const branch of node.branches) visit(branch.children);
        } else if (node.type === 11) {
          visit(node.children);
        } else if (node.type === 1) {
          if (node.tagType === 1) {
            const offset = templateOffset + node.loc.start.offset;
            const call = node.ssrCodegenNode;
            if (vnodeOffsets.has(node.loc.start.offset)) {
              slotsByOffset.set(offset, "retained");
            } else if (call?.type === 14 && emitted.has(call) && typeof call.callee === "symbol") {
              const [component, , slots] = call.arguments;
              if (call.callee.description === "ssrRenderVNode") {
                slotsByOffset.set(offset, "retained");
              } else if (
                call.callee.description === "ssrRenderComponent" &&
                typeof component === "string"
              ) {
                const pruned =
                  NUXT_CLIENT_ONLY_SSR_NAME.test(component) &&
                  typeof slots === "object" &&
                  !Array.isArray(slots) &&
                  slots.type === 15 &&
                  slots.properties.some(
                    (prop) =>
                      prop.key.type === 4 && prop.key.isStatic && prop.key.content === "default",
                  );
                slotsByOffset.set(offset, pruned ? "pruned" : "retained");
              }
            }
          }
          visit(node.children);
        }
      }
    }
  } catch {
    // Vue cannot compile this file for SSR, so no slot offset is known.
    return new Map();
  }
  return slotsByOffset;
}

function isLocatedVNode(value: object): value is { loc: { start: { offset: number } } } {
  // Boundary: `collectCodegen` walks arbitrary compiler-core objects; the fields are checked below.
  const node = value as { type?: number; loc?: { source?: string; start?: { offset?: number } } };
  return node.type === 13 && !!node.loc?.source && typeof node.loc.start?.offset === "number";
}

export async function parseSfcFile(
  file: string,
  source: string,
  hash = sha256(source),
): Promise<SfcHandle & { descriptor: SFCDescriptor; errors: string[] }> {
  const { parse } = await optionalImport<typeof import("@vue/compiler-sfc")>("@vue/compiler-sfc");
  const { descriptor, errors } = parse(source, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  const blockHashes: SfcBlockHashes = {
    template: descriptor.template ? sha256(descriptor.template.content) : undefined,
    script: descriptor.script ? sha256(descriptor.script.content) : undefined,
    scriptSetup: descriptor.scriptSetup ? sha256(descriptor.scriptSetup.content) : undefined,
    styles: descriptor.styles.map((style) => sha256(style.content)),
    custom: descriptor.customBlocks.map((block) => sha256(block.content)),
  };
  return {
    file,
    source,
    hash,
    descriptor,
    errors: errors.map((error) => (typeof error === "string" ? error : error.message)),
    blockHashes,
    getTemplateAst() {
      return templateAstFromDescriptor(descriptor);
    },
    getScriptAst() {
      return parseVueScripts(file, descriptor, source);
    },
    offsetToPosition(offset) {
      return rangeFromOffset(source, offset);
    },
    blockOffsetToFileOffset(block, offset) {
      const target =
        block === "template"
          ? descriptor.template
          : block === "script"
            ? descriptor.script
            : descriptor.scriptSetup;
      return (target?.loc.start.offset ?? 0) + offset;
    },
  };
}

/** The script blocks of an SFC descriptor, or of a `{ script }` stand-in for one block. */
type ScriptBlocks = Partial<Pick<SFCDescriptor, "script" | "scriptSetup">>;

/** The script blocks of `descriptor`, which callers hold as `SfcHandle.descriptor` (`unknown`). */
function declaredScriptBlocks(descriptor: unknown): ScriptBlocks {
  // Callers pass a compiler-sfc descriptor, a `{ script }` stand-in, or nothing; `{}` has no blocks.
  return descriptor ?? {};
}

/** The `<script>` and `<script setup>` blocks, in source order. */
function scriptBlocksOf(declared: ScriptBlocks): SFCScriptBlock[] {
  return [declared.script, declared.scriptSetup]
    .filter((block) => block !== undefined && block !== null)
    .sort((left, right) => left.loc.start.offset - right.loc.start.offset);
}

export function createVueScriptForParsing(
  descriptor: unknown,
  source: string,
): { text: string; lang: ScriptParseLang } {
  const blocks = scriptBlocksOf(declaredScriptBlocks(descriptor));
  const text: string[] = source
    .split("")
    .map((char) => (char === "\n" || char === "\r" ? char : " "));
  for (const block of blocks) {
    if (!block.content) continue;
    const start = block.loc.start.offset;
    for (let index = 0; index < block.content.length; index++) {
      text[start + index] = block.content.charAt(index);
    }
  }
  return { text: text.join(""), lang: vueScriptLang(blocks) };
}

export function parseVueScripts(
  file: string,
  descriptor: unknown,
  source: string,
): ParsedScriptAst | null {
  return parseVueScriptsResult(file, descriptor, source).ast;
}

const vueModuleScopes = new WeakMap<object, { type: "Program"; body: unknown[] }>();

export function vueModuleScopeForStatement(statement: object) {
  return vueModuleScopes.get(statement);
}

export function parseVueScriptsResult(
  file: string,
  descriptor: unknown,
  source: string,
): { ast: ParsedScriptAst | null; errors: string[]; incomplete: boolean } {
  const declared = declaredScriptBlocks(descriptor);
  const blocks = scriptBlocksOf(declared);
  const lang = vueScriptLang(blocks);
  let program: ParsedScriptAst | null = null;
  let moduleStatements: ParsedScriptAst["body"] | undefined;
  let setupImports: ParsedScriptAst["body"] | undefined;
  const errors: string[] = [];
  let incomplete = false;
  for (const block of blocks) {
    const script = createVueScriptForParsing({ script: block }, source);
    if (!script.text.trim()) continue;
    const parsed = parseScriptResult(file, script.text.slice(0, block.loc.end.offset), lang, {
      astType: "ts",
      range: true,
    });
    errors.push(...parsed.errors);
    incomplete ||= parsed.incomplete;
    const ast = parsed.ast;
    if (!ast) continue;
    const body = ast.body;
    if (blocks.length === 2) {
      if (block === declared.script) moduleStatements = body.slice();
      else setupImports = body.filter((statement) => statement.type === "ImportDeclaration");
    }
    if (!program) program = ast;
    else {
      program.body.push(...body);
      program.comments.push(...ast.comments);
    }
  }
  if (moduleStatements && setupImports && program) {
    markJoinedScripts(program);
    const moduleScope = { type: "Program" as const, body: [...moduleStatements, ...setupImports] };
    for (const statement of moduleStatements) vueModuleScopes.set(statement, moduleScope);
  }
  if (program) program.end = source.length;
  return { ast: program, errors, incomplete };
}

function vueScriptLang(blocks: SFCScriptBlock[]): ScriptParseLang {
  const langs = blocks.map((block) => (block.lang ?? "js").toLowerCase());
  if (langs.includes("tsx")) return "tsx";
  if (langs.includes("jsx")) return "jsx";
  if (langs.includes("ts")) return "ts";
  return "js";
}

function rangeFromOffset(source: string, offset: number): SourceRange {
  return { start: offset, end: offset, ...lineColumnAt(source, offset) };
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
