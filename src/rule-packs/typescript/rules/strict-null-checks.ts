import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { loadTypeScript } from "../../../core/internal/lazy-parsers.js";

/**
 * Whether the tsconfig that covers this file turns on `strictNullChecks`, through `strict` or
 * directly. Follows relative `extends` only: a configuration Doctor cannot read, such as one from
 * a package, counts as off, because a declared type proves nothing about `undefined` without it.
 */
export function strictNullChecks(ctx: RuleContext): boolean {
  const root = resolve(ctx.project.root);
  let directory = dirname(resolve(root, ctx.file.path));
  for (;;) {
    const config = join(directory, "tsconfig.json");
    if (ctx.fs.stat(config)?.isFile()) return configured(ctx, config, 0) === true;
    const parent = dirname(directory);
    const fromRoot = relative(root, parent);
    if (parent === directory || isAbsolute(fromRoot) || /^\.\.(?:\/|$)/.test(fromRoot))
      return false;
    directory = parent;
  }
}

function configured(ctx: RuleContext, config: string, depth: number): boolean | undefined {
  const key = `typescript:strict-null-checks:${config}`;
  const cached = ctx.cache.get<boolean | null>(key);
  if (cached !== undefined) return cached ?? undefined;
  const value = depth < 8 ? readConfigured(ctx, config, depth) : undefined;
  ctx.cache.set(key, value ?? null);
  return value;
}

function readConfigured(ctx: RuleContext, config: string, depth: number): boolean | undefined {
  const raw = loadTypeScript().readConfigFile(config, (path) => ctx.fs.readText(path));
  if (raw.error || typeof raw.config !== "object" || raw.config === null) return undefined;
  const options: unknown = Reflect.get(raw.config, "compilerOptions");
  if (typeof options === "object" && options !== null) {
    for (const name of ["strictNullChecks", "strict"]) {
      const value: unknown = Reflect.get(options, name);
      if (typeof value === "boolean") return value;
    }
  }
  const extended: unknown = Reflect.get(raw.config, "extends");
  // A later entry overrides an earlier one.
  const parents = (Array.isArray(extended) ? extended : [extended]).toReversed();
  for (const parent of parents) {
    if (typeof parent !== "string") continue;
    if (!parent.startsWith(".")) return undefined;
    const path = resolve(dirname(config), parent);
    const file = ctx.fs.stat(path)?.isFile() ? path : `${path}.json`;
    const value = ctx.fs.stat(file)?.isFile() ? configured(ctx, file, depth + 1) : undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}
