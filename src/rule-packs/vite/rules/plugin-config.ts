import { createRule, type RuleContext } from "../../../core/index.js";
import { diagnostics } from "../../../diagnostics.js";
import { isFunction, isIdentifierNamed, isViteConfigFile } from "./shared.js";
import {
  isNode,
  parentOf,
  unwrapExpression,
  TYPE_PARENS_CHAIN_AWAIT,
  memberName,
  propertyName,
  propertyKeyOrIndex,
  staticString,
  TYPE_AND_PARENS,
  type FunctionNode,
  type Node,
} from "../../../core/ast.js";

const configParamIndex: Record<string, number> = { config: 0, configEnvironment: 1 };
const viteModules =
  /^(?:vite|vite-plus|vitest|rollup|rolldown|unplugin|@nuxt\/kit)(?:\/|$)|^@vitejs\//;
const viteRequire =
  /\brequire\s*\(\s*["'`](?:(?:vite|vite-plus|vitest|rollup|rolldown|unplugin|@nuxt\/kit)(?:\/[^"'`]*)?|@vitejs\/[^"'`]+)["'`]/;
// `name`, `apply`, `load`, and `transform` also appear on unrelated objects, so they only mark a
// plugin in files that import Vite tooling.
const genericPluginKeys = new Set(["name", "apply", "load", "transform"]);
const pluginKeys = new Set([
  "enforce",
  "configEnvironment",
  "configResolved",
  "configureServer",
  "configurePreviewServer",
  "transformIndexHtml",
  "handleHotUpdate",
  "hotUpdate",
  "resolveId",
  "buildStart",
  "buildEnd",
  "generateBundle",
  "writeBundle",
  "closeBundle",
]);

export const noConfigHookArrayEcho = createRule({
  meta: {
    id: "vite/plugin/no-config-hook-array-echo",
    title: "Return only new array entries from Vite config hooks",
    category: "plugins",
    severity: "warn",
    confidence: "heuristic-high",
    docsUrl: "https://vite.dev/guide/api-plugin.html#config",
    requires: { script: true },
    prefilter: { names: ["config", "configEnvironment"] },
  },
  create(ctx) {
    let viteCode = isViteConfigFile(ctx.file.relativePath);
    return {
      Program(program) {
        viteCode ||= program.body.some(
          (statement) =>
            statement.type === "ImportDeclaration" &&
            viteModules.test(String(statement.source.value)),
        );
        viteCode ||= viteRequire.test(stripComments(ctx.file.text));
      },
      Property(node) {
        const hook = propertyName(node, TYPE_AND_PARENS);
        if (hook === undefined || !(hook in configParamIndex) || node.computed) return;
        if (!isPluginObject(parentOf(node), viteCode)) return;
        const fn = hookFunction(node.value);
        if (!fn) return;
        const param = fn.params.at(configParamIndex[hook]);
        if (param?.type !== "Identifier") return;
        for (const echo of findEchoes(fn, param.name)) report(ctx, hook, echo);
      },
    };
  },
});

interface Echo {
  node: Node;
  path: string;
}

function report(ctx: RuleContext, hook: string, echo: Echo) {
  ctx.report(
    diagnostics.VITE0026({
      why: `Vite merges the ${hook} hook result into the current config and concatenates arrays, so returning the incoming ${echo.path} entries adds each of them a second time.`,
      fix: `Return only the entries this plugin adds to ${echo.path}, or mutate the incoming config in place and return nothing for that field.`,
    }),
    { file: ctx.file.path, range: ctx.range(echo.node) },
  );
}

function findEchoes(fn: FunctionNode, param: string): Echo[] {
  const locals = new Map<string, Node>();
  // A name declared twice, as in a shadowing block, or reassigned is not traced.
  const declared = new Set<string>();
  const reassigned = new Set<string>();
  const assignments: Array<{ target: string; path: string[]; value: Node }> = [];
  const returns: Node[] = [];
  if (!fn.body) return [];
  if (fn.body.type !== "BlockStatement") returns.push(fn.body);
  else
    walkOwnBody(fn.body, (node) => {
      if (node.type === "ReturnStatement" && node.argument) returns.push(node.argument);
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
        if (declared.has(node.id.name)) locals.delete(node.id.name);
        else if (node.init) locals.set(node.id.name, node.init);
        declared.add(node.id.name);
      }
      if (node.type === "AssignmentExpression" && node.left.type === "Identifier")
        reassigned.add(node.left.name);
      if (node.type === "AssignmentExpression" && node.operator === "=") {
        const target = memberKeys(node.left);
        if (target && target.keys.length > 0)
          assignments.push({ target: target.root, path: target.keys, value: node.right });
      }
    });
  if (reassigned.has(param)) return [];
  for (const name of reassigned) locals.delete(name);

  const echoes: Echo[] = [];
  const seen = new Set<Node>();
  const incomingPath = (input: Node, resolving = new Set<string>()): string[] | null => {
    const node = unwrapFallback(input);
    if (node.type === "Identifier" && node.name !== param) {
      const local = locals.get(node.name);
      if (!local || resolving.has(node.name)) return null;
      resolving.add(node.name);
      return incomingPath(local, resolving);
    }
    const member = memberKeys(node);
    return member?.root === param && member.keys.length > 0 ? member.keys : null;
  };
  const isPath = (input: Node, path: string[]) => {
    const keys = incomingPath(input);
    return keys !== null && keys.join(".") === path.join(".");
  };
  const arrayEchoes = (input: Node | undefined, path: string[]): Node[] => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (node?.type === "ArrayExpression")
      return node.elements.flatMap((element) =>
        element?.type === "SpreadElement"
          ? isPath(element.argument, path)
            ? [element]
            : arrayEchoes(element.argument, path)
          : [],
      );
    if (node?.type === "NewExpression" && node.callee.type === "Identifier")
      return node.callee.name === "Set" ? arrayEchoes(node.arguments.at(0), path) : [];
    if (node?.type !== "CallExpression") return [];
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN_AWAIT);
    if (callee.type !== "MemberExpression") return [];
    const method = memberName(callee, TYPE_AND_PARENS);
    if (
      method === "from" &&
      isIdentifierNamed(unwrapExpression(callee.object, TYPE_PARENS_CHAIN_AWAIT), "Array")
    )
      return arrayEchoes(node.arguments.at(0), path);
    if (
      method === "concat" &&
      [callee.object, ...node.arguments].some((item) => isPath(item, path))
    )
      return [node];
    return [];
  };
  const helperEchoes = (input: Node, path: string[]): Node[] => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (node.type !== "CallExpression") return [];
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN_AWAIT);
    if (callee.type !== "Identifier") return [];
    const helper = localFunction(fn, callee.name);
    if (!helper) return [];
    return node.arguments.some(
      (argument, index) => isPath(argument, path) && helperEchoesParam(helper, index),
    )
      ? [node]
      : [];
  };
  const visitValue = (input: Node, path: string[]) => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (seen.has(node)) return;
    seen.add(node);
    if (node.type === "Identifier") {
      // Vite only merges a result that is not the incoming config object itself.
      if (node.name === param) return;
      const local = locals.get(node.name);
      if (local) visitValue(local, path);
      for (const assignment of assignments)
        if (assignment.target === node.name)
          visitValue(assignment.value, [...path, ...assignment.path]);
      return;
    }
    if (node.type === "ConditionalExpression") {
      visitValue(node.consequent, path);
      visitValue(node.alternate, path);
      return;
    }
    if (node.type === "ObjectExpression") {
      for (const property of node.properties) {
        if (property.type === "SpreadElement") {
          const spread = unwrapExpression(property.argument, TYPE_PARENS_CHAIN_AWAIT);
          if (
            spread.type === "ObjectExpression" ||
            spread.type === "ConditionalExpression" ||
            spread.type === "Identifier"
          )
            visitValue(property.argument, path);
          continue;
        }
        const key = propertyKeyOrIndex(property.key, property.computed, TYPE_AND_PARENS);
        if (key === undefined || property.kind !== "init") continue;
        visitValue(property.value, [...path, key]);
      }
      return;
    }
    if (path.length === 0) return;
    for (const echo of [...arrayEchoes(node, path), ...helperEchoes(node, path)])
      echoes.push({ node: echo, path: path.join(".") });
  };
  for (const value of returns) visitValue(value, []);
  return echoes;
}

function helperEchoesParam(helper: FunctionNode, index: number): boolean {
  const param = helper.params.at(index);
  if (param?.type !== "Identifier" || !helper.body) return false;
  const returns: Node[] = [];
  const written: string[] = [];
  if (helper.body.type !== "BlockStatement") returns.push(helper.body);
  else
    walkOwnBody(helper.body, (node) => {
      if (node.type === "ReturnStatement" && node.argument) returns.push(node.argument);
      const target =
        node.type === "AssignmentExpression"
          ? node.left
          : node.type === "VariableDeclarator"
            ? node.id
            : undefined;
      if (target?.type === "Identifier") written.push(target.name);
    });
  if (written.includes(param.name)) return false;
  const spreadsParam = (input: Node | undefined): boolean => {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (node?.type === "ConditionalExpression")
      return spreadsParam(node.consequent) || spreadsParam(node.alternate);
    if (node?.type === "NewExpression" && node.callee.type === "Identifier")
      return node.callee.name === "Set" && spreadsParam(node.arguments.at(0));
    if (node?.type === "CallExpression") {
      const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN_AWAIT);
      if (callee.type !== "MemberExpression") return false;
      if (
        memberName(callee, TYPE_AND_PARENS) === "from" &&
        isIdentifierNamed(unwrapExpression(callee.object, TYPE_PARENS_CHAIN_AWAIT), "Array")
      )
        return spreadsParam(node.arguments.at(0));
      return (
        memberName(callee, TYPE_AND_PARENS) === "concat" &&
        [callee.object, ...node.arguments].some(isParam)
      );
    }
    if (node?.type !== "ArrayExpression") return false;
    return node.elements.some(
      (element) =>
        element?.type === "SpreadElement" &&
        (isParam(element.argument) || spreadsParam(element.argument)),
    );
  };
  const isParam = (input: Node) => {
    const node = unwrapFallback(input);
    return node.type === "Identifier" && node.name === param.name;
  };
  return returns.some(spreadsParam);
}

// The only same-file function with this name; an ambiguous name is not followed.
function localFunction(from: Node, name: string): FunctionNode | undefined {
  let program = from;
  for (let parent = parentOf(program); parent; parent = parentOf(parent)) program = parent;
  const found: Array<Node | null> = [];
  walkOwnBody(program, (node) => {
    if (node.type === "FunctionDeclaration" && node.id?.name === name) found.push(node);
    if (
      node.type === "ImportDeclaration" &&
      node.specifiers.some((specifier) => specifier.local.name === name)
    )
      found.push(node);
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === name
    )
      found.push(unwrapExpression(node.init, TYPE_PARENS_CHAIN_AWAIT));
  });
  const helper = found.at(0);
  return found.length === 1 && isFunction(helper) ? helper : undefined;
}

function isPluginObject(node: Node | undefined, viteCode: boolean): boolean {
  if (node?.type !== "ObjectExpression") return false;
  const properties = node.properties;
  const nameProperty = properties.find(
    (property) => propertyName(property, TYPE_AND_PARENS) === "name",
  );
  const name =
    nameProperty?.type === "Property"
      ? staticString(nameProperty.value, TYPE_AND_PARENS)
      : undefined;
  const keys = new Set(
    properties
      .map((property) => propertyName(property, TYPE_AND_PARENS))
      .filter((key) => key !== undefined),
  );
  return properties.some((property) => {
    const key = propertyName(property, TYPE_AND_PARENS);
    return (
      key !== undefined &&
      (pluginKeys.has(key) ||
        (viteCode && genericPluginKeys.has(key)) ||
        ((keys.has("config") || keys.has("configEnvironment")) &&
          keys.has("name") &&
          (keys.has("transform") ||
            [...genericPluginKeys].filter((candidate) => keys.has(candidate)).length >= 2) &&
          /plugin/i.test(name ?? "")))
    );
  });
}

function hookFunction(input: Node): FunctionNode | undefined {
  const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return node;
  if (node.type !== "ObjectExpression") return undefined;
  const handler = node.properties.find(
    (property) => propertyName(property, TYPE_AND_PARENS) === "handler",
  );
  const value = unwrapExpression(
    handler?.type === "Property" ? handler.value : undefined,
    TYPE_PARENS_CHAIN_AWAIT,
  );
  return value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression"
    ? value
    : undefined;
}

function memberKeys(input: Node): { root: string; keys: string[] } | null {
  const keys: string[] = [];
  let node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
  while (node.type === "MemberExpression") {
    const key = propertyKeyOrIndex(node.property, node.computed, TYPE_AND_PARENS);
    if (key === undefined) return null;
    keys.unshift(key);
    node = unwrapExpression(node.object, TYPE_PARENS_CHAIN_AWAIT);
  }
  return node.type === "Identifier" ? { root: node.name, keys } : null;
}

function unwrapFallback(input: Node): Node {
  let node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
  while (node.type === "LogicalExpression" && (node.operator === "??" || node.operator === "||"))
    node = unwrapExpression(node.left, TYPE_PARENS_CHAIN_AWAIT);
  return node;
}

function walkOwnBody(root: Node, visit: (node: Node) => void): void {
  walkOwn(root, visit, root);
}

function walkOwn(node: unknown, visit: (node: Node) => void, root: Node): void {
  if (Array.isArray(node)) {
    for (const child of node) walkOwn(child, visit, root);
    return;
  }
  if (!isNode(node)) return;
  if (node !== root && root.type !== "Program" && isFunction(node)) return;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (key !== "__doctorParent") walkOwn(child, visit, root);
  }
}

function stripComments(source: string) {
  let result = "";
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (state === "line") {
      if (char === "\n") {
        state = "code";
        result += char;
      } else result += " ";
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        result += "  ";
        index++;
        state = "code";
      } else result += char === "\n" ? "\n" : " ";
      continue;
    }
    if (state !== "code") {
      result += char;
      if (char === "\\" && index + 1 < source.length) {
        result += next;
        index++;
      } else if (
        (state === "single" && char === "'") ||
        (state === "double" && char === '"') ||
        (state === "template" && char === "`")
      )
        state = "code";
      continue;
    }
    if (char === "/" && next === "/") {
      result += "  ";
      index++;
      state = "line";
    } else if (char === "/" && next === "*") {
      result += "  ";
      index++;
      state = "block";
    } else {
      result += char;
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
    }
  }
  return result;
}
