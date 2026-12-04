import type { IdentifierReference, Program, VariableDeclarator } from "oxc-parser";
import type { RuleContext } from "../../../../core/index.js";
import {
  createRule,
  isClientOnlyPath,
  isRuntimeAppFile,
  report,
  walkScriptLocal,
} from "./shared.js";
import {
  calleePath,
  holdsRequestValue,
  moduleNames,
  resolveLexicalBinding,
  staticRequestString,
} from "../../../../core/internal/request-values.js";
import { scriptNodesOfType } from "../../../../core/internal/script-index.js";
import {
  bindingInRange,
  blockRange,
  inRange,
  isRequestTimeWrite,
  moduleScriptRange,
  resolvesToModuleState,
  setupBinding,
  type SourceRange as Range,
} from "./module-scope-state.js";
import { hasOnlyClientCallers } from "./browser-global-callers.js";
import { isSkippedBySsrFlag } from "./execution-evidence.js";
import { owningAppRendersOnServer } from "./file-classification.js";
import {
  isFunctionNode,
  patternNames,
  parentOf,
  setParent,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

const RULE_ID = "nuxt/ssr/no-module-scope-request-state";
const REQUEST_CALLS = new Set([
  "$fetch",
  "fetch",
  "useFetch",
  "useLazyFetch",
  "useAsyncData",
  "useLazyAsyncData",
  "useRequestFetch",
  "useRequestEvent",
  "useRequestHeaders",
  "useRequestHeader",
  "useRequestURL",
  "useCookie",
  "useNuxtApp",
  "useRoute",
  "useRouter",
  "useState",
  "useUserSession",
]);

interface ModuleBinding {
  name: string;
  kind: "variable" | "collection";
  declarator: VariableDeclarator;
}

export const noModuleScopeRequestState = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep request state out of module scope",
    category: "ssr",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/getting-started/state-management#best-practices",
    requires: { script: true, nuxt: true },
  },
  create(ctx) {
    if (!/\b(?:let|var)\b|new\s+(?:Map|Set)\b/.test(ctx.file.text)) return;
    if (!owningAppRendersOnServer(ctx)) return;
    if (isClientOnlyPath(ctx.file.relativePath) || !isRuntimeAppFile(ctx)) return;
    return {
      Program(program) {
        const bindings = moduleBindings(ctx, program);
        if (!bindings.size) return;
        const setup = blockRange(ctx, "scriptSetup");
        const moduleScript = moduleScriptRange(ctx);
        const bindingOf = (identifier: Node) =>
          resolveLexicalBinding(
            identifier,
            (program, name, reference) =>
              (inRange(reference, setup) ? setupBinding(program, name, setup) : null) ??
              (moduleScript ? bindingInRange(program, name, moduleScript) : null),
          );
        const reported = new Set<string>();
        walkScriptLocal(program, (node) => {
          if (node.type !== "Identifier") return;
          const binding = bindings.get(node.name);
          if (!binding || reported.has(binding.name)) return;
          const value = writtenValue(node, binding);
          if (!value || !isRequestTimeWrite(ctx, node, setup)) return;
          if (!resolvesToModuleState(node, program, setup)) return;
          const member = parentOf(node);
          const call = parentOf(member);
          const key =
            binding.kind === "collection" &&
            member?.type === "MemberExpression" &&
            !member.computed &&
            member.property.name === "set" &&
            call?.type === "CallExpression"
              ? call.arguments.at(0)
              : null;
          if (!isRequestScopedValue(value, setup, bindingOf, key)) return;
          if (hasOnlyClientCallers(ctx, node)) return;
          reported.add(binding.name);
          const line = ctx.range(node)?.line;
          report(
            ctx,
            binding.declarator.id,
            RULE_ID,
            "warn",
            "ssr",
            `${binding.name} lives at module scope and request-time code${line ? ` on line ${line}` : ""} stores request data in it. On the server every SSR request shares this module, so concurrent requests read and overwrite each other's value.`,
            "Keep private data in request-local variables or server-only request context. Key non-serializable, non-sensitive state by the Nuxt app with a WeakMap<NuxtApp, ...>. Use useState() or Pinia only for serializable values safe to send to the browser in the hydration payload.",
          );
        });
      },
    };
  },
});

function moduleBindings(ctx: RuleContext, program: Program) {
  const bindings = new Map<string, ModuleBinding>();
  const moduleScript = moduleScriptRange(ctx);
  if (!moduleScript) return bindings;
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    if (statement.start < moduleScript.start || statement.end > moduleScript.end) continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const kind = isCollectionConstruction(declarator.init)
        ? "collection"
        : declaration.kind === "const"
          ? null
          : "variable";
      if (kind) bindings.set(declarator.id.name, { name: declarator.id.name, kind, declarator });
    }
  }
  return bindings;
}

function isCollectionConstruction(init: Node | null) {
  const node = unwrapExpression(init, TYPE_AND_PARENS);
  return (
    node?.type === "NewExpression" &&
    node.callee.type === "Identifier" &&
    (node.callee.name === "Map" || node.callee.name === "Set")
  );
}

function writtenValue(node: Node, binding: ModuleBinding): Node | null {
  const parent = parentOf(node);
  if (parent?.type === "AssignmentExpression" && parent.left === node) return parent.right;
  if (binding.kind === "variable") return null;
  if (parent?.type !== "MemberExpression" || parent.object !== node || parent.computed) return null;
  const call = parentOf(parent);
  if (call?.type !== "CallExpression" || call.callee !== parent) return null;
  const method = parent.property.name;
  if (method === "set") return call.arguments.at(1) ?? null;
  if (method === "add") return call.arguments.at(0) ?? null;
  return null;
}

// Values that only exist for one request: fetched app data, the current store (`this` in a Pinia
// action), Nuxt request composables, and app plugins' `$` helpers. A promise or an awaited result
// is request data only when what it awaits is, so a memoized connection or task queue is not.
type BindingLookup = (node: Node) => Node | null;

function isRequestScopedValue(
  value: Node,
  setup: Range | null,
  bindingOf: BindingLookup,
  key: Node | null | undefined,
): boolean {
  return holdsRequestValue(value, {
    isSource: (node) =>
      node.type === "ThisExpression" ||
      (node.type === "CallExpression" && isRequestScopedCall(node, bindingOf, key)),
    asyncCallBinding: bindingOf,
    isSkippedOperation: isSkippedBySsrFlag,
    // The flow only passes assignments and updates.
    isRequestEffect: (node) => {
      let target = unwrapExpression(
        node.type === "AssignmentExpression"
          ? node.left
          : node.type === "UpdateExpression"
            ? node.argument
            : undefined,
        TYPE_AND_PARENS,
      );
      while (target?.type === "MemberExpression")
        target = unwrapExpression(target.object, TYPE_AND_PARENS);
      return target?.type === "ThisExpression";
    },
    programBinding: (program, name, reference) =>
      inRange(reference, setup) ? setupBinding(program, name, setup) : null,
  });
}

function isRequestScopedCall(
  node: NodeOf<"CallExpression">,
  bindingOf: BindingLookup,
  key: Node | null | undefined,
) {
  const name = calleePath(unwrapExpression(node.callee, TYPE_AND_PARENS));
  if (!name) return false;
  if (name === "fetch" || name === "$fetch") return !fetchesPublicUrl(node, bindingOf, key);
  if (REQUEST_CALLS.has(name)) return true;
  if (/^use[A-Z]\w*Store$/.test(name)) return true;
  if (name.startsWith("$") && !moduleNames(node).has(name)) return true;
  return name.includes(".$");
}

function fetchesPublicUrl(
  node: NodeOf<"CallExpression">,
  bindingOf: BindingLookup,
  key: Node | null | undefined,
) {
  if (node.arguments.length !== 1) return false;
  const url = constValue(node.arguments.at(0), bindingOf);
  const text = staticRequestString(url);
  const absolute = (value: unknown) => typeof value === "string" && /^https?:\/\/[^/]/.test(value);
  if (text !== undefined) return absolute(text);
  if (url?.type !== "TemplateLiteral" || !absolute(url.quasis.at(0)?.value.cooked)) return false;
  if (!key) return false;
  const stableBinding = (expression: Node | null | undefined) => {
    const part = unwrapExpression(expression, TYPE_AND_PARENS);
    if (part?.type !== "Identifier") return null;
    const binding = bindingOf(part);
    if (isConstBinding(binding)) return binding;
    if (binding?.type !== "Identifier") return null;
    const fn = parentOf(binding);
    if (!isFunctionNode(fn) || !fn.params.some((param) => param === binding)) return null;
    for (const write of scriptNodesOfType(
      fn.body,
      "AssignmentExpression",
      "UpdateExpression",
      "ForInStatement",
      "ForOfStatement",
    )) {
      const target = unwrapExpression(
        write.type === "UpdateExpression" ? write.argument : write.left,
        TYPE_AND_PARENS,
      );
      if (
        patternNames(target).includes(binding.name) &&
        bindingOf(probe(binding.name, write)) === binding
      )
        return null;
    }
    return binding;
  };
  const keyValue = constValue(key, bindingOf);
  const keyBindings = [stableBinding(key)];
  if (keyValue?.type === "TemplateLiteral")
    keyBindings.push(...keyValue.expressions.map(stableBinding));
  return url.expressions.every((expression) => {
    const part = unwrapExpression(expression, TYPE_AND_PARENS);
    const callee =
      part.type === "CallExpression" ? unwrapExpression(part.callee, TYPE_AND_PARENS) : undefined;
    const input =
      part.type === "CallExpression" &&
      callee?.type === "Identifier" &&
      callee.name === "encodeURIComponent" &&
      !bindingOf(callee) &&
      part.arguments.length === 1
        ? part.arguments.at(0)
        : part;
    const resolved = stableBinding(input);
    return resolved && keyBindings.includes(resolved);
  });
}

/** An identifier `name` placed at `write`, so it resolves the way a reference there would. */
function probe(name: string, write: Node): IdentifierReference {
  const identifier: IdentifierReference = {
    type: "Identifier",
    name,
    start: write.start,
    end: write.end,
  };
  setParent(identifier, write);
  return identifier;
}

function constValue(
  expression: Node | null | undefined,
  bindingOf: BindingLookup,
): Node | null | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node?.type !== "Identifier") return node;
  const binding = bindingOf(node);
  return isConstBinding(binding) ? unwrapExpression(binding.init, TYPE_AND_PARENS) : node;
}

function isConstBinding(binding: Node | null): binding is VariableDeclarator {
  if (binding?.type !== "VariableDeclarator" || binding.id.type !== "Identifier") return false;
  const declaration = parentOf(binding);
  return declaration?.type === "VariableDeclaration" && declaration.kind === "const";
}
