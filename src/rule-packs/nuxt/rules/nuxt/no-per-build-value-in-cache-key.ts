import type { CallExpression, NewExpression, ObjectExpression, Program } from "oxc-parser";
import { diagnostics } from "../../diagnostics.js";
import {
  ENVIRONMENT_OVERRIDE_KEYS,
  FUNCTION_TYPES,
  type TopLevelBinding,
  buildCacheSource,
  declaredNames,
  exportedConfigObject,
  isCallee,
  isNonReference,
  objectExpression,
  topLevelBindings,
  walkWhileLoading,
} from "./nuxt-config-ast.js";
import { createRule, isNewDate } from "./shared.js";
import {
  isFunctionNode,
  literalValueOf,
  parentOf,
  type Node,
  moduleExportName,
  propertyName,
  unwrapExpression,
  TYPE_AND_PARENS,
} from "../../../../core/ast.js";

const RULE_ID = "nuxt/config/no-per-build-value-in-cache-key";
// The top-level keys Nuxt drops before it hashes each local layer's config into the
// experimental.buildCache key. Everything else is hashed as written, $production and $env too.
const UNHASHED_KEYS = new Set([
  "buildId",
  "serverDir",
  "nitro",
  "devServer",
  "runtimeConfig",
  "logLevel",
  "devServerHandlers",
  "devtools",
]);
const PER_RUN_CALLS = new Set([
  "Date.now",
  "Math.random",
  "performance.now",
  "crypto.randomUUID",
  "globalThis.crypto.randomUUID",
]);
type Bindings = ReadonlyMap<string, TopLevelBinding>;
/** A call or `new Date()` that gives a new value on every run. */
type PerRunSource = CallExpression | NewExpression;

const CRYPTO_MODULES = new Set(["crypto", "node:crypto"]);
// A Date read through one of these still changes on every build. Calendar getters such as
// getFullYear() change daily at most, so the cache still hits between them.
const PER_RUN_DATE_METHODS = new Set([
  "toISOString",
  "toJSON",
  "getTime",
  "valueOf",
  "toString",
  "toUTCString",
  "toLocaleString",
  "toLocaleTimeString",
  "getSeconds",
  "getMilliseconds",
  "getUTCSeconds",
  "getUTCMilliseconds",
]);

export const noPerBuildValueInCacheKey = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep per-build values out of the Nuxt build cache key",
    category: "performance",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/going-further/experimental-features#buildcache",
    requires: { script: true, nuxt: true },
    prefilter: { names: ["Date", "Math", "performance", "randomUUID"] },
  },
  create(ctx) {
    if (!/(^|\/)nuxt\.config\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    return {
      Program(program) {
        const bindings = topLevelBindings(program);
        const config = exportedConfigObject(program, bindings);
        if (!config) return;
        const enabledBy = buildCacheSource(
          ctx.project.nuxt?.productionBuildCache,
          config,
          bindings,
        );
        if (!enabledBy) return;
        const findPerRun = perRunResolver(bindings, perRunMatcher(program, bindings));

        for (const { path, value } of hashedValues(config, bindings)) {
          const source = findPerRun(value);
          if (!source) continue;
          const option = path.join(".");
          ctx.report(
            diagnostics.NUXT0091({
              why: `${option} gets a new value from ${describe(source)} every time nuxt.config loads. experimental.buildCache hashes this config into its cache key, so every build computes a new key and the cached client and server bundles are never restored.`,
              fix: fixFor(path),
            }),
            {
              ruleId: RULE_ID,
              severity: ctx.severity,
              category: "performance",
              file: ctx.file.path,
              range: ctx.range(value),
              confidence: "proven",
              evidence: [
                enabledBy === "manifest"
                  ? {
                      kind: "manifest",
                      summary: "The resolved Nuxt config enables experimental.buildCache.",
                    }
                  : { kind: "ast", summary: "nuxt.config sets experimental.buildCache to true." },
                {
                  kind: "ast",
                  summary: `${option} reads ${describe(source)} while nuxt.config loads.`,
                },
              ],
            },
          );
        }
      },
    };
  },
});

function* hashedValues(
  node: ObjectExpression,
  bindings: Bindings,
  parents: string[] = [],
): Generator<{ path: string[]; value: Node }> {
  for (const property of node.properties) {
    if (property.type === "SpreadElement") {
      const spread = objectExpression(property.argument, bindings);
      if (spread) yield* hashedValues(spread, bindings, parents);
      continue;
    }
    const key = propertyName(property);
    if (!key || (parents.length === 0 && UNHASHED_KEYS.has(key))) continue;
    yield* hashedValue(property.value, bindings, [...parents, key]);
  }
}

function* hashedValue(
  node: Node | null,
  bindings: Bindings,
  path: string[],
): Generator<{ path: string[]; value: Node }> {
  const value = unwrapExpression(node, TYPE_AND_PARENS);
  // Nuxt hashes a function by its source text, so a value it computes when called is not hashed.
  if (!node || !value || FUNCTION_TYPES.has(value.type)) return;
  if (value.type === "ObjectExpression") {
    yield* hashedValues(value, bindings, path);
  } else if (value.type === "ArrayExpression") {
    for (const element of value.elements) {
      if (element?.type !== "SpreadElement") yield* hashedValue(element, bindings, path);
      else if (element.argument.type === "Identifier") {
        const spread = unwrapExpression(bindings.get(element.argument.name), TYPE_AND_PARENS);
        if (spread?.type === "ArrayExpression") yield* hashedValue(spread, bindings, path);
      }
    }
  } else {
    yield { path, value: node };
  }
}

type PerRunMatcher = (node: Node, shadowed: Set<string>) => node is PerRunSource;

function perRunMatcher(program: Program, bindings: Bindings): PerRunMatcher {
  const imports = importedNames(program);
  const randomUUIDNames = new Set(
    [...imports]
      .filter(([, entry]) => CRYPTO_MODULES.has(entry.source) && entry.imported === "randomUUID")
      .map(([local]) => local),
  );
  const isGlobal = (name: string, shadowed: Set<string>) => {
    if (shadowed.has(name) || bindings.has(name)) return false;
    const imported = imports.get(name);
    return !imported || (name === "crypto" && CRYPTO_MODULES.has(imported.source));
  };

  return (node, shadowed): node is PerRunSource => {
    if (isNewDate(node)) return isGlobal("Date", shadowed) && isPerRunDateUse(node);
    if (node.type !== "CallExpression") return false;
    const callee = unwrapExpression(node.callee, TYPE_AND_PARENS);
    if (callee.type === "Identifier") {
      return randomUUIDNames.has(callee.name) && !shadowed.has(callee.name);
    }
    const name = memberChain(callee);
    return Boolean(name && PER_RUN_CALLS.has(name) && isGlobal(name.split(".")[0], shadowed));
  };
}

function isPerRunDateUse(date: Node): boolean {
  const member = parentOf(date);
  if (member?.type !== "MemberExpression" || member.object !== date) return true;
  const method = member.computed ? null : member.property.name;
  if (!method || !PER_RUN_DATE_METHODS.has(method)) return false;
  // Only ISO strings have a known calendar prefix; other formats may start with time.
  if (method !== "toISOString" && method !== "toJSON") return true;
  const call = parentOf(member);
  const next = call?.type === "CallExpression" ? parentOf(call) : null;
  if (next?.type !== "MemberExpression" || next.object !== call || next.computed) return true;
  const truncation = parentOf(next);
  if (truncation?.type !== "CallExpression" || truncation.callee !== next) return true;
  const args = truncation.arguments;
  if (["slice", "substring", "substr"].includes(next.property.name)) {
    const end = literalValueOf(args.at(1));
    // Starting at zero makes the end index and length equivalent for these methods.
    return !(
      args.length === 2 &&
      literalValueOf(args.at(0)) === 0 &&
      typeof end === "number" &&
      Number.isInteger(end) &&
      end >= 0 &&
      end <= 10
    );
  }
  if (next.property.name === "split" && args.length === 1 && literalValueOf(args.at(0)) === "T") {
    const index = parentOf(truncation);
    return !(
      index?.type === "MemberExpression" &&
      index.object === truncation &&
      index.computed &&
      index.property.type === "Literal" &&
      index.property.value === 0
    );
  }
  return true;
}

function memberChain(node: Node | null): string | null {
  if (node?.type === "Identifier") return node.name;
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const object = memberChain(unwrapExpression(node.object, TYPE_AND_PARENS));
  return object && node.property.type === "Identifier" ? `${object}.${node.property.name}` : null;
}

function importedNames(program: Program): Map<string, { source: string; imported: string }> {
  const names = new Map<string, { source: string; imported: string }>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      const imported =
        specifier.type === "ImportSpecifier" ? moduleExportName(specifier.imported) : "*";
      names.set(specifier.local.name, { source: statement.source.value, imported });
    }
  }
  return names;
}

function perRunResolver(bindings: Bindings, isPerRun: PerRunMatcher) {
  const resolved = new Map<string, PerRunSource | null>();
  const resolving = new Set<string>();

  const find = (root: Node | undefined): PerRunSource | null => {
    let found: PerRunSource | null = null;
    const shadowed = isFunctionNode(root) ? declaredNames(root) : new Set<string>();
    walkWhileLoading(root, (node) => {
      if (found) return;
      if (isPerRun(node, shadowed)) {
        found = node;
        return;
      }
      if (node.type !== "Identifier" || !bindings.has(node.name) || isNonReference(node)) return;
      if (shadowed.has(node.name)) return;
      // A function passed as a value runs later, so only a call made while config loads counts.
      if (
        isFunctionNode(unwrapExpression(bindings.get(node.name), TYPE_AND_PARENS)) &&
        !isCallee(node)
      )
        return;
      found = bindingSource(node.name);
    });
    return found;
  };

  const bindingSource = (name: string): PerRunSource | null => {
    const cached = resolved.get(name);
    if (cached !== undefined) return cached;
    if (resolving.has(name)) return null;
    resolving.add(name);
    const source = find(bindings.get(name));
    resolving.delete(name);
    resolved.set(name, source);
    return source;
  };

  return find;
}

function describe(source: PerRunSource): string {
  if (source.type === "NewExpression") return "new Date()";
  return `${memberChain(unwrapExpression(source.callee, TYPE_AND_PARENS)) ?? "randomUUID"}()`;
}

function fixFor(path: string[]): string {
  const [root, ...rest] = path;
  if (root === "appConfig") {
    return `Move it to runtimeConfig.public.${rest.join(".")} and read it with useRuntimeConfig().public instead of useAppConfig(). Nuxt leaves the top-level runtimeConfig out of the cache key.`;
  }
  const blockAt = path.findIndex((key) => UNHASHED_KEYS.has(key));
  if ((ENVIRONMENT_OVERRIDE_KEYS.has(root) || root === "$env") && blockAt > 0) {
    return `Move it to the top-level ${path[blockAt]} block. Nuxt drops only the top-level ${path[blockAt]} from the cache key, so ${path.slice(0, blockAt + 1).join(".")} is still hashed.`;
  }
  return "Put the value in runtimeConfig (runtimeConfig.public for client code) and read it with useRuntimeConfig(), or replace it with a value that only changes with the source, such as the package version.";
}
