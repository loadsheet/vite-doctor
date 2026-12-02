import { isAbsolute, resolve } from "pathe";
import type { RuleFileSystem } from "../../../core/index.js";
import {
  analyzeScript,
  scopeDialect,
  type ScriptScope,
} from "../../../core/internal/script-scope.js";
import { VITE_CONFIG_FILES } from "../../../core/internal/vite-config-file.js";
import { memberPath, staticString, type AnyNode } from "./shared.js";
import {
  importBinding,
  objectProperties,
  resolveConst,
  staticConfig,
  unwrap,
} from "./static-config.js";

const PATH_MODULES = new Set(["path", "node:path"]);

export type StaticViteAlias = [find: string | null, replacement: string | undefined];

export function readStaticViteAliases(fs: RuleFileSystem, root: string): StaticViteAlias[] {
  const unresolved: StaticViteAlias = [null, undefined];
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
      return node.elements.map((entry: AnyNode): StaticViteAlias => {
        const fields = objectProperties(scope, entry);
        if (!fields) return unresolved;
        const matcher = staticString(resolveConst(scope, fields.get("find"))) ?? null;
        return [
          matcher,
          matcher !== null && !fields.has("customResolver")
            ? aliasReplacement(scope, fields.get("replacement"), root)
            : undefined,
        ];
      });
    const aliases = objectProperties(scope, node);
    return aliases
      ? [...aliases].map(([alias, replacement]) => [
          alias,
          aliasReplacement(scope, replacement, root),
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
    if (find === null) return {};
    if (source === find || source.startsWith(`${find}/`))
      return { path: replacement && replacement + source.slice(find.length) };
  }
}

function aliasReplacement(scope: ScriptScope, node: AnyNode, root: string): string | undefined {
  const expression = resolveConst(scope, node, true);
  const literal = staticString(expression);
  if (literal && isAbsolute(literal)) return literal;
  if (expression?.type !== "CallExpression") return;
  const callee = unwrap(expression.callee);
  const args: AnyNode[] = expression.arguments;
  const first = unwrap(args[0]);
  if (
    first?.type !== "Identifier" ||
    first.name !== "__dirname" ||
    scope.references.get(first)?.resolved
  )
    return;
  if (callee?.type === "MemberExpression" && memberPath(callee)?.endsWith(".resolve")) {
    const object = unwrap(callee.object);
    const binding = importBinding(scope, object);
    const init = resolveConst(scope, object, true);
    const requireCall = unwrap(init?.callee);
    const source = staticString(init?.arguments?.[0]);
    if (
      !(binding && PATH_MODULES.has(binding.source)) &&
      !(
        init?.type === "CallExpression" &&
        requireCall?.type === "Identifier" &&
        requireCall.name === "require" &&
        !scope.references.get(requireCall)?.resolved &&
        source &&
        PATH_MODULES.has(source)
      )
    )
      return;
  } else {
    const binding = importBinding(scope, callee);
    if (binding?.imported !== "resolve" || !PATH_MODULES.has(binding.source)) return;
  }
  const segments = args.slice(1).map((part) => staticString(resolveConst(scope, part, true)));
  return segments.every((part) => typeof part === "string")
    ? resolve(root, ...segments)
    : undefined;
}
