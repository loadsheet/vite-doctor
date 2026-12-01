import { dirname, join, relative, resolve } from "pathe";
import type {
  SourceRange,
  RuleContext,
  TemplateAstNode,
  TemplateRootNode,
} from "../../../../core/index.js";
// oxlint-disable-next-line no-restricted-imports -- callers must respect the authored source exclusions.
import { DEFAULT_EXCLUDE } from "../../../../core/internal/source-inventory.js";
import { createLocalEvidence } from "../../../typescript/rules/local-evidence.js";
import { loadVueCompilerSfc } from "../../../../core/internal/lazy-parsers.js";
import { parseVueScripts } from "../../../../core/internal/sfc.js";
import { isImmediateWatchCallback } from "../../../../core/internal/doctor-helpers.js";
import {
  parseTemplateExpression,
  SFC_TEMPLATE_PARSE_OPTIONS,
  templateAstFromDescriptor,
} from "../../../../core/internal/template.js";
import { parseScript } from "../../../../core/internal/script.js";
import { getNodeVisitorKeys } from "../../../../core/internal/visitor-keys.js";
import {
  nearestFunctionOrProgram,
  TemplateNodeType,
  templateExpressionReferences,
  type AnyNode,
} from "../../../../core/rule-authoring.js";
import { isClientOnlyPath } from "./execution-evidence.js";

const SOURCE_GLOB = "**/*.{vue,ts,tsx,mts,js,jsx,mjs}";
const SOURCE_EXCLUDE = [...DEFAULT_EXCLUDE, "**/*.config.*", "**/{scripts,build}/**"];
const NUXT_CONFIGS = ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs", "nuxt.config.mts"];
// Nuxt runs these callbacks while it renders a request on the server.
const SSR_CALLBACK_CALLEES = new Set(["defineNuxtPlugin", "defineNuxtRouteMiddleware"]);
const AUTO_IMPORTED_PATH = /(?:^|\/)(?:utils|composables)\/(?:[^/]+|[^/]+\/index)\.[cm]?[jt]sx?$/;
const MAX_DEPTH = 4;

interface Source {
  file: string;
  text: string;
  program: AnyNode;
  template: TemplateRootNode | null;
  isModule: boolean;
}

/** Where a function is used: a call, a reference passed to a call, or a template render call. */
interface Use {
  node: AnyNode;
  callee: string;
  rendered?: boolean;
}

interface Owner {
  name: string;
  exported: boolean;
}

/** A call that runs the function holding a browser global while Nuxt renders on the server. */
export interface SsrCaller {
  file: string;
  line: number;
  callee: string;
  range: SourceRange;
  via?: SsrCaller[];
}

/**
 * The call that runs the plain function holding this browser global during SSR, `null` when no
 * call does, or `undefined` when the global is not inside such a function. A function passed as an
 * argument or bound to a component prop counts as used there; one stored in an object, exposed, or
 * provided is not SSR evidence, because Doctor cannot resolve who calls it.
 */
export function browserGlobalSsrCaller(
  ctx: RuleContext,
  node: AnyNode,
): SsrCaller | null | undefined {
  if (!ctx.file.scriptAst) return undefined;
  const fn = outermostFunction(node);
  if (!fn) return undefined;
  const owner = topLevelFunction(fn);
  if (!owner || isComposableName(owner.name) || (ctx.file.isVueSfc && owner.exported))
    return undefined;
  const source: Source = {
    file: ctx.file.path,
    text: ctx.file.text,
    program: ctx.file.scriptAst,
    template: ctx.file.templateAst ?? null,
    isModule: !ctx.file.isVueSfc,
  };
  return findSsrCaller(ctx, source, owner, new Set(), 0);
}

function outermostFunction(node: AnyNode): AnyNode {
  let fn = nearestFunctionOrProgram(node);
  if (!fn || fn.type === "Program") return null;
  for (
    let outer = nearestFunctionOrProgram(fn.__doctorParent);
    outer && outer.type !== "Program";
    outer = nearestFunctionOrProgram(outer.__doctorParent)
  )
    fn = outer;
  return fn;
}

function findSsrCaller(
  ctx: RuleContext,
  source: Source,
  owner: Owner,
  visited: Set<string>,
  depth: number,
): SsrCaller | null {
  const key = `${source.file}#${owner.name}`;
  if (visited.has(key) || depth > MAX_DEPTH) return null;
  visited.add(key);
  for (const use of usesOf(source, owner.name)) {
    const found = ssrCallSite(ctx, source, use, visited, depth);
    if (found) return found;
  }
  if (!owner.exported || !source.isModule) return null;
  const root = sourceRoot(ctx, source.file);
  const autoImported = AUTO_IMPORTED_PATH.test(relative(root, source.file));
  const mentions = new RegExp(`(?<![\\w$])${owner.name.replace(/\$/g, "\\$")}(?![\\w$])`);
  for (const file of sourceFiles(ctx, root)) {
    if (file === source.file) continue;
    const text = ctx.fs.readText(file);
    if (!text || !mentions.test(text)) continue;
    const caller = parsedSource(ctx, file, text);
    if (!caller) continue;
    const local = importedName(caller.program, owner.name, file, source.file);
    const name =
      local ?? (autoImported && !declares(caller.program, owner.name) ? owner.name : null);
    if (!name) continue;
    for (const use of usesOf(caller, name)) {
      const found = ssrCallSite(ctx, caller, use, visited, depth);
      if (found) return found;
    }
  }
  return null;
}

function ssrCallSite(
  ctx: RuleContext,
  source: Source,
  use: Use,
  visited: Set<string>,
  depth: number,
): SsrCaller | null {
  if (
    isClientOnlyPath(source.file) ||
    ctx.helpers.isNuxtServerFile(relative(ctx.project.root, source.file))
  )
    return null;
  const { node } = use;
  const site = () => ({
    file: source.file,
    line: source.text.slice(0, node.start).split("\n").length,
    callee: use.callee,
    range: {
      start: node.start,
      end: node.end,
      line: source.text.slice(0, node.start).split("\n").length,
      column: node.start - source.text.lastIndexOf("\n", node.start - 1),
    },
  });
  if (use.rendered) return site();
  if (ctx.helpers.isClientOnlyExecutionContext(node, source.text, isImmediateWatchCallback))
    return null;
  let fn = nearestFunctionOrProgram(node.__doctorParent);
  while (fn && fn.type !== "Program") {
    const parent = fn.__doctorParent;
    if (
      (parent?.type !== "CallExpression" && parent?.type !== "NewExpression") ||
      !parent.arguments?.includes(fn)
    )
      break;
    if (parent.callee?.type === "Identifier" && SSR_CALLBACK_CALLEES.has(parent.callee.name))
      return site();
    fn = nearestFunctionOrProgram(parent);
  }
  if (!fn) return null;
  if (fn.type === "Program") return site();
  const owner = topLevelFunction(fn);
  if (!owner) return null;
  if (isComposableName(owner.name)) return site();
  const caller = findSsrCaller(ctx, source, owner, visited, depth + 1);
  return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : null;
}

function topLevelFunction(fn: AnyNode): Owner | null {
  let declaration = fn;
  let name: string | undefined;
  if (fn.type === "FunctionDeclaration") name = fn.id?.name;
  else if (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression") {
    const declarator = fn.__doctorParent;
    if (declarator?.type !== "VariableDeclarator" || declarator.id?.type !== "Identifier")
      return null;
    declaration = declarator.__doctorParent;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return null;
    name = declarator.id.name;
  }
  if (!name) return null;
  const parent = declaration.__doctorParent;
  if (parent?.type === "Program")
    return {
      name,
      exported: parent.body.some(
        (statement: AnyNode) =>
          statement.type === "ExportNamedDeclaration" &&
          !statement.source &&
          statement.specifiers?.some((specifier: AnyNode) => specifier.local?.name === name),
      ),
    };
  if (parent?.type === "ExportNamedDeclaration" && parent.__doctorParent?.type === "Program")
    return { name, exported: true };
  return null;
}

function isComposableName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

function usesOf(source: Source, name: string): Use[] {
  const uses: Use[] = [];
  const { program } = source;
  const evidence = createLocalEvidence(program);
  const declarations = (program.body ?? []).flatMap((statement: AnyNode) => {
    const declaration = statement.declaration ?? statement;
    if (declaration.type === "ImportDeclaration")
      return declaration.specifiers.map((item: AnyNode) => item.local);
    if (declaration.type === "VariableDeclaration")
      return declaration.declarations.map((item: AnyNode) => item.id);
    return [declaration.id];
  });
  const target = declarations.find((declaration: AnyNode) => declaration?.name === name);
  const resolves = (identifier: AnyNode) => {
    const binding = evidence.binding(identifier);
    return target ? binding && binding.node === target && !binding.written : !binding;
  };
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === name
    ) {
      if (resolves(node.callee)) uses.push({ node, callee: name });
      return;
    }
    const call = node.__doctorParent;
    if (
      node.type === "Identifier" &&
      node.name === name &&
      (call?.type === "CallExpression" || call?.type === "NewExpression") &&
      call.arguments?.includes(node) &&
      resolves(node)
    )
      uses.push({ node, callee: calleeName(call) ?? name });
  });
  if (source.template) uses.push(...templateCalls(source.template, name));
  return uses;
}

function calleeName(call: AnyNode): string | null {
  const callee = call.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name ?? null;
  return null;
}

const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);

/** Calls the template makes while it renders, which SSR does outside `<ClientOnly>`. */
function templateCalls(template: TemplateRootNode, name: string): Use[] {
  const uses: Use[] = [];
  const visit = (node: TemplateAstNode, clientOnly: boolean) => {
    if (node.type === TemplateNodeType.INTERPOLATION) {
      if (!clientOnly) uses.push(...expressionCalls(node.content, name));
      return;
    }
    if (node.type !== TemplateNodeType.ELEMENT && node.type !== TemplateNodeType.ROOT) return;
    if (node.type === TemplateNodeType.ELEMENT) {
      if (CLIENT_ONLY_TAGS.has(node.tag)) clientOnly = !isServerFallbackSlot(node);
      else if (clientOnly && isServerFallbackSlot(node)) clientOnly = false;
      for (const prop of node.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name === "on" || clientOnly) continue;
        if (prop.exp)
          uses.push(
            ...expressionCalls(prop.exp, name, prop.name === "bind" && node.tagType === COMPONENT),
          );
      }
    }
    for (const child of node.children) visit(child, clientOnly);
  };
  visit(template, false);
  return uses;
}

const COMPONENT = 1;

function isServerFallbackSlot(element: AnyNode): boolean {
  return element.props.some(
    (prop: AnyNode) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "slot" &&
      prop.arg?.isStatic &&
      ["fallback", "placeholder"].includes(prop.arg.content),
  );
}

// A function bound to a component prop can be called by that component while it renders.
function expressionCalls(expression: AnyNode, name: string, passedToComponent = false): Use[] {
  const parsed = parseTemplateExpression(expression);
  if (!parsed) return [];
  const references = new Set(
    templateExpressionReferences(parsed)
      .map((reference) => reference.id)
      .filter((id) => id.name === name),
  );
  if (!references.size) return [];
  if (passedToComponent)
    return [...references].map((node) => ({ node, callee: name, rendered: true }));
  const uses: Use[] = [];
  walk(parsed, (node) => {
    if (node.type === "CallExpression" && references.has(node.callee))
      uses.push({ node, callee: name, rendered: true });
  });
  return uses;
}

function importedName(program: AnyNode, name: string, from: string, target: string): string | null {
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    if (!resolvesTo(String(statement.source?.value ?? ""), from, target)) continue;
    for (const specifier of statement.specifiers ?? []) {
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        (specifier.imported?.name ?? specifier.imported?.value) === name
      )
        return specifier.local.name;
    }
  }
  return null;
}

function declares(program: AnyNode, name: string): boolean {
  let found = false;
  walk(program, (node) => {
    if (found) return;
    if (
      (node.type === "VariableDeclarator" ||
        node.type === "FunctionDeclaration" ||
        node.type === "ImportSpecifier" ||
        node.type === "ImportDefaultSpecifier" ||
        node.type === "ImportNamespaceSpecifier") &&
      (node.id ?? node.local)?.name === name
    )
      found = true;
  });
  return found;
}

function resolvesTo(specifier: string, from: string, target: string): boolean {
  const targetPath = withoutExtension(target);
  const candidates = [targetPath, targetPath.replace(/\/index$/, "")];
  if (specifier.startsWith(".")) {
    const resolved = withoutExtension(resolve(dirname(from), specifier));
    return candidates.includes(resolved);
  }
  const alias = /^(?:~~|@@|~|@)\/(.+)$/.exec(specifier);
  if (!alias) return false;
  const rest = withoutExtension(alias[1]!);
  return candidates.some((candidate) => candidate.endsWith(`/${rest}`));
}

function withoutExtension(path: string) {
  return path.replace(/\.[cm]?[jt]sx?$/, "");
}

/**
 * Where callers of `file` live: the nearest Nuxt app or package around it. Doctor resolves relative
 * imports, Nuxt aliases, and auto-imports, which all stay inside one app or package.
 */
function sourceRoot(ctx: RuleContext, file: string): string {
  const projectRoot = resolve(ctx.project.root);
  let dir = dirname(resolve(projectRoot, file));
  while (dir.startsWith(projectRoot) && dir !== projectRoot) {
    if ([...NUXT_CONFIGS, "package.json"].some((name) => ctx.fs.exists(join(dir, name))))
      return dir;
    dir = dirname(dir);
  }
  return projectRoot;
}

function sourceFiles(ctx: RuleContext, root: string): string[] {
  const key = `nuxt:browser-global-callers:files:${root}`;
  let files = ctx.cache.get<string[]>(key);
  if (!files) {
    files = ctx.fs.glob(SOURCE_GLOB, { cwd: root, exclude: SOURCE_EXCLUDE }).sort();
    ctx.cache.set(key, files);
  }
  return files;
}

function parsedSource(ctx: RuleContext, file: string, text: string): Source | null {
  const key = `nuxt:browser-global-callers:source:${file}`;
  const cached = ctx.cache.get<Source | null>(key);
  if (cached !== undefined) return cached;
  const source = file.endsWith(".vue") ? parsedSfc(file, text) : parsedModule(file, text);
  ctx.cache.set(key, source);
  return source;
}

function parsedModule(file: string, text: string): Source | null {
  const program = parseScript(file, text);
  return program
    ? { file, text, program: withParents(program), template: null, isModule: true }
    : null;
}

function parsedSfc(file: string, text: string): Source | null {
  const { descriptor, errors } = loadVueCompilerSfc().parse(text, {
    filename: file,
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  if (errors.length) return null;
  const program = parseVueScripts(file, descriptor, text);
  const template = templateAstFromDescriptor(descriptor);
  if (!program && !template) return null;
  return {
    file,
    text,
    program: withParents(program ?? { type: "Program", body: [], start: 0, end: 0 }),
    template,
    isModule: false,
  };
}

function withParents(program: AnyNode): AnyNode {
  const visit = (node: AnyNode) => {
    for (const key of getNodeVisitorKeys(node)) {
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (!child || typeof child.type !== "string") continue;
        Object.defineProperty(child, "__doctorParent", {
          value: node,
          configurable: true,
          enumerable: false,
        });
        visit(child);
      }
    }
  };
  visit(program);
  return program;
}

function walk(node: AnyNode, visit: (node: AnyNode) => void) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walk(child, visit);
  }
}
