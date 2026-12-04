import type { AnyNode } from "../../../../core/rule-authoring.js";
import type { SFCDescriptor } from "@vue/compiler-sfc";
import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../core/index.js";
import {
  fileScriptScope,
  scriptMayName,
  type ScopeVariable,
  type ScriptScope,
} from "../../../../core/internal/script-scope.js";
import {
  templateDirectiveBindings,
  templateExpressionReferences,
  TemplateNodeType,
} from "../../../../core/rule-authoring.js";
import { createRule, isNuxtVueRuntimePath, namePattern, report } from "./shared.js";
import { unwrapTs } from "./vue-api.js";
import { parentOf, scopeNode } from "../../../../core/ast.js";

const WATCH_NAMES = namePattern(["watch"]);

export const requirePostFlushForDomWatch = createRule({
  meta: {
    id: "vue/watch/require-post-flush-for-dom-read",
    title: "Use post-flush watchers for DOM reads",
    category: "watchers",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://vuejs.org/guide/essentials/watchers.html#post-watchers",
    requires: { script: true, vue: true },
  },
  create(ctx) {
    if (ctx.project.framework === "nuxt" && !isNuxtVueRuntimePath(ctx.file.relativePath)) return;
    if (!scriptMayName(ctx, WATCH_NAMES)) return;
    let unsafeWatchers: Map<number, EarlyRead> | undefined;
    return {
      CallExpression(node: AnyNode) {
        const read = (unsafeWatchers ??= watchersWithEarlyDomReads(ctx)).get(node.start);
        if (!read) return;
        report(
          ctx,
          node,
          "vue/watch/require-post-flush-for-dom-read",
          "warn",
          "watchers",
          read.templateRef
            ? `This watcher reads the template ref ${read.templateRef} before Vue mounts its v-if element.`
            : "This watcher reads DOM state before Vue has flushed owner DOM updates.",
          `Pass { flush: 'post' }, use watchPostEffect(), or await nextTick() before reading ${read.templateRef ?? "DOM state"}.`,
        );
      },
    };
  },
});

interface EarlyRead {
  templateRef?: string;
}

/** What one file's watcher analysis shares between its steps. */
interface Analysis {
  ctx: RuleContext;
  references: ScriptScope["references"];
  visitorKeys: ScriptScope["visitorKeys"];
  vIfRefs: Map<string, ConditionPaths>;
  setupBindings: Set<ScopeVariable>;
  watchedPaths: Set<string>;
  reactiveSources: Map<string, { object: AnyNode; depth: number }>;
  earlyTemplateRef: string | undefined;
  earlyDomReads: Set<AnyNode>;
  lateDomReads: Set<AnyNode>;
}

function watchersWithEarlyDomReads(ctx: RuleContext): Map<number, EarlyRead> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Map();
  try {
    const { ast } = scope;
    const setup = (ctx.file.sfc?.descriptor as SFCDescriptor | undefined)?.scriptSetup;
    const analysis: Analysis = {
      ctx,
      references: scope.references,
      visitorKeys: scope.visitorKeys,
      vIfRefs: templateRefsUnderVIf(ctx),
      setupBindings: new Set(
        scope.scopeManager.scopes
          .find((current) => current.type === "module")
          ?.variables.filter(
            (binding) =>
              setup &&
              binding.defs.some(
                (definition) =>
                  definition.name.range[0] >= setup.loc.start.offset &&
                  definition.name.range[1] <= setup.loc.end.offset,
              ),
          ),
      ),
      watchedPaths: new Set<string>(),
      reactiveSources: new Map<string, { object: AnyNode; depth: number }>(),
      earlyTemplateRef: undefined,
      earlyDomReads: new Set<AnyNode>(),
      lateDomReads: new Set<AnyNode>(),
    };
    const vueFunction = (node: AnyNode, names: string[]): boolean => {
      const namespace = node?.type === "MemberExpression";
      const name = namespace
        ? node.computed
          ? node.property.value
          : node.property.name
        : node?.name;
      const target = namespace ? node.object : node;
      if (target?.type !== "Identifier") return false;
      const variable = analysis.references.get(target)?.resolved;
      if (!variable) return !namespace && names.includes(name);
      return variable.defs.some((definition) => {
        if (
          definition.type !== "ImportBinding" ||
          definition.parent.type !== "ImportDeclaration" ||
          definition.parent.importKind === "type" ||
          (definition.parent.source.value !== "vue" &&
            !(
              analysis.ctx.project.framework === "nuxt" &&
              definition.parent.source.value === "#imports"
            ))
        )
          return false;
        return namespace
          ? definition.node.type === "ImportNamespaceSpecifier" && names.includes(name)
          : definition.node.type === "ImportSpecifier" &&
              definition.node.importKind !== "type" &&
              names.includes(
                definition.node.imported.type === "Identifier"
                  ? definition.node.imported.name
                  : String(definition.node.imported.value),
              );
      });
    };
    type FlushState = {
      ready: boolean;
      found: boolean;
      continues: boolean;
      breaks: boolean;
      breakReady: boolean;
      abruptReady: boolean;
      loopContinues: boolean;
      continueReady: boolean;
    };
    const scan = (node: AnyNode, ready = false, parent?: AnyNode): FlushState => {
      const state = {
        ready,
        found: false,
        continues: true,
        breaks: false,
        breakReady: true,
        abruptReady: true,
        loopContinues: false,
        continueReady: true,
      };
      if (
        !node?.type ||
        ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
      )
        return state;
      if (node.type === "AwaitExpression") {
        const argument = scan(node.argument, ready, node);
        return { ...argument, ready: argument.ready || waitsForFlush(node.argument) };
      }
      if (node.type === "IfStatement" || node.type === "ConditionalExpression") {
        const condition = scan(node.test, ready, node);
        if (node.test.type === "Literal" && typeof node.test.value === "boolean") {
          const branch = scan(
            node.test.value ? node.consequent : node.alternate,
            condition.ready,
            node,
          );
          return { ...branch, found: condition.found || branch.found };
        }
        const consequent = scan(node.consequent, condition.ready, node);
        const alternate = scan(node.alternate, condition.ready, node);
        return {
          ready:
            (!consequent.continues || consequent.ready) &&
            (!alternate.continues || alternate.ready),
          found: condition.found || consequent.found || alternate.found,
          continues: consequent.continues || alternate.continues,
          breaks: consequent.breaks || alternate.breaks,
          breakReady: consequent.breakReady && alternate.breakReady,
          abruptReady: consequent.abruptReady && alternate.abruptReady,
          loopContinues: consequent.loopContinues || alternate.loopContinues,
          continueReady: consequent.continueReady && alternate.continueReady,
        };
      }
      if (node.type === "LogicalExpression") {
        const left = scan(node.left, ready, node);
        if (node.left.type === "Literal") {
          const value = node.left.value;
          const entersRight =
            node.operator === "&&"
              ? Boolean(value)
              : node.operator === "||"
                ? !value
                : value == null;
          if (!entersRight) return left;
          const right = scan(node.right, left.ready, node);
          return { ...right, found: left.found || right.found };
        }
        const right = scan(node.right, left.ready, node);
        return { ...left, found: left.found || right.found };
      }
      if (node.type === "ForStatement" || node.type === "WhileStatement") {
        const initializer = scan(node.init, ready, node);
        const condition = scan(node.test, initializer.ready, node);
        const body = scan(node.body, condition.ready, node);
        const update = body.continues ? scan(node.update, body.ready, node) : body;
        return {
          ready: condition.ready,
          found: initializer.found || condition.found || body.found || update.found,
          continues: true,
          breaks: false,
          breakReady: true,
          abruptReady: body.abruptReady && condition.abruptReady && update.abruptReady,
          loopContinues: false,
          continueReady: true,
        };
      }
      if (node.type === "DoWhileStatement") {
        const body = scan(node.body, ready, node);
        const reachesCondition = body.continues || body.loopContinues;
        const condition = reachesCondition
          ? scan(node.test, (!body.continues || body.ready) && body.continueReady, node)
          : body;
        return {
          ready: (!reachesCondition || condition.ready) && body.breakReady,
          found: body.found || condition.found,
          continues: reachesCondition || body.breaks,
          breaks: false,
          breakReady: true,
          abruptReady: body.abruptReady && condition.abruptReady,
          loopContinues: false,
          continueReady: true,
        };
      }
      if (node.type === "SwitchStatement") {
        const discriminant = scan(node.discriminant, ready, node);
        const result = { ...discriminant, ready: true, continues: false };
        const cases = node.cases as AnyNode[];
        for (let start = 0; start < cases.length; start++) {
          let pathReady = discriminant.ready;
          for (let index = start; index < cases.length; index++) {
            const branch = cases[index];
            const test = scan(branch.test, discriminant.ready, branch);
            const path = scan(
              { type: "BlockStatement", body: branch.consequent },
              pathReady,
              branch,
            );
            result.found ||= test.found || path.found;
            result.abruptReady &&= path.abruptReady;
            result.loopContinues ||= path.loopContinues;
            result.continueReady &&= path.continueReady;
            if (path.breaks) {
              result.continues = true;
              result.ready &&= path.breakReady;
            }
            if (!path.continues) break;
            pathReady = path.ready;
            if (index === cases.length - 1) {
              result.continues = true;
              result.ready &&= pathReady;
            }
          }
        }
        if (!cases.some((branch) => !branch.test)) {
          result.continues = true;
          result.ready &&= discriminant.ready;
        }
        return result;
      }
      if (node.type === "TryStatement") {
        const block = scan(node.block, ready, node);
        const handler = node.handler ? scan(node.handler, ready, node) : block;
        const normalReady =
          (!block.continues || block.ready) && (!handler.continues || handler.ready);
        const finalizer = scan(
          node.finalizer,
          normalReady &&
            block.abruptReady &&
            handler.abruptReady &&
            block.breakReady &&
            handler.breakReady &&
            block.continueReady &&
            handler.continueReady,
          node,
        );
        const normalFinalizer = scan(node.finalizer, normalReady, node);
        return {
          ready: normalFinalizer.ready,
          found: block.found || handler.found || finalizer.found,
          continues: finalizer.continues && (block.continues || handler.continues),
          breaks: finalizer.breaks || (finalizer.continues && (block.breaks || handler.breaks)),
          breakReady:
            finalizer.breakReady &&
            scan(node.finalizer, block.breakReady && handler.breakReady, node).ready,
          abruptReady:
            finalizer.abruptReady &&
            scan(node.finalizer, block.abruptReady && handler.abruptReady, node).ready,
          loopContinues:
            finalizer.loopContinues ||
            (finalizer.continues && (block.loopContinues || handler.loopContinues)),
          continueReady:
            finalizer.continueReady &&
            scan(node.finalizer, block.continueReady && handler.continueReady, node).ready,
        };
      }
      for (const key of analysis.visitorKeys[node.type] ?? []) {
        const children = Array.isArray(node[key]) ? node[key] : [node[key]];
        for (const child of children) {
          if (!state.continues) break;
          const next = scan(child, state.ready, node);
          state.ready = next.ready;
          state.found ||= next.found;
          state.continues = next.continues;
          state.breaks ||= next.breaks;
          state.breakReady &&= next.breakReady;
          state.abruptReady &&= next.abruptReady;
          state.loopContinues ||= next.loopContinues;
          state.continueReady &&= next.continueReady;
        }
      }
      if (!state.ready) {
        const templateRef = watchedTemplateRef(node);
        if (templateRef) analysis.earlyTemplateRef ??= templateRef;
        if (isDomRead(node, parent)) analysis.earlyDomReads.add(node);
        if (templateRef || analysis.earlyDomReads.has(node)) state.found = true;
      } else if (isDomRead(node, parent)) {
        analysis.lateDomReads.add(node);
      }
      if (
        ["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"].includes(
          node.type,
        )
      )
        state.continues = false;
      if (node.type === "BreakStatement") {
        state.breaks = true;
        state.breakReady = state.ready;
      }
      if (node.type === "ContinueStatement") {
        state.loopContinues = true;
        state.continueReady = state.ready;
      }
      if (["ReturnStatement", "ThrowStatement"].includes(node.type))
        state.abruptReady = state.ready;
      if (
        ["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement"].includes(node.type)
      )
        return {
          ...state,
          ready,
          continues: true,
          breaks: false,
          breakReady: true,
          loopContinues: false,
          continueReady: true,
        };
      return state;
    };
    const waitsForFlush = (node: AnyNode): boolean =>
      (node?.type === "CallExpression" && vueFunction(node.callee, ["nextTick"])) ||
      isTimerPromise(node, (identifier) => analysis.references.get(identifier)?.resolved);
    const measuresAcrossFlush = (body: AnyNode): boolean => {
      if (body.type !== "BlockStatement" || analysis.earlyDomReads.size === 0) return false;
      const statements: AnyNode[] = body.body;
      const flush = statements.findIndex(
        ({ expression }) =>
          expression?.type === "AwaitExpression" && waitsForFlush(expression.argument),
      );
      if (flush === -1) return false;
      const bindingOf = (node: AnyNode) => analysis.references.get(node)?.resolved;
      const captures = statements.map(measurementCapture);
      return [...analysis.earlyDomReads].every((read) => {
        const index = captures.findIndex((capture) => capture?.read === read);
        if (index < 0 || index >= flush) return false;
        const before = captures[index]!;
        const binding = bindingOf(before.target.root);
        if (
          !binding ||
          binding.references.some((reference) => reference.isWrite() && !reference.init)
        )
          return false;
        return captures.some((after, afterIndex) => {
          if (
            !after ||
            afterIndex <= flush ||
            !analysis.lateDomReads.has(after.read) ||
            before.metric !== after.metric
          )
            return false;
          const between = statements.slice(index + 1, afterIndex);
          if (
            !between.every(
              (statement) =>
                statement.type === "VariableDeclaration" ||
                statement.type === "ExpressionStatement",
            )
          )
            return false;
          if (binding === bindingOf(after.target.root) && before.target.path === after.target.path)
            return true;
          return (
            before.metric === "rect.height" &&
            before.target.path === "[]" &&
            statements
              .slice(index + 1, flush)
              .some((statement) => pinsMeasuredHeight(statement, before, bindingOf))
          );
        });
      });
    };
    const tracksReactivePath = (object: AnyNode, parts: string[]): boolean => {
      let shallow = false;
      for (const part of parts) {
        object = unwrapTs(object);
        if (
          object?.type === "CallExpression" &&
          vueFunction(object.callee, ["shallowReactive", "reactive"])
        ) {
          shallow = vueFunction(object.callee, ["shallowReactive"]);
          object = unwrapTs(object.arguments[0]);
        } else if (shallow) {
          return false;
        }
        object = literalEntry(object, part);
        if (!object) return false;
      }
      return true;
    };
    const collectSource = (node: AnyNode, options: AnyNode, getter = false, multi = false) => {
      if (!node?.type) return;
      const path = staticPath(node);
      if (path) {
        const reference = analysis.references.get(path.root);
        const binding = reference?.resolved;
        if (reference?.isRead() && binding && analysis.setupBindings.has(binding)) {
          const declaration = binding.defs[0]?.node;
          const init =
            declaration?.type === "VariableDeclarator"
              ? unwrapTs(scopeNode(declaration.init))
              : undefined;
          const unwrapped =
            getter &&
            path.parts[0] === "value" &&
            init?.type === "CallExpression" &&
            vueFunction(init.callee, ["ref", "shallowRef", "computed"]);
          if (getter || path.parts.length === 0)
            analysis.watchedPaths.add(
              pathKey(binding.name, unwrapped ? path.parts.slice(1) : path.parts),
            );
          if (
            !getter &&
            path.parts.length === 0 &&
            init?.type === "CallExpression" &&
            vueFunction(init.callee, ["reactive"]) &&
            !binding.references.some((reference) => reference.isWrite() && !reference.init)
          ) {
            const object = unwrapTs(init.arguments[0]);
            const shallow =
              object?.type === "CallExpression" && vueFunction(object.callee, ["shallowReactive"]);
            analysis.reactiveSources.set(binding.name, {
              object,
              depth: reactiveWatchDepth(options, multi, shallow),
            });
          }
        }
        return;
      }
      if (node.type === "MemberExpression") return;
      if (FUNCTION_TYPES.includes(node.type)) {
        if (!getter) collectSource(node.body, options, true);
        return;
      }
      if (!getter && node.type !== "ArrayExpression") return;
      for (const key of analysis.visitorKeys[node.type] ?? []) {
        const children = Array.isArray(node[key]) ? node[key] : [node[key]];
        for (const child of children) collectSource(child, options, getter, !getter);
      }
    };
    const watchedTemplateRef = (node: AnyNode): string | undefined => {
      if (analysis.vIfRefs.size === 0 || node.type !== "MemberExpression") return;
      if (staticProperty(node) !== "value" || node.object.type !== "Identifier") return;
      const binding = analysis.references.get(node.object)?.resolved;
      if (
        !binding ||
        !analysis.setupBindings.has(binding) ||
        binding.references.some((ref) => ref.isWrite() && !ref.init)
      )
        return;
      const declarator = binding.defs[0]?.node;
      const init = declarator?.type === "VariableDeclarator" ? declarator.init : undefined;
      if (init?.type !== "CallExpression") return;
      const refName = vueFunction(init.callee, ["useTemplateRef"])
        ? init.arguments[0]?.type === "Literal" && typeof init.arguments[0].value === "string"
          ? init.arguments[0].value
          : undefined
        : vueFunction(init.callee, ["ref", "shallowRef"])
          ? node.object.name
          : undefined;
      const conditions = refName ? analysis.vIfRefs.get(refName) : undefined;
      if (!conditions) return;
      for (const [key, { name, parts }] of conditions) {
        const source = analysis.reactiveSources.get(name);
        if (
          analysis.watchedPaths.has(key) ||
          (source && parts.length <= source.depth && tracksReactivePath(source.object, parts))
        )
          return node.object.name;
      }
    };
    const result = new Map<number, EarlyRead>();
    const visit = (node: AnyNode) => {
      if (!node?.type) return;
      if (node.type === "CallExpression" && vueFunction(node.callee, ["watch"])) {
        const callback = node.arguments[1];
        analysis.watchedPaths.clear();
        analysis.reactiveSources.clear();
        if (analysis.vIfRefs.size) collectSource(node.arguments[0], node.arguments[2]);
        analysis.earlyTemplateRef = undefined;
        analysis.earlyDomReads.clear();
        analysis.lateDomReads.clear();
        if (
          callback?.body &&
          !hasPostFlush(node.arguments[2]) &&
          scan(callback.body).found &&
          (analysis.earlyTemplateRef || !measuresAcrossFlush(callback.body))
        )
          result.set(node.range[0], { templateRef: analysis.earlyTemplateRef });
      }
      for (const key of analysis.visitorKeys[node.type] ?? []) {
        const value = node[key];
        if (Array.isArray(value)) value.forEach(visit);
        else visit(value);
      }
    };
    visit(ast);
    return result;
  } catch {
    return new Map();
  }
}

const FUNCTION_TYPES = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"];
const TIMERS = ["setTimeout", "requestAnimationFrame"];

type BindingOf = (identifier: AnyNode) => ScopeVariable | null | undefined;

function soleExpression(fn: AnyNode): AnyNode {
  if (!FUNCTION_TYPES.includes(fn?.type) || fn.async || fn.generator) return undefined;
  const body = fn.body;
  if (body.type !== "BlockStatement") return body;
  if (body.body.length !== 1) return undefined;
  const [statement] = body.body;
  if (statement.type === "ExpressionStatement") return statement.expression;
  if (statement.type === "ReturnStatement") return statement.argument;
}

function isTimerPromise(node: AnyNode, bindingOf: BindingOf): boolean {
  if (node?.type !== "NewExpression" || node.callee?.name !== "Promise" || bindingOf(node.callee))
    return false;
  const executor = node.arguments[0];
  const resolve = executor?.params?.[0];
  if (
    resolve?.type !== "Identifier" ||
    !executor.params.every((param: AnyNode) => param.type === "Identifier")
  )
    return false;
  const timer = soleExpression(executor);
  if (timer?.type !== "CallExpression" || timer.optional) return false;
  const { callee } = timer;
  const name =
    callee.type === "Identifier" && !bindingOf(callee)
      ? callee.name
      : callee.type === "MemberExpression" &&
          !callee.optional &&
          callee.object.name === "window" &&
          !bindingOf(callee.object)
        ? staticProperty(callee)
        : undefined;
  if (!name || !TIMERS.includes(name)) return false;
  const callback = timer.arguments[0];
  const forwarded = soleExpression(callback);
  const resolver =
    callback?.type === "Identifier"
      ? callback
      : forwarded?.type === "CallExpression" && !forwarded.optional
        ? forwarded.callee
        : undefined;
  const binding = bindingOf(resolver);
  return (
    !!binding && binding.defs.some((def) => def.name === resolve) && binding.references.length === 1
  );
}

function staticProperty(node: AnyNode): string | undefined {
  const property = node.computed ? node.property.value : node.property.name;
  return typeof property === "string" || typeof property === "number"
    ? String(property)
    : undefined;
}

function staticPath(node: AnyNode): { root: AnyNode; parts: string[] } | undefined {
  const parts: string[] = [];
  while (node?.type === "MemberExpression") {
    const property = staticProperty(node);
    if (property === undefined) return undefined;
    parts.unshift(property);
    node = node.object;
  }
  if (node?.type === "Identifier") return { root: node, parts };
}

function pathKey(name: string, parts: string[]): string {
  return JSON.stringify([name, ...parts]);
}

function measurementCapture(statement: AnyNode) {
  if (statement.type !== "VariableDeclaration" || statement.declarations.length !== 1) return;
  const [{ id, init }] = statement.declarations;
  if (id.type !== "Identifier" || init?.type !== "MemberExpression") return;
  const metric = staticProperty(init);
  if (!metric) return;
  const call = init.object;
  const rect =
    call.type === "CallExpression" &&
    call.callee.type === "MemberExpression" &&
    staticProperty(call.callee) === "getBoundingClientRect" &&
    call.arguments.length === 0;
  if (!rect && !isLayoutProperty(metric)) return;
  const read = rect ? call.callee : init;
  const target = staticPath(read.object);
  if (target)
    return {
      id,
      read,
      target: { root: target.root, path: JSON.stringify(target.parts) },
      metric: rect ? `rect.${metric}` : metric,
    };
}

function pinsMeasuredHeight(
  statement: AnyNode,
  before: NonNullable<ReturnType<typeof measurementCapture>>,
  bindingOf: BindingOf,
): boolean {
  const write = statement.expression;
  if (write?.type !== "AssignmentExpression" || write.operator !== "=") return false;
  const path = staticPath(write.left);
  const value = write.right;
  return (
    !!path &&
    path.parts.length === 2 &&
    path.parts[0] === "style" &&
    path.parts[1] === "height" &&
    bindingOf(path.root) === bindingOf(before.target.root) &&
    value.type === "TemplateLiteral" &&
    value.expressions.length === 1 &&
    bindingOf(value.expressions[0])?.identifiers.includes(before.id) === true &&
    value.quasis[0].value.cooked === "" &&
    value.quasis[1].value.cooked === "px"
  );
}

type ConditionPaths = Map<string, { name: string; parts: string[] }>;

function templateRefsUnderVIf(ctx: RuleContext): Map<string, ConditionPaths> {
  const refs = new Map<string, ConditionPaths>();
  const root = ctx.file.templateAst;
  if (!root) return refs;
  const walk = (node: TemplateParentNode, conditions: ConditionPaths, aliases: Set<string>) => {
    for (const child of node.children ?? []) {
      if (child.type !== TemplateNodeType.ELEMENT) continue;
      const element = child as TemplateElementNode;
      const local = new Set(aliases);
      for (const prop of element.props) {
        if (prop.type === TemplateNodeType.DIRECTIVE)
          for (const name of templateDirectiveBindings(prop)) local.add(name);
      }
      let scoped = conditions;
      for (const prop of element.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE || !prop.exp) continue;
        if (prop.name !== "if" && prop.name !== "else-if") continue;
        const expression = ctx.helpers.parseTemplateExpression(prop.exp);
        if (!expression) continue;
        scoped = new Map(scoped);
        for (const { id, mode } of templateExpressionReferences(expression)) {
          if (mode === "w" || local.has(id.name)) continue;
          let member: AnyNode = id;
          while (
            parentOf(member)?.type === "MemberExpression" &&
            parentOf(member).object === member
          )
            member = parentOf(member);
          const path = staticPath(member);
          if (path) scoped.set(pathKey(id.name, path.parts), { name: id.name, parts: path.parts });
        }
      }
      const ref = ctx.helpers.getStaticVueAttributeValue(element, "ref");
      if (ref && scoped.size > 0) refs.set(ref, new Map([...(refs.get(ref) ?? []), ...scoped]));
      walk(element, scoped, local);
    }
  };
  walk(root, new Map(), new Set());
  return refs;
}

function literalEntry(object: AnyNode, name: string): AnyNode {
  if (object?.type === "ArrayExpression") {
    if (!/^(?:0|[1-9]\d*)$/.test(name)) return;
    const index = Number(name);
    if (index >= object.elements.length) return;
    for (let offset = 0; offset <= index; offset++) {
      const element = object.elements[offset];
      if (element?.type === "SpreadElement") return;
      if (offset === index) return element;
    }
    return;
  }
  if (object?.type !== "ObjectExpression") return;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index];
    if (property.type !== "Property" || (property.computed && property.key.type !== "Literal"))
      return;
    const key = property.key.type === "Identifier" ? property.key.name : property.key.value;
    if (String(key) === name)
      return property.kind === "init" && (name !== "__proto__" || property.computed)
        ? property.value
        : undefined;
  }
}

function reactiveWatchDepth(options: AnyNode, multi: boolean, shallow: boolean): number {
  const defaultDepth = shallow ? 1 : Infinity;
  if (!options) return defaultDepth;
  if (options.type !== "ObjectExpression") return 0;
  let depth = defaultDepth;
  for (const property of options.properties) {
    if (property.type === "SpreadElement" || (property.computed && property.key.type !== "Literal"))
      depth = 0;
    else if (
      (property.computed ? property.key.value : (property.key.name ?? property.key.value)) ===
      "deep"
    ) {
      const value = property.value.type === "Literal" ? property.value.value : undefined;
      if (value === true) depth = Infinity;
      else if (value === false || value === 0) depth = 1;
      else depth = typeof value === "number" && value > 0 ? Math.ceil(value) - Number(multi) : 0;
    }
  }
  return depth;
}

function hasPostFlush(options: AnyNode): boolean {
  if (options?.type !== "ObjectExpression") return false;
  let post = false;
  for (const property of options.properties) {
    if (property.type === "SpreadElement") post = false;
    else if (
      (property.computed ? property.key.value : (property.key.name ?? property.key.value)) ===
      "flush"
    )
      post = property.value.type === "Literal" && property.value.value === "post";
    else if (property.computed && property.key.type !== "Literal") post = false;
  }
  return post;
}

function isDomRead(node: AnyNode, parent: AnyNode): boolean {
  if (node.type !== "MemberExpression") return false;
  if (
    (parent?.type === "AssignmentExpression" && parent.left === node && parent.operator === "=") ||
    (parent?.type === "UnaryExpression" && parent.operator === "delete")
  )
    return false;
  const property = staticProperty(node);
  const object = node.object;
  const documentQuery =
    object.name === "document" ||
    (object.type === "MemberExpression" &&
      object.object.name === "document" &&
      ["body", "documentElement"].includes(staticProperty(object) ?? ""));
  return (
    typeof property === "string" &&
    (property === "getBoundingClientRect" ||
      isLayoutProperty(property) ||
      (node.object.name === "window" && property === "getComputedStyle") ||
      (documentQuery &&
        /^(querySelector|querySelectorAll|getElementById|getElementsBy.*)$/.test(property)))
  );
}

function isLayoutProperty(property: string): boolean {
  return /^(offset|client|scroll)(Width|Height|Left|Top)$/.test(property);
}
