import {
  FUNCTION_TYPES,
  declaredNames,
  exportedConfigObject,
  isCallee,
  isNonReference,
  objectExpression,
  propertyName,
  topLevelBindings,
  unwrap,
  walkWhileLoading,
} from "./nuxt-config-ast.js";
import { type AnyNode, createRule } from "./shared.js";
import { diagnostics } from "../../diagnostics.js";

const RULE_ID = "nuxt/config/no-runtime-env-in-build-options";
const RUNTIME_ENV_PREFIXES = ["NUXT_", "NITRO_"];
const NON_BUILD_OPTIONS = new Set([
  "runtimeConfig",
  "nitro.runtimeConfig",
  "devServer",
  "nitro.devProxy",
  "vite.server",
]);

interface EnvReads {
  names: Set<string>;
  /** The value also depends on a build-time source Doctor cannot rule out. */
  opaque: boolean;
}

type RuntimeEnvKeys = Record<"nuxt" | "nitro", Map<string, string>>;
type RuntimeEnvScopes = Map<string | undefined, RuntimeEnvKeys>;

export const noRuntimeEnvInBuildOptions = createRule({
  meta: {
    id: RULE_ID,
    title: "Do not freeze runtime config environment variables into build options",
    category: "runtime-config",
    severity: "warn",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://nuxt.com/docs/4.x/guide/going-further/runtime-config#environment-variables",
    requires: { script: true, nuxt: true },
    prefilter: { names: ["runtimeConfig"] },
  },
  create(ctx) {
    if (!/(^|\/)nuxt\.config\.[cm]?[jt]s$/.test(ctx.file.relativePath)) return;
    return {
      Program(program: AnyNode) {
        const bindings = topLevelBindings(program);
        // A local `process` is not Node's global, so its `env` reads prove nothing.
        if (bindings.has("process") || importsLocalProcess(program)) return;
        const config = exportedConfigObject(program, bindings);
        if (!config) return;
        const runtimeEnvScopes = collectRuntimeEnvScopes(config, bindings);
        if (!runtimeEnvScopes.size) return;
        const readsFor = envReadsResolver(bindings);

        for (const { path: optionPath, value } of buildOptionValues(config, bindings)) {
          const reads = readsFor(value);
          if (reads.opaque || !reads.names.size) continue;
          const names = [...reads.names];
          if (!names.every(isRuntimeEnvName)) continue;
          const normalized = configPath(optionPath);
          const environment = configEnvironment(optionPath);
          const bindingIndex = wranglerVarsLength(normalized);
          const runtimeBinding = bindingIndex ? normalized[bindingIndex] : undefined;
          const overridden = names
            .filter((name) => name !== runtimeBinding)
            .map((name) => ({ name, key: runtimeConfigKey(name, runtimeEnvScopes, environment) }))
            .find((entry): entry is { name: string; key: string } => Boolean(entry.key));
          if (!overridden) continue;
          const path = optionPath.join(".");
          ctx.report(
            diagnostics.NUXT0090({
              why: `${path} reads ${overridden.name} when nuxt.config loads, so the build keeps its build-time value. At runtime ${overridden.name} overrides runtimeConfig.${overridden.key}, but not ${path}, and a deployment that sets it only at runtime gets the stale value.`,
              fix: `Read runtimeConfig.${overridden.key} with useRuntimeConfig() where the value is used, or pass ${overridden.name} to the build when ${path} must be fixed at build time.`,
            }),
            {
              ruleId: RULE_ID,
              severity: ctx.severity,
              category: "runtime-config",
              file: ctx.file.path,
              range: ctx.range(value),
            },
          );
        }
      },
    };
  },
});

function importsLocalProcess(program: AnyNode): boolean {
  return (program.body ?? []).some((statement: AnyNode) => {
    if (statement.type !== "ImportDeclaration") return false;
    const source = statement.source?.value;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.local?.name !== "process") continue;
      if (!["process", "node:process"].includes(source)) return true;
      if (specifier.type !== "ImportDefaultSpecifier") return true;
    }
    return false;
  });
}

function collectRuntimeEnvScopes(
  config: AnyNode,
  bindings: Map<string, AnyNode>,
): RuntimeEnvScopes {
  const scopes: RuntimeEnvScopes = new Map();
  const collectScope = (node: AnyNode, environment: string | undefined) => {
    const keys = scopes.get(environment) ?? { nuxt: new Map(), nitro: new Map() };
    collectRuntimeConfigKeys(node, bindings, keys, "nuxt");
    if (keys.nuxt.size || keys.nitro.size) scopes.set(environment, keys);
  };
  collectScope(config, undefined);
  for (const property of config.properties ?? []) {
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    if (!key || (!isDirectOverride(key) && key !== "$env")) continue;
    const value = objectExpression(property.value, bindings);
    if (!value) continue;
    if (key === "$env") {
      for (const entry of value.properties ?? []) {
        if (entry.type !== "Property") continue;
        const environment = propertyName(entry);
        if (environment) collectScope(objectExpression(entry.value, bindings), environment);
      }
    } else {
      collectScope(value, key.slice(1));
    }
  }
  return scopes;
}

function collectRuntimeConfigKeys(
  node: AnyNode,
  bindings: Map<string, AnyNode>,
  keys: RuntimeEnvKeys,
  owner: keyof RuntimeEnvKeys,
) {
  for (const property of node?.properties ?? []) {
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    const value = objectExpression(property.value, bindings);
    if (!key || !value) continue;
    if (key === "runtimeConfig") {
      collectDeclaredKeys(value, [], bindings, keys[owner]);
    } else if (key === "nitro" && owner === "nuxt") {
      collectRuntimeConfigKeys(value, bindings, keys, "nitro");
    }
  }
}

function collectDeclaredKeys(
  node: AnyNode,
  parents: string[],
  bindings: Map<string, AnyNode>,
  keys: Map<string, string>,
) {
  for (const property of node.properties ?? []) {
    if (property.type === "SpreadElement") {
      const spread = objectExpression(property.argument, bindings);
      if (spread) collectDeclaredKeys(spread, parents, bindings, keys);
      continue;
    }
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    if (!key) continue;
    const path = [...parents, key];
    keys.set(envKey(path), path.join("."));
    const nested = objectExpression(property.value, bindings);
    if (nested) collectDeclaredKeys(nested, path, bindings, keys);
  }
}

function* buildOptionValues(
  node: AnyNode,
  bindings: Map<string, AnyNode>,
  parents: string[] = [],
): Generator<{ path: string[]; value: AnyNode }> {
  for (const property of node.properties ?? []) {
    if (property.type === "SpreadElement") {
      const spread = objectExpression(property.argument, bindings);
      if (spread) yield* buildOptionValues(spread, bindings, parents);
      continue;
    }
    if (property.type !== "Property") continue;
    const key = propertyName(property);
    if (!key) continue;
    const path = [...parents, key];
    const normalized = configPath(path);
    if (NON_BUILD_OPTIONS.has(normalized.join("."))) continue;
    const vars =
      wranglerVarsLength(normalized) === normalized.length && normalized.length > 0
        ? objectExpression(property.value, bindings)
        : null;
    yield* buildOptionValue(vars ?? property.value, bindings, path);
  }
}

function isDirectOverride(key: string): boolean {
  return key.startsWith("$") && key.length > 1 && key !== "$env";
}

function configPath(path: string[]): string[] {
  const root = path[0];
  const start = root === "$env" ? 2 : root && isDirectOverride(root) ? 1 : 0;
  return start ? path.slice(start) : path;
}

function configEnvironment(path: string[]): string | undefined {
  const root = path[0];
  if (root === "$env") return path[1];
  if (root && isDirectOverride(root)) return root.slice(1);
  return undefined;
}

function wranglerVarsLength(path: string[]): number {
  if (path[0] !== "nitro" || path[1] !== "cloudflare" || path[2] !== "wrangler") return 0;
  if (path[3] === "vars") return 4;
  if (path[3] === "env" && path[5] === "vars") return 6;
  return 0;
}

function* buildOptionValue(
  node: AnyNode,
  bindings: Map<string, AnyNode>,
  path: string[],
): Generator<{ path: string[]; value: AnyNode }> {
  const value = unwrap(node);
  if (!value || FUNCTION_TYPES.has(value.type)) return;
  const condition = value.type === "ConditionalExpression" ? unwrap(value.test) : null;
  if (condition?.type === "Literal" && typeof condition.value === "boolean") {
    yield* buildOptionValue(condition.value ? value.consequent : value.alternate, bindings, path);
    return;
  }
  if (value.type === "ObjectExpression") {
    yield* buildOptionValues(value, bindings, path);
  } else if (value.type === "ArrayExpression") {
    for (const element of value.elements ?? []) {
      if (element?.type !== "SpreadElement") yield* buildOptionValue(element, bindings, path);
      else {
        const argument = unwrap(element.argument);
        const spread =
          argument?.type === "Identifier" ? unwrap(bindings.get(argument.name)) : argument;
        if (spread?.type === "ArrayExpression" || spread?.type === "ConditionalExpression")
          yield* buildOptionValue(spread, bindings, path);
      }
    }
  } else {
    yield { path, value: node };
  }
}

function envReadsResolver(bindings: Map<string, AnyNode>) {
  const resolved = new Map<string, EnvReads>();
  const resolving = new Set<string>();

  const readsFor = (root: AnyNode): EnvReads => {
    const reads: EnvReads = { names: new Set(), opaque: false };
    const shadowed = FUNCTION_TYPES.has(root?.type) ? declaredNames(root) : new Set<string>();
    walkWhileLoading(root, (node) => {
      if (isProcessEnv(node)) {
        const name = envMemberName(node.__doctorParent, node);
        if (name) reads.names.add(name);
        else reads.opaque = true;
        return;
      }
      if (node.type !== "Identifier" || !bindings.has(node.name) || isNonReference(node)) return;
      if (shadowed.has(node.name)) return;
      // A function passed as a value reads the environment when it runs, not when config loads.
      if (FUNCTION_TYPES.has(unwrap(bindings.get(node.name))?.type) && !isCallee(node)) return;
      const bound = bindingReads(node.name);
      for (const name of bound.names) reads.names.add(name);
      reads.opaque ||= bound.opaque;
    });
    return reads;
  };

  const bindingReads = (name: string): EnvReads => {
    const cached = resolved.get(name);
    if (cached) return cached;
    if (resolving.has(name)) return { names: new Set(), opaque: false };
    resolving.add(name);
    const reads = readsFor(bindings.get(name));
    resolving.delete(name);
    resolved.set(name, reads);
    return reads;
  };

  return readsFor;
}

function isProcessEnv(node: AnyNode): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object?.type === "Identifier" &&
    node.object.name === "process" &&
    node.property?.name === "env"
  );
}

function envMemberName(parent: AnyNode, env: AnyNode): string | null {
  if (parent?.type !== "MemberExpression" || parent.object !== env) return null;
  if (!parent.computed && parent.property?.type === "Identifier") return parent.property.name;
  const property = parent.property;
  if (property?.type === "Literal" && typeof property.value === "string") return property.value;
  if (property?.type === "TemplateLiteral" && property.expressions.length === 0) {
    return property.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function runtimeConfigKey(
  name: string,
  scopes: RuntimeEnvScopes,
  environment: string | undefined,
): string | undefined {
  const owner = name.startsWith("NUXT_") ? "nuxt" : name.startsWith("NITRO_") ? "nitro" : null;
  if (!owner) return undefined;
  const env = name.slice(owner.length + 1);
  const baseKey = scopes.get(undefined)?.[owner].get(env);
  if (environment !== undefined) return scopes.get(environment)?.[owner].get(env) ?? baseKey;
  if (baseKey) return baseKey;
  for (const keys of scopes.values()) {
    const key = keys[owner].get(env);
    if (key) return key;
  }
  return undefined;
}

function isRuntimeEnvName(name: string): boolean {
  return RUNTIME_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

// Nitro maps runtimeConfig paths to env names with scule: snakeCase(path.join("_")).toUpperCase().
function envKey(path: string[]): string {
  return splitByCase(path.join("_")).join("_").toUpperCase();
}

// A port of scule's splitByCase, so acronym and digit boundaries match Nitro exactly.
function splitByCase(value: string): string[] {
  const parts: string[] = [];
  let buffer = "";
  let previousUpper: boolean | undefined;
  let previousSplitter: boolean | undefined;
  for (const char of value) {
    if (["-", "_", "/", "."].includes(char)) {
      parts.push(buffer);
      buffer = "";
      previousUpper = undefined;
      continue;
    }
    const isUpper = /\d/.test(char) ? undefined : char !== char.toLowerCase();
    if (previousSplitter === false) {
      if (previousUpper === false && isUpper === true) {
        parts.push(buffer);
        buffer = char;
        previousUpper = isUpper;
        continue;
      }
      if (previousUpper === true && isUpper === false && buffer.length > 1) {
        parts.push(buffer.slice(0, -1));
        buffer = buffer.at(-1) + char;
        previousUpper = isUpper;
        continue;
      }
    }
    buffer += char;
    previousUpper = isUpper;
    previousSplitter = false;
  }
  parts.push(buffer);
  return parts;
}
