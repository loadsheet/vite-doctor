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
import {
  parseTemplateExpression,
  parseTemplateParameter,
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

/** Where a function runs or escapes: a call, an argument, a template render call, or a binding. */
interface Use {
  source: Source;
  node: AnyNode;
  callee: string;
  rendered?: boolean;
}

/** A name in scope whose value holds the traced function at `path`: `[]` is the function itself. */
interface Root {
  name: string;
  path: string[];
}

/** Shared across one trace, so following consumers terminates. */
interface Trace {
  ctx: RuleContext;
  seen: Set<string>;
  hops: number;
}

interface Owner {
  name: string;
  /** Names other modules import it by, `default` included. */
  exports: string[];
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
  if (!owner || isComposableName(owner.name) || (ctx.file.isVueSfc && owner.exports.length))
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
  const trace: Trace = { ctx, seen: new Set(), hops: 0 };
  for (const use of usesOf(trace, source, owner.name)) {
    const found = ssrCallSite(ctx, use, visited, depth);
    if (found) return found;
  }
  if (!owner.exports.length || !source.isModule) return null;
  const root = sourceRoot(ctx, source.file);
  const autoImported = AUTO_IMPORTED_PATH.test(relative(root, source.file));
  const names = owner.exports.filter((name) => name !== "default");
  const mentions = new RegExp(
    `(?<![\\w$])(?:${[...names, moduleName(source.file)].map(escapeRegExp).join("|")})(?![\\w$])`,
  );
  for (const file of sourceFiles(ctx, root)) {
    if (file === source.file) continue;
    const text = ctx.fs.readText(file);
    if (!text || !mentions.test(text)) continue;
    const caller = parsedSource(ctx, file, text);
    if (!caller) continue;
    for (const name of owner.exports) {
      const reexported = reexportedName(caller.program, name, file, source.file);
      if (reexported && caller.isModule) {
        const found = findSsrCaller(
          ctx,
          caller,
          { name: `${reexported}#${name}`, exports: [reexported] },
          visited,
          depth + 1,
        );
        if (found) return found;
      }
      const local =
        importedName(caller.program, name, file, source.file) ??
        (autoImported && name === owner.name && !declares(caller.program, name) ? name : null);
      if (!local) continue;
      for (const use of usesOf(trace, caller, local)) {
        const found = ssrCallSite(ctx, use, visited, depth);
        if (found) return found;
      }
    }
  }
  return null;
}

function moduleName(file: string): string {
  const name = file.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  return name === "index" ? dirname(file).replace(/^.*\//, "") : name;
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ssrCallSite(
  ctx: RuleContext,
  use: Use,
  visited: Set<string>,
  depth: number,
): SsrCaller | null {
  const { source, node } = use;
  if (
    isClientOnlyPath(source.file) ||
    ctx.helpers.isNuxtServerFile(relative(ctx.project.root, source.file))
  )
    return null;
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
  if (ctx.helpers.isClientOnlyExecutionContext(node, source.text)) return null;
  let fn = nearestFunctionOrProgram(node.__doctorParent);
  while (fn && fn.type !== "Program") {
    const holder = objectHolding(fn);
    const parent = holder.__doctorParent;
    if (
      (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
      parent.arguments?.includes(holder)
    ) {
      if (parent.callee?.type === "Identifier" && SSR_CALLBACK_CALLEES.has(parent.callee.name))
        return site();
      fn = nearestFunctionOrProgram(parent);
      continue;
    }
    // An Options API component's `setup()` or `data()`.
    if (holder !== fn && parent?.type === "ExportDefaultDeclaration" && !source.isModule)
      return site();
    break;
  }
  if (!fn) return null;
  if (fn.type === "Program") return site();
  const owner = topLevelFunction(fn);
  if (!owner) return null;
  if (isComposableName(owner.name)) return site();
  const caller = findSsrCaller(ctx, source, owner, visited, depth + 1);
  return caller ? { ...caller, via: [site(), ...(caller.via ?? [])] } : null;
}

/** The outermost object literal a function sits in as a property value, or the function. */
function objectHolding(fn: AnyNode): AnyNode {
  let holder = fn;
  for (
    let property = holder.__doctorParent;
    property?.type === "Property" &&
    property.value === holder &&
    property.__doctorParent?.type === "ObjectExpression";
    property = holder.__doctorParent
  )
    holder = property.__doctorParent;
  return holder;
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
  if (parent?.type === "ExportNamedDeclaration" && parent.__doctorParent?.type === "Program")
    return { name, exports: [name, ...exportNames(parent.__doctorParent, name)] };
  if (parent?.type === "ExportDefaultDeclaration") return { name, exports: ["default"] };
  if (parent?.type === "Program") return { name, exports: exportNames(parent, name) };
  return null;
}

/** `export { name as alias }` and `export default name`. */
function exportNames(program: AnyNode, name: string): string[] {
  const names: string[] = [];
  for (const statement of program.body ?? []) {
    if (statement.type === "ExportNamedDeclaration" && !statement.source)
      for (const specifier of statement.specifiers ?? [])
        if (specifier.local?.name === name)
          names.push(specifier.exported?.name ?? specifier.exported?.value ?? name);
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration?.type === "Identifier" &&
      statement.declaration.name === name
    )
      names.push("default");
  }
  return names;
}

function isComposableName(name: string) {
  return /^use[A-Z0-9]/.test(name);
}

function usesOf(trace: Trace, source: Source, name: string): Use[] {
  const target = topLevelDeclarations(source.program).find(
    (declaration: AnyNode) => declaration?.name === name,
  );
  const uses: Use[] = [];
  bindingUses(trace, source, { name, path: [] }, target ?? null, uses);
  return uses;
}

function topLevelDeclarations(program: AnyNode): AnyNode[] {
  return (program.body ?? []).flatMap((statement: AnyNode) => {
    const declaration = statement.declaration ?? statement;
    if (declaration.type === "ImportDeclaration")
      return declaration.specifiers.map((item: AnyNode) => item.local);
    if (declaration.type === "VariableDeclaration")
      return declaration.declarations.map((item: AnyNode) => item.id);
    return [declaration.id];
  });
}

const evidenceByProgram = new WeakMap<AnyNode, ReturnType<typeof createLocalEvidence>>();

/**
 * Uses of a binding whose value holds the traced function at `root.path`. `target` is its
 * declaration, or `null` for a global such as a Nuxt auto-import.
 */
function bindingUses(trace: Trace, source: Source, root: Root, target: AnyNode, uses: Use[]) {
  const key = `${source.file}#${target?.start ?? "global"}:${root.name}.${root.path.join(".")}`;
  if (trace.seen.has(key)) return;
  trace.seen.add(key);
  const { program } = source;
  let evidence = evidenceByProgram.get(program);
  if (!evidence) evidenceByProgram.set(program, (evidence = createLocalEvidence(program)));
  walk(program, (node) => {
    if (node.type !== "Identifier" || node.name !== root.name || node === target) return;
    if (!isReference(node)) return;
    const binding = evidence.binding(node);
    if (target ? binding && binding.node === target && !binding.written : !binding)
      valueUses(trace, source, node, root, uses);
  });
  if (source.template && (!target || declaredAtTopLevel(target)))
    templateUses(trace, source, source.template.children, [root], false, uses);
}

function isReference(node: AnyNode): boolean {
  const parent = node.__doctorParent;
  switch (parent?.type) {
    case "MemberExpression":
      return parent.object === node || parent.computed;
    case "Property":
      return parent.value === node || (parent.computed && parent.key === node);
    case "VariableDeclarator":
      return parent.init === node;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      return parent.body === node;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "ExportSpecifier":
    case "MethodDefinition":
    case "PropertyDefinition":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
      return false;
    default:
      return !parent?.type?.startsWith("TS");
  }
}

/** Follow an expression whose value holds the traced function at `root.path`. */
function valueUses(trace: Trace, source: Source, expression: AnyNode, root: Root, uses: Use[]) {
  let value = expression;
  let path = root.path;
  for (;;) {
    const parent = value.__doctorParent;
    if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
      value = parent;
      continue;
    }
    if (parent?.type !== "MemberExpression" || parent.object !== value) break;
    if (!path.length || parent.computed || propertyName(parent.property) !== path[0]) return;
    value = parent;
    path = path.slice(1);
  }
  const parent = value.__doctorParent;
  if ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent) {
    if (parent.callee === value) {
      if (!path.length)
        uses.push({ source, node: parent, callee: [root.name, ...root.path].join(".") });
      return;
    }
    if (!parent.arguments?.includes(value)) return;
    const callee = calleeName(parent);
    if (callee === "defineExpose") return;
    if (callee === "provide" && parent.arguments[1] === value) {
      injectUses(trace, source, parent.arguments[0], path, uses);
      return;
    }
    // The wrapper only calls the function when its own result is called.
    if (callee && RATE_LIMITERS.has(callee) && !path.length) {
      valueUses(trace, source, parent, { name: root.name, path }, uses);
      return;
    }
    uses.push({ source, node: value, callee: callee ?? root.name });
    return;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === value) {
    const declaration = parent.__doctorParent;
    if (parent.id?.type === "Identifier") {
      if (declaration?.kind === "const")
        bindingUses(trace, source, { name: parent.id.name, path }, parent.id, uses);
      return;
    }
    const local = destructured(parent.id, path[0]);
    if (local) bindingUses(trace, source, { name: local.name, path: path.slice(1) }, local, uses);
    return;
  }
  if (
    parent?.type === "Property" &&
    parent.value === value &&
    !parent.computed &&
    parent.__doctorParent?.type === "ObjectExpression"
  ) {
    const key = propertyName(parent.key);
    if (key)
      valueUses(
        trace,
        source,
        parent.__doctorParent,
        { name: root.name, path: [key, ...path] },
        uses,
      );
  }
}

function propertyName(node: AnyNode): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

/** The local a `{ key }` or `{ key: local }` pattern binds, or `null`. */
function destructured(pattern: AnyNode, key: string | undefined): AnyNode {
  if (pattern?.type !== "ObjectPattern" || !key) return null;
  for (const property of pattern.properties ?? []) {
    if (property.type !== "Property" || property.computed || propertyName(property.key) !== key)
      continue;
    const value =
      property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
    return value?.type === "Identifier" ? value : null;
  }
  return null;
}

function calleeName(call: AnyNode): string | null {
  const callee = call.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name ?? null;
  return null;
}

/** `inject(key)` calls that receive what `provide(key, value)` provides. */
function injectUses(trace: Trace, source: Source, key: AnyNode, path: string[], uses: Use[]) {
  const wanted = injectionKey(key);
  if (!wanted || !consumerHop(trace)) return;
  for (const consumer of sourcesMentioning(trace.ctx, source.file, /\binject\s*[(<]/)) {
    walk(consumer.program, (node) => {
      if (
        node.type === "CallExpression" &&
        calleeName(node) === "inject" &&
        injectionKey(node.arguments?.[0]) === wanted
      )
        valueUses(trace, consumer, node, { name: path[0] ?? "inject", path }, uses);
    });
  }
  trace.hops--;
}

function injectionKey(node: AnyNode): string | null {
  if (node?.type === "Literal" && typeof node.value === "string") return `'${node.value}`;
  if (node?.type === "Identifier") return node.name;
  return null;
}

function consumerHop(trace: Trace): boolean {
  if (trace.hops >= MAX_DEPTH) return false;
  trace.hops++;
  return true;
}

const CLIENT_ONLY_TAGS = new Set(["ClientOnly", "client-only"]);
const RATE_LIMITERS = new Set(["debounce", "throttle", "useDebounceFn", "useThrottleFn"]);
const COMPONENT = 1;
const SLOT = 2;

/** Each element with whether SSR skips it: inside `<ClientOnly>` and outside its fallback. */
function walkTemplate(
  nodes: TemplateAstNode[],
  clientOnly: boolean,
  visit: (node: TemplateAstNode, clientOnly: boolean) => boolean | void,
) {
  for (const node of nodes) {
    if (visit(node, clientOnly) === false) continue;
    if (node.type !== TemplateNodeType.ELEMENT) continue;
    let inner = clientOnly;
    if (CLIENT_ONLY_TAGS.has(node.tag)) inner = !isServerFallbackSlot(node);
    else if (clientOnly && isServerFallbackSlot(node)) inner = false;
    walkTemplate(node.children, inner, visit);
  }
}

/** Template expressions that run the traced function during SSR or hand it on. */
function templateUses(
  trace: Trace,
  source: Source,
  nodes: TemplateAstNode[],
  roots: Root[],
  clientOnly: boolean,
  uses: Use[],
) {
  walkTemplate(nodes, clientOnly, (node, skipped) => {
    if (skipped) return;
    if (node.type === TemplateNodeType.INTERPOLATION)
      expressionUses(trace, source, node.content, roots, null, uses);
    if (node.type !== TemplateNodeType.ELEMENT) return;
    for (const prop of node.props) {
      if (prop.type !== TemplateNodeType.DIRECTIVE || prop.name === "on" || prop.name === "slot")
        continue;
      const expression = prop.name === "for" ? (prop as AnyNode).forParseResult?.source : prop.exp;
      if (expression)
        expressionUses(
          trace,
          source,
          expression,
          roots,
          prop.name === "bind" ? { node, prop } : null,
          uses,
        );
    }
  });
}

function expressionUses(
  trace: Trace,
  source: Source,
  expression: AnyNode,
  roots: Root[],
  binding: { node: AnyNode; prop: AnyNode } | null,
  uses: Use[],
) {
  const parsed = parseTemplateExpression(expression);
  if (!parsed) return;
  const parents = new Map<AnyNode, AnyNode>();
  walkWithParent(parsed, null, (node, parent) => parent && parents.set(node, parent));
  for (const { id } of templateExpressionReferences(parsed)) {
    const root = roots.find((item) => item.name === id.name);
    if (!root) continue;
    let value: AnyNode = id;
    let path = root.path;
    for (;;) {
      const parent = parents.get(value);
      if (parent?.type === "ChainExpression" || parent?.type === "TSNonNullExpression") {
        value = parent;
        continue;
      }
      if (parent?.type !== "MemberExpression" || parent.object !== value) break;
      if (!path.length || parent.computed || propertyName(parent.property) !== path[0]) {
        value = null;
        break;
      }
      value = parent;
      path = path.slice(1);
    }
    if (!value) continue;
    const parent = parents.get(value);
    const rendered = (node: AnyNode) =>
      uses.push({ source, node, callee: root.name, rendered: true });
    if (
      parent?.type === "CallExpression" &&
      (parent.callee === value || parent.arguments?.includes(value))
    ) {
      if (parent.callee === value && path.length) continue;
      // A call inside an inline function runs only when something calls that function.
      const fn = outermostTemplateFunction(value, parents);
      if (!fn) {
        rendered(parent.callee === value ? parent : value);
        continue;
      }
      const fnParent = parents.get(fn);
      if (
        fnParent?.type === "CallExpression" &&
        (fnParent.callee === fn || fnParent.arguments?.includes(fn))
      )
        rendered(fn);
      else if (binding && fn === parsed) boundUses(fn, [], rendered);
      continue;
    }
    if (binding && value === parsed) boundUses(value, path, rendered);
  }

  function boundUses(value: AnyNode, path: string[], rendered: (node: AnyNode) => void) {
    const element = binding!.node;
    const arg = binding!.prop.arg;
    const key = arg?.isStatic ? camelize(arg.content) : null;
    if (element.tagType === SLOT) {
      if (key) slotUses(trace, source, slotName(element), [key, ...path], value, uses);
      else rendered(value);
    } else if (element.tagType === COMPONENT) {
      if (key) propUses(trace, source, element, key, path, value, uses);
      else rendered(value);
    }
  }
}

function outermostTemplateFunction(node: AnyNode, parents: Map<AnyNode, AnyNode>): AnyNode | null {
  let fn = null;
  for (let current = parents.get(node); current; current = parents.get(current))
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression")
      fn = current;
  return fn;
}

function camelize(name: string) {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

function slotName(element: AnyNode): string {
  const name = element.props.find(
    (prop: AnyNode) => prop.type === TemplateNodeType.ATTRIBUTE && prop.name === "name",
  );
  return name?.value?.content ?? "default";
}

/**
 * A slot prop runs during SSR when a parent's slot content calls it. Parents that pass no slot
 * props, or none Doctor finds, never call it.
 */
function slotUses(
  trace: Trace,
  source: Source,
  name: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
) {
  if (!consumerHop(trace)) {
    uses.push({ source, node: bound, callee: path[0]!, rendered: true });
    return;
  }
  for (const consumer of componentConsumers(trace.ctx, source)) {
    if (!consumer.template) continue;
    walkTemplate(consumer.template.children, false, (node, skipped) => {
      if (
        skipped ||
        node.type !== TemplateNodeType.ELEMENT ||
        !rendersComponent(trace.ctx, consumer, node, source.file)
      )
        return;
      for (const element of [node, ...node.children] as AnyNode[]) {
        const slot = element.props?.find(
          (prop: AnyNode) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
        );
        if (!slot?.exp || (slot.arg?.isStatic && slot.arg.content !== name)) continue;
        if (!slot.arg && name !== "default") continue;
        const roots = slotRoots(parseTemplateParameter(slot.exp), path);
        if (roots) templateUses(trace, consumer, element.children, roots, false, uses);
        else
          uses.push({
            source: consumer,
            node: templateNode(element),
            callee: path[0]!,
            rendered: true,
          });
      }
    });
  }
  trace.hops--;
}

function templateNode(element: AnyNode): AnyNode {
  return { start: element.loc.start.offset, end: element.loc.end.offset };
}

function slotRoots(pattern: AnyNode, path: string[]): Root[] | null {
  if (pattern?.type === "AssignmentPattern") return slotRoots(pattern.left, path);
  if (pattern?.type === "Identifier") return [{ name: pattern.name, path }];
  if (pattern?.type !== "ObjectPattern") return null;
  const roots: Root[] = [];
  for (const property of pattern.properties ?? []) {
    if (property.type !== "Property" || property.computed) return null;
    if (propertyName(property.key) !== path[0]) continue;
    const value =
      property.value?.type === "AssignmentPattern" ? property.value.left : property.value;
    if (value?.type !== "Identifier") return null;
    roots.push({ name: value.name, path: path.slice(1) });
  }
  return roots;
}

/**
 * A component prop runs during SSR when the child calls it while it sets up or renders. A child
 * Doctor can't resolve, or one that doesn't declare the prop, counts as calling it.
 */
function propUses(
  trace: Trace,
  source: Source,
  element: AnyNode,
  key: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
) {
  if (reusableTemplateUses(trace, source, element, key, path, bound, uses)) return;
  const child = resolveComponent(trace.ctx, source, element.tag);
  const kebab = key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  if (
    !child ||
    !/\bdefineProps\b/.test(child.text) ||
    !new RegExp(`\\b(?:${key}|${kebab})\\b`).test(child.text) ||
    !consumerHop(trace)
  ) {
    uses.push({ source, node: bound, callee: key, rendered: true });
    return;
  }
  const roots: Root[] = [
    { name: key, path },
    { name: "$props", path: [key, ...path] },
  ];
  walk(child.program, (node) => {
    if (node.type !== "VariableDeclarator" || !isDefinePropsCall(node.init)) return;
    if (node.id?.type === "Identifier")
      bindingUses(trace, child, { name: node.id.name, path: [key, ...path] }, node.id, uses);
    const local = destructured(node.id, key);
    if (local) bindingUses(trace, child, { name: local.name, path }, local, uses);
  });
  if (child.template) templateUses(trace, child, child.template.children, roots, false, uses);
  trace.hops--;
}

/**
 * VueUse's `createReusableTemplate()` renders the `Define` slot where `Reuse` is used, passing
 * Reuse's props as slot props.
 */
function reusableTemplateUses(
  trace: Trace,
  source: Source,
  element: AnyNode,
  key: string,
  path: string[],
  bound: AnyNode,
  uses: Use[],
): boolean {
  const wanted = normalizeTag(element.tag);
  const defines: string[] = [];
  walk(source.program, (node) => {
    if (node.type !== "VariableDeclarator" || node.init?.type !== "CallExpression") return;
    if (calleeName(node.init) !== "createReusableTemplate") return;
    const [first, second] = node.id?.type === "ArrayPattern" ? node.id.elements : [];
    if (first?.type === "Identifier" && second?.type === "Identifier")
      if (normalizeTag(second.name) === wanted) defines.push(normalizeTag(first.name));
  });
  const define = defines[0];
  if (!define || !source.template) return false;
  walkTemplate(source.template.children, false, (node) => {
    if (node.type !== TemplateNodeType.ELEMENT || normalizeTag(node.tag) !== define) return;
    const slot = (node as AnyNode).props.find(
      (prop: AnyNode) => prop.type === TemplateNodeType.DIRECTIVE && prop.name === "slot",
    );
    if (!slot?.exp) return false;
    const roots = slotRoots(parseTemplateParameter(slot.exp), [key, ...path]);
    if (roots) templateUses(trace, source, node.children, roots, false, uses);
    else uses.push({ source, node: bound, callee: key, rendered: true });
    return false;
  });
  return true;
}

function isDefinePropsCall(node: AnyNode): boolean {
  if (node?.type !== "CallExpression") return false;
  const callee = calleeName(node);
  return (
    callee === "defineProps" ||
    (callee === "withDefaults" && isDefinePropsCall(node.arguments?.[0]))
  );
}

/** The one SFC a template tag renders, by import or by Nuxt's component naming, or `null`. */
function resolveComponent(ctx: RuleContext, source: Source, tag: string): Source | null {
  const wanted = normalizeTag(tag);
  const imported = new Map<string, string>();
  for (const statement of source.program.body ?? [])
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers ?? [])
        if (
          specifier.type === "ImportDefaultSpecifier" &&
          normalizeTag(specifier.local.name) === wanted
        )
          imported.set(String(statement.source.value), specifier.local.name);
  const matches = vueFiles(ctx, source.file).filter((file) =>
    imported.size
      ? [...imported.keys()].some((specifier) => resolvesTo(specifier, source.file, file))
      : nuxtComponentNames(ctx, file).has(wanted),
  );
  if (matches.length !== 1) return null;
  const text = ctx.fs.readText(matches[0]!);
  return text ? parsedSource(ctx, matches[0]!, text) : null;
}

function rendersComponent(ctx: RuleContext, consumer: Source, element: AnyNode, file: string) {
  if (element.tagType !== COMPONENT) return false;
  const wanted = normalizeTag(element.tag);
  for (const statement of consumer.program.body ?? [])
    if (
      statement.type === "ImportDeclaration" &&
      resolvesTo(String(statement.source.value), consumer.file, file)
    )
      if (
        statement.specifiers?.some(
          (specifier: AnyNode) => normalizeTag(specifier.local.name) === wanted,
        )
      )
        return true;
  return nuxtComponentNames(ctx, file).has(wanted);
}

/** SFCs whose source names the component: by Nuxt name, file name, or import path. */
function componentConsumers(ctx: RuleContext, component: Source): Source[] {
  const names = [
    ...nuxtComponentNames(ctx, component.file),
    moduleName(component.file).toLowerCase(),
  ];
  return vueFiles(ctx, component.file).flatMap((file) => {
    if (file === component.file) return [];
    const text = ctx.fs.readText(file);
    if (!text) return [];
    const flat = text.toLowerCase().replace(/-/g, "");
    if (!names.some((name) => flat.includes(name))) return [];
    const source = parsedSource(ctx, file, text);
    return source ? [source] : [];
  });
}

function normalizeTag(tag: string) {
  return tag.replace(/-/g, "").toLowerCase();
}

/** Names Nuxt registers for a file under `components/`, normalized, with `Lazy` variants. */
function nuxtComponentNames(ctx: RuleContext, file: string): Set<string> {
  const key = `nuxt:browser-global-callers:component-names:${file}`;
  const cached = ctx.cache.get<Set<string>>(key);
  if (cached) return cached;
  const names = new Set<string>();
  const match = /(?:^|\/)components\/(.+)\.vue$/.exec(file);
  if (match) {
    const parts = match[1]!
      .replace(/\.(client|server)$/, "")
      .split("/")
      .map(normalizeTag);
    if (parts.length > 1 && parts.at(-1) === "index") parts.pop();
    const base = parts.pop()!;
    for (let index = 0; index <= parts.length; index++) {
      const prefix = parts.slice(index).join("");
      if (index === parts.length || base.startsWith(prefix))
        names.add(parts.slice(0, index).join("") + base);
    }
    for (const name of [...names]) names.add(`lazy${name}`);
  }
  ctx.cache.set(key, names);
  return names;
}

function vueFiles(ctx: RuleContext, file: string): string[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).filter((candidate) => candidate.endsWith(".vue"));
}

function sourcesMentioning(ctx: RuleContext, file: string, pattern: RegExp): Source[] {
  return sourceFiles(ctx, sourceRoot(ctx, file)).flatMap((candidate) => {
    const text = ctx.fs.readText(candidate);
    if (!text || !pattern.test(text)) return [];
    const source = parsedSource(ctx, candidate, text);
    return source ? [source] : [];
  });
}

function importedName(program: AnyNode, name: string, from: string, target: string): string | null {
  for (const statement of program.body ?? []) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    if (!resolvesTo(String(statement.source?.value ?? ""), from, target)) continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.importKind === "type") continue;
      if (specifier.type === "ImportDefaultSpecifier" && name === "default")
        return specifier.local.name;
      if (
        specifier.type === "ImportSpecifier" &&
        (specifier.imported?.name ?? specifier.imported?.value) === name
      )
        return specifier.local.name;
    }
  }
  return null;
}

/** The name a barrel re-exports `name` from `target` under, such as `export { x as y } from`. */
function reexportedName(
  program: AnyNode,
  name: string,
  from: string,
  target: string,
): string | null {
  for (const statement of program.body ?? []) {
    if (statement.exportKind === "type") continue;
    if (statement.type !== "ExportNamedDeclaration" && statement.type !== "ExportAllDeclaration")
      continue;
    if (!statement.source || !resolvesTo(String(statement.source.value), from, target)) continue;
    if (statement.type === "ExportAllDeclaration")
      return statement.exported || name === "default" ? null : name;
    for (const specifier of statement.specifiers ?? [])
      if ((specifier.local?.name ?? specifier.local?.value) === name)
        return specifier.exported?.name ?? specifier.exported?.value ?? name;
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
  return path.replace(/\.(?:[cm]?[jt]sx?|vue)$/, "");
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

function walkWithParent(
  node: AnyNode,
  parent: AnyNode,
  visit: (node: AnyNode, parent: AnyNode) => void,
) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) walkWithParent(child, node, visit);
  }
}

function isServerFallbackSlot(element: AnyNode): boolean {
  return element.props.some(
    (prop: AnyNode) =>
      prop.type === TemplateNodeType.DIRECTIVE &&
      prop.name === "slot" &&
      prop.arg?.isStatic &&
      ["fallback", "placeholder"].includes(prop.arg.content),
  );
}

function declaredAtTopLevel(target: AnyNode): boolean {
  for (let node = target.__doctorParent; node; node = node.__doctorParent) {
    if (node.type === "Program") return true;
    if (/Function/.test(node.type) && node.id !== target) return false;
  }
  return false;
}
