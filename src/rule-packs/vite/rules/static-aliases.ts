import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, isAbsolute, normalize, resolve } from "pathe";
import type { RuleFileSystem } from "../../../core/index.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { VITE_CONFIG_FILES } from "../../../core/internal/vite-config-file.js";
import { memberPath } from "./shared.js";
import { importBinding, objectProperties, resolveConst, staticConfig } from "./static-config.js";
import {
  unwrapExpression,
  TYPE_PARENS_CHAIN,
  staticString,
  TYPE_AND_PARENS,
  type Node,
} from "../../../core/ast.js";

const PATH_MODULES = new Set(["path", "node:path"]);
const URL_MODULES = new Set(["url", "node:url"]);

export type StaticViteAlias = [find: string | undefined, replacement: string | undefined];

export function readStaticViteAliases(fs: RuleFileSystem, root: string): StaticViteAlias[] {
  const unresolved: StaticViteAlias = [undefined, undefined];
  for (const name of VITE_CONFIG_FILES) {
    const file = resolve(root, name);
    const text = fs.readText(file);
    if (text === undefined) continue;
    const scope = analyzeScript(text, scopeDialect(file));
    if (!scope) return [unresolved];
    const config = staticConfig(scope);
    if (!config) return [unresolved];
    if (!config.has("resolve")) return [];
    const options = objectProperties(scope, config.get("resolve"));
    if (!options) return [unresolved];
    if (!options.has("alias")) return [];
    const node = resolveConst(scope, options.get("alias"));
    if (node?.type === "ArrayExpression")
      return node.elements.map((entry): StaticViteAlias => {
        const fields = objectProperties(scope, entry);
        if (!fields) return unresolved;
        const matcher = staticString(resolveConst(scope, fields.get("find")), TYPE_AND_PARENS);
        return [
          matcher,
          matcher !== undefined && !fields.has("customResolver")
            ? aliasReplacement(scope, fields.get("replacement"), file)
            : undefined,
        ];
      });
    const aliases = objectProperties(scope, node);
    return aliases
      ? [...aliases].map(([alias, replacement]) => [
          alias,
          aliasReplacement(scope, replacement, file),
        ])
      : [unresolved];
  }
  return [];
}

export function matchViteAlias(
  aliases: StaticViteAlias[],
  source: string,
): { path?: string } | undefined {
  for (const [find, replacement] of aliases) {
    if (find === undefined) return {};
    if (source === find || source.startsWith(`${find}/`))
      return { path: replacement && replacement + source.slice(find.length) };
  }
}

function aliasReplacement(
  scope: ScriptScope,
  node: Node | undefined,
  file: string,
): string | undefined {
  const expression = resolveConst(scope, node, true);
  const literal = staticString(expression, TYPE_AND_PARENS);
  if (literal && isAbsolute(literal)) return literal;
  if (expression?.type !== "CallExpression") return;
  const callee = unwrapExpression(expression.callee, TYPE_PARENS_CHAIN);
  const args = expression.arguments;
  const first = unwrapExpression(args.at(0), TYPE_PARENS_CHAIN);
  const binding = importBinding(scope, callee);
  if (
    binding?.imported === "fileURLToPath" &&
    URL_MODULES.has(binding.source) &&
    args.length === 1 &&
    first?.type === "NewExpression" &&
    first.arguments.length === 2 &&
    memberPath(first.arguments[1]) === "import.meta.url"
  ) {
    const constructor = unwrapExpression(first.callee, TYPE_PARENS_CHAIN);
    const imported = importBinding(scope, constructor);
    const url = staticString(resolveConst(scope, first.arguments[0], true), TYPE_AND_PARENS);
    if (
      url !== undefined &&
      ((imported?.imported === "URL" && URL_MODULES.has(imported.source)) ||
        (constructor.type === "Identifier" &&
          constructor.name === "URL" &&
          !scope.references.get(constructor)?.resolved))
    ) {
      try {
        return normalize(fileURLToPath(new URL(url, pathToFileURL(file))));
      } catch {
        return;
      }
    }
  }
  if (
    first?.type !== "Identifier" ||
    first.name !== "__dirname" ||
    scope.references.get(first)?.resolved
  )
    return;
  if (callee.type === "MemberExpression" && memberPath(callee)?.endsWith(".resolve")) {
    const object = unwrapExpression(callee.object, TYPE_PARENS_CHAIN);
    const binding = importBinding(scope, object);
    const init = resolveConst(scope, object, true);
    const call = init?.type === "CallExpression" ? init : undefined;
    const requireCall = unwrapExpression(call?.callee, TYPE_PARENS_CHAIN);
    const source = staticString(call?.arguments.at(0), TYPE_AND_PARENS);
    if (
      !(binding && PATH_MODULES.has(binding.source)) &&
      !(
        requireCall?.type === "Identifier" &&
        requireCall.name === "require" &&
        !scope.references.get(requireCall)?.resolved &&
        source &&
        PATH_MODULES.has(source)
      )
    )
      return;
  } else {
    if (binding?.imported !== "resolve" || !PATH_MODULES.has(binding.source)) return;
  }
  const segments = args
    .slice(1)
    .map((part) => staticString(resolveConst(scope, part, true), TYPE_AND_PARENS));
  return segments.every((part) => typeof part === "string")
    ? resolve(dirname(file), ...segments)
    : undefined;
}
