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

export function readStaticViteAliases(fs: RuleFileSystem, root: string): Array<[string, string]> {
  for (const name of VITE_CONFIG_FILES) {
    const file = resolve(root, name);
    const text = fs.readText(file);
    if (text === undefined) continue;
    const scope = analyzeScript(text, scopeDialect(file));
    if (!scope) return [];
    const config = staticConfig(scope);
    const options = objectProperties(scope, config?.get("resolve"));
    return [...(objectProperties(scope, options?.get("alias")) ?? [])].flatMap(([alias, node]) => {
      const replacement = aliasReplacement(scope, node, root);
      return replacement ? [[alias, replacement]] : [];
    });
  }
  return [];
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
