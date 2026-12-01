import type {
  RuleContext,
  TemplateElementNode,
  TemplateParentNode,
} from "../../../../core/index.js";
import { fileScriptScope, scriptMayName } from "../../../../core/internal/script-scope.js";
import { templateExpressionReferences, TemplateNodeType } from "../../../../core/rule-authoring.js";
import { AnyNode, createRule, namePattern, report } from "./shared.js";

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

function isNuxtVueRuntimePath(path: string) {
  if (
    path.includes(".client.") ||
    /\.(md|mdc|markdown)$/.test(path) ||
    /^(content|server|app\/server|shared\/types|generated|app\/generated)\//.test(path)
  )
    return false;
  return /^(app\/)?(components|composables|layouts|middleware|pages|plugins|utils)\//.test(path);
}

interface EarlyRead {
  templateRef?: string;
}

function watchersWithEarlyDomReads(ctx: RuleContext): Map<number, EarlyRead> {
  const scope = fileScriptScope(ctx);
  if (!scope) return new Map();
  try {
    const { ast, visitorKeys, references } = scope;
    const vueFunction = (node: AnyNode, names: string[]): boolean => {
      const namespace = node?.type === "MemberExpression";
      const name = namespace
        ? node.computed
          ? node.property.value
          : node.property.name
        : node?.name;
      const target = namespace ? node.object : node;
      if (target?.type !== "Identifier") return false;
      const variable = references.get(target)?.resolved;
      if (!variable) return !namespace && names.includes(name);
      return variable.defs.some((definition) => {
        if (
          definition.type !== "ImportBinding" ||
          definition.parent.type !== "ImportDeclaration" ||
          definition.parent.importKind === "type" ||
          (definition.parent.source.value !== "vue" &&
            !(ctx.project.framework === "nuxt" && definition.parent.source.value === "#imports"))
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
      for (const key of visitorKeys[node.type] ?? []) {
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
        if (templateRef) earlyTemplateRef ??= templateRef;
        if (templateRef || isDomRead(node, parent)) {
          state.found = true;
          lastEarlyRead = Math.max(lastEarlyRead, node.range[1]);
        }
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
      isTimerPromise(node);
    const measuresAcrossFlush = (body: AnyNode): boolean => {
      let flushedAt: number | undefined;
      let measured = false;
      const walk = (node: AnyNode, parent?: AnyNode) => {
        if (measured || !node?.type || FUNCTION_TYPES.includes(node.type)) return;
        if (
          flushedAt === undefined &&
          node.type === "AwaitExpression" &&
          node.range[0] >= lastEarlyRead &&
          waitsForFlush(node.argument)
        )
          flushedAt = node.range[1];
        else if (flushedAt !== undefined && node.range[0] >= flushedAt && isDomRead(node, parent))
          measured = true;
        for (const key of visitorKeys[node.type] ?? []) {
          const children = Array.isArray(node[key]) ? node[key] : [node[key]];
          for (const child of children) walk(child, node);
        }
      };
      walk(body);
      return measured;
    };
    const vIfRefs = templateRefsUnderVIf(ctx);
    let watchedNames = new Set<string>();
    let earlyTemplateRef: string | undefined;
    let lastEarlyRead = 0;
    const watchedTemplateRef = (node: AnyNode): string | undefined => {
      if (vIfRefs.size === 0 || node.type !== "MemberExpression" || node.computed) return;
      if (node.property.name !== "value" || node.object.type !== "Identifier") return;
      const declarator = references.get(node.object)?.resolved?.defs[0]?.node;
      const init = declarator?.type === "VariableDeclarator" ? declarator.init : undefined;
      if (init?.type !== "CallExpression") return;
      const refName = vueFunction(init.callee, ["useTemplateRef"])
        ? init.arguments[0]?.type === "Literal" && typeof init.arguments[0].value === "string"
          ? init.arguments[0].value
          : undefined
        : vueFunction(init.callee, ["ref", "shallowRef"])
          ? node.object.name
          : undefined;
      const conditions = refName ? vIfRefs.get(refName) : undefined;
      if (!conditions || ![...conditions].some((name) => watchedNames.has(name))) return;
      return node.object.name;
    };
    const result = new Map<number, EarlyRead>();
    const visit = (node: AnyNode) => {
      if (!node?.type) return;
      if (node.type === "CallExpression" && vueFunction(node.callee, ["watch"])) {
        const callback = node.arguments[1];
        watchedNames = identifierNames(node.arguments[0], visitorKeys);
        earlyTemplateRef = undefined;
        lastEarlyRead = 0;
        if (
          callback?.body &&
          !hasPostFlush(node.arguments[2]) &&
          scan(callback.body).found &&
          (earlyTemplateRef || !measuresAcrossFlush(callback.body))
        )
          result.set(node.range[0], { templateRef: earlyTemplateRef });
      }
      for (const key of visitorKeys[node.type] ?? []) {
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

function isTimerPromise(node: AnyNode): boolean {
  if (node?.type !== "NewExpression" || node.callee?.name !== "Promise") return false;
  const executor = node.arguments?.[0];
  const resolve = executor?.params?.[0];
  if (!FUNCTION_TYPES.includes(executor?.type) || resolve?.type !== "Identifier") return false;
  const callsResolve = (callback: AnyNode): boolean =>
    (callback?.type === "Identifier" && callback.name === resolve.name) ||
    (FUNCTION_TYPES.includes(callback?.type) && containsCall(callback.body, resolve.name));
  return someNode(executor.body, (current) => {
    if (current.type !== "CallExpression") return false;
    const callee = current.callee;
    const name =
      callee?.type === "MemberExpression" && callee.object?.name === "window"
        ? callee.property?.name
        : callee?.name;
    return TIMERS.includes(name) && callsResolve(current.arguments?.[0]);
  });
}

function containsCall(node: AnyNode, name: string): boolean {
  return someNode(
    node,
    (current) => current.type === "CallExpression" && current.callee?.name === name,
  );
}

function someNode(node: AnyNode, test: (node: AnyNode) => boolean): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => someNode(child, test));
  if (typeof node.type === "string" && test(node)) return true;
  return Object.entries(node).some(
    ([key, value]) => key !== "__doctorParent" && key !== "parent" && someNode(value, test),
  );
}

function identifierNames(
  node: AnyNode,
  visitorKeys: Readonly<Record<string, readonly string[] | undefined>>,
): Set<string> {
  const names = new Set<string>();
  const walk = (current: AnyNode) => {
    if (!current?.type) return;
    if (current.type === "Identifier") names.add(current.name);
    for (const key of visitorKeys[current.type] ?? []) {
      const children = Array.isArray(current[key]) ? current[key] : [current[key]];
      children.forEach(walk);
    }
  };
  walk(node);
  return names;
}

function templateRefsUnderVIf(ctx: RuleContext): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  const root = ctx.file.templateAst;
  if (!root) return refs;
  const walk = (node: TemplateParentNode, conditions: Set<string>) => {
    for (const child of node.children ?? []) {
      if (child.type !== TemplateNodeType.ELEMENT) continue;
      const element = child as TemplateElementNode;
      let scoped = conditions;
      for (const prop of element.props) {
        if (prop.type !== TemplateNodeType.DIRECTIVE || !prop.exp) continue;
        if (prop.name !== "if" && prop.name !== "else-if") continue;
        const expression = ctx.helpers.parseTemplateExpression(prop.exp);
        if (!expression) continue;
        scoped = new Set(scoped);
        for (const { id } of templateExpressionReferences(expression)) scoped.add(id.name);
      }
      const ref = ctx.helpers.getStaticVueAttributeValue(element, "ref");
      if (ref && scoped.size > 0) refs.set(ref, new Set([...(refs.get(ref) ?? []), ...scoped]));
      walk(element, scoped);
    }
  };
  walk(root, new Set());
  return refs;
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
  const property = node.computed ? node.property.value : node.property.name;
  return (
    typeof property === "string" &&
    (/^(getBoundingClientRect|offset(?:Width|Height|Left|Top)|client(?:Width|Height|Left|Top)|scroll(?:Width|Height|Left|Top))$/.test(
      property,
    ) ||
      (node.object.name === "window" && property === "getComputedStyle") ||
      (node.object.name === "document" &&
        /^(querySelector|querySelectorAll|getElementById|getElementsBy.*)$/.test(property)))
  );
}
