import { parseSync } from "oxc-parser";
import { relative, resolve } from "pathe";
import type { RuleContext, SourceRange } from "../../../core/index.js";
import { fileScriptScope } from "../../../core/internal/script-scope.js";
import type { Directive, Statement, TSInterfaceDeclaration } from "oxc-parser";
import { envTypeProjects } from "./env-type-projects.js";
import {
  isNode,
  patternNames,
  staticString as coreStaticString,
  unwrapExpression,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
} from "../../../core/ast.js";

export function globalReferenceStarts(
  ctx: RuleContext,
  names: ReadonlySet<string>,
): Set<number> | null {
  const scope = fileScriptScope(ctx);
  // Parser disagreement leaves lexical resolution unknown, so callers remain conservative.
  if (!scope) return null;
  return new Set(
    scope.scopeManager.globalScope?.through
      .filter((reference) => names.has(reference.identifier.name))
      .map((reference) => reference.identifier.range[0]),
  );
}

const SECRET_NAME_RE = /(SECRET|TOKEN|PASSWORD|PRIVATE|ACCESS_?KEY)/i;
const API_KEY_NAME_RE = /API_?KEY/i;
const BROWSER_API_KEY_NAME_RE =
  /^(?:VITE_)?(?:FIREBASE|FIREBASE_WEB|ALGOLIA_SEARCH|RECAPTCHA_SITE|STRIPE_PUBLISHABLE|PUBLIC)_API_?KEY$/;

export function looksLikeSecretName(text: string): boolean {
  return (text.match(/[\w$]+/g) ?? []).some((name) => {
    if (SECRET_NAME_RE.test(name)) return true;
    if (!API_KEY_NAME_RE.test(name)) return false;
    const normalized = name
      .replace(/^_+|_+$/g, "")
      .replace(/([a-z\d])([A-Z])/g, "$1_$2")
      .toUpperCase();
    return !BROWSER_API_KEY_NAME_RE.test(normalized);
  });
}

const VITE_CONFIG_RE = /(?:^|\/)(?:vite|vitest)\.config\.[cm]?[jt]s$/;
const SOURCE_GLOB = "**/*.{vue,ts,tsx,js,jsx,mjs,cjs,mts,cts}";
const GENERATED_SOURCE_EXCLUDE = [
  "**/node_modules/**",
  "**/.nuxt/**",
  "**/.output/**",
  "**/dist/**",
  "**/coverage/**",
];
const DEFAULT_TYPE_DECLARATIONS = [
  "vite-env.d.ts",
  "env.d.ts",
  "src/vite-env.d.ts",
  "src/env.d.ts",
];

export interface ViteConfigFact {
  file: string;
  text: string;
  define: Array<{ key: string; range: SourceRange; rawValue: string }>;
  envPrefixes: Array<{ value: string; range: SourceRange }>;
}

export async function readViteConfigFacts(ctx: RuleContext): Promise<ViteConfigFact[]> {
  const files = new Set<string>();
  for (const pattern of [
    "vite.config.{ts,js,mjs,cjs,mts,cts}",
    "vitest.config.{ts,js,mjs,cjs,mts,cts}",
  ]) {
    for (const file of ctx.fs.glob(pattern)) files.add(file);
  }
  return [...files].sort().map((file) => {
    const text = ctx.fs.readText(file) ?? "";
    return {
      file,
      text,
      define: extractDefineEntries(ctx, file, text),
      envPrefixes: extractEnvPrefixes(ctx, file, text),
    };
  });
}

export async function readProjectSources(
  ctx: RuleContext,
): Promise<Array<{ file: string; text: string }>> {
  const files: Array<{ file: string; text: string }> = [];
  for (const file of ctx.fs.glob(SOURCE_GLOB, {
    exclude: [...GENERATED_SOURCE_EXCLUDE, "**/*.d.ts"],
  })) {
    if (!ctx.fs.stat(file)?.isFile()) continue;
    files.push({ file, text: ctx.fs.readText(file) ?? "" });
  }
  return files;
}

export function isViteConfigFile(path: string): boolean {
  return VITE_CONFIG_RE.test(path);
}

export function isLikelySsrFile(path: string): boolean {
  return /(?:^|\/)(entry-server|server|ssr|renderer)\.[cm]?[jt]sx?$/.test(path);
}

/** Core `staticString` through types and parentheses; the vite pack's callers test for `null`. */
export function staticString(node: Node | null | undefined): string | null {
  return coreStaticString(node, TYPE_AND_PARENS) ?? null;
}

/**
 * The name a property key spells. Kept local: unlike core `propertyKey` it takes the key alone and
 * also names private (`#a`) and numeric (`1`) keys.
 */
export function propertyName(node: Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier" || node.type === "PrivateIdentifier") return node.name;
  if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number"))
    return String(node.value);
  return null;
}

/**
 * The static property name of `a.b` or `a["b"]`. Kept local: unlike core `memberName` it names
 * `a.#b` and unwraps types and parentheses around a computed key.
 */
export function memberName(node: Node): string | null {
  if (node.type !== "MemberExpression") return null;
  return node.computed ? staticString(node.property) : propertyName(node.property);
}

export function memberPath(input: unknown): string | null {
  if (!isNode(input)) return null;
  const node = unwrapExpression(input, TYPE_AND_PARENS);
  if (node.type === "Identifier") return node.name;
  if (node.type === "MetaProperty") return `${node.meta.name}.${node.property.name}`;
  if (node.type !== "MemberExpression") return null;
  const object = memberPath(node.object);
  const key = unwrapExpression(node.property, TYPE_AND_PARENS);
  const property = node.computed && key.type !== "Literal" ? staticString(key) : propertyName(key);
  return object && property ? `${object}.${property}` : null;
}

/**
 * The name an identifier or string literal spells: `a` in `{ a }` and in `{ "a" as b }`, and the
 * key of `{ a: 1 }` or `{ "a": 1 }`.
 */
export function exportName(node: Node | null | undefined): string | null {
  if (node?.type === "Identifier") return node.name;
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : null;
}

export function isIdentifierNamed(node: Node, name: string): boolean {
  return node.type === "Identifier" && node.name === name;
}

export function isFunction(node: unknown): node is FunctionNode {
  return (
    isNode(node) &&
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression")
  );
}

/** Whether a binding pattern such as `{ a, b: [c] }` declares `name`. */
export function bindsName(pattern: Node | null | undefined, name: string): boolean {
  return patternNames(pattern).includes(name);
}

/** Formats a file path relative to the project root, as diagnostics print it. */
export function projectRelative(ctx: RuleContext): (file: string) => string {
  return (file) => relative(ctx.project.root, file);
}

export function isServerSidePath(path: string): boolean {
  return /(?:^|\/)(?:src\/node|server|node|packages\/vite\/src\/node)\//.test(path);
}

export function isFixturePath(path: string): boolean {
  return /(?:^|\/)(?:playground|fixtures?|test|tests|__tests__)\//.test(path);
}

export function hasTypeDeclaration(ctx: RuleContext, name: string, env = false): boolean {
  if (env) {
    const projects = envTypeProjects(ctx);
    if (projects.length)
      return projects.every(
        ({ config, declarations, incomplete }) =>
          incomplete || hasDeclaration(ctx, name, true, config, declarations),
      );
  }
  return hasDeclaration(ctx, name, env);
}

function hasDeclaration(
  ctx: RuleContext,
  name: string,
  env: boolean,
  config?: string,
  projectFiles?: string[],
): boolean {
  const cacheKey = `vite:global-type-declarations:${ctx.project.root}:${env}:${config ?? ""}`;
  let declarations = ctx.cache.get<{
    globals: Set<string>;
    env: Set<string>;
    incomplete: boolean;
  }>(cacheKey);
  if (declarations)
    return declarations.incomplete || (env ? declarations.env : declarations.globals).has(name);
  declarations = { globals: new Set(), env: new Set(), incomplete: false };
  const interfaces = new Map<string, TSInterfaceDeclaration[]>();
  const collect = (statements: Array<Directive | Statement>) => {
    for (const statement of statements) {
      const declaration =
        statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "VariableDeclaration") {
        for (const item of declaration.declarations) {
          if (item.id.type === "Identifier") declarations.globals.add(item.id.name);
        }
      }
      if (declaration?.type === "TSInterfaceDeclaration")
        interfaces.set(declaration.id.name, [
          ...(interfaces.get(declaration.id.name) ?? []),
          declaration,
        ]);
    }
  };
  const defaultFiles = new Set(
    DEFAULT_TYPE_DECLARATIONS.map((file) => resolve(ctx.project.root, file)),
  );
  const files =
    projectFiles ??
    (env
      ? new Set([
          ...defaultFiles,
          ...ctx.fs.glob("**/*.d.ts", { exclude: GENERATED_SOURCE_EXCLUDE }),
        ])
      : defaultFiles);
  for (const file of files) {
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const { program, errors } = parseSync(file, text, {
      lang: "dts",
      sourceType: "module",
      astType: "ts",
    });
    // Recover only the ambient-context diagnostic emitted for otherwise valid semicolons.
    const recoverableAmbientErrors =
      program.body.some((statement) => statement.type === "EmptyStatement") &&
      errors.every((error) => error.message === "Statements are not allowed in ambient contexts.");
    if (
      defaultFiles.has(file) &&
      errors.some((error) => error.severity === "Error") &&
      !recoverableAmbientErrors
    )
      declarations.incomplete = true;
    if (!isExternalModule(program.body)) collect(program.body);
    else {
      for (const statement of program.body) {
        if (statement.type === "TSModuleDeclaration" && statement.kind === "global")
          collect(statement.body.body);
      }
    }
  }
  const visitInterface = (name: string, seen = new Set<string>()) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const declaration of interfaces.get(name) ?? []) {
      for (const member of declaration.body.body) {
        if (member.type !== "TSPropertySignature" && member.type !== "TSMethodSignature") continue;
        const key = member.key;
        if (key.type === "Identifier" && !member.computed) declarations.env.add(key.name);
        if (key.type === "Literal" && typeof key.value === "string")
          declarations.env.add(key.value);
      }
      for (const heritage of declaration.extends) {
        if (heritage.expression.type === "Identifier")
          visitInterface(heritage.expression.name, seen);
      }
    }
  };
  visitInterface("ImportMetaEnv");
  ctx.cache.set(cacheKey, declarations);
  return declarations.incomplete || (env ? declarations.env : declarations.globals).has(name);
}

export function isLiteralPrimitive(rawValue: string): boolean {
  return /^(?:["'`][\s\S]*["'`]|true|false|null|undefined|-?\d+(?:\.\d+)?)$/.test(rawValue.trim());
}

function extractDefineEntries(ctx: RuleContext, file: string, text: string) {
  const defineBody = objectBodyAfterKey(text, "define");
  if (!defineBody) return [];
  const entries: Array<{ key: string; range: SourceRange; rawValue: string }> = [];
  const re = /(["']?)([A-Z_$][\w$]*(?:\.[A-Z_$][\w$]*)?)\1\s*:\s*([^,\n}]+)/g;
  for (const match of defineBody.body.matchAll(re)) {
    const key = match[2];
    const rawValue = match[3].trim();
    const start = defineBody.start + match.index + match[0].indexOf(key);
    entries.push({
      key,
      rawValue,
      range: ctx.helpers.rangeFromOffsets(file, text, start, start + key.length),
    });
  }
  return entries;
}

function extractEnvPrefixes(ctx: RuleContext, file: string, text: string) {
  const entries: Array<{ value: string; range: SourceRange }> = [];
  const direct = /\benvPrefix\s*:\s*["'`]([^"'`]*)["'`]/g;
  for (const match of text.matchAll(direct)) {
    const value = match[1];
    const start = match.index + match[0].indexOf(value);
    entries.push({
      value,
      range: ctx.helpers.rangeFromOffsets(file, text, start, start + value.length),
    });
  }
  const array = /\benvPrefix\s*:\s*\[([^\]]*)\]/g;
  for (const match of text.matchAll(array)) {
    const base = match.index + match[0].indexOf(match[1]);
    for (const item of match[1].matchAll(/["'`]([^"'`]*)["'`]/g)) {
      const value = item[1];
      const start = base + item.index + item[0].indexOf(value);
      entries.push({
        value,
        range: ctx.helpers.rangeFromOffsets(file, text, start, start + value.length),
      });
    }
  }
  return entries;
}

function objectBodyAfterKey(text: string, key: string): { start: number; body: string } | null {
  const keyMatch = new RegExp(`\\b${key}\\s*:\\s*\\{`).exec(text);
  if (!keyMatch) return null;
  const open = keyMatch.index + keyMatch[0].lastIndexOf("{");
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return { start: open + 1, body: text.slice(open + 1, index) };
    }
  }
  return null;
}

// Matches TypeScript's external module detection: top-level import or export syntax only.
function isExternalModule(statements: Array<Directive | Statement>): boolean {
  return statements.some(
    (statement) =>
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration" ||
      statement.type === "TSExportAssignment" ||
      (statement.type === "TSImportEqualsDeclaration" &&
        statement.moduleReference.type === "TSExternalModuleReference"),
  );
}
