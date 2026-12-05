import { dirname, resolve } from "pathe";
import type { RuleContext } from "../../../core/index.js";
import { loadTypeScript } from "../../../core/internal/lazy-parsers.js";
import { parseTypeConfig } from "../../../core/internal/typescript-config.js";
import { isInsideOrSame } from "../../../core/project-paths.js";

type TypeProject = { strict: boolean; files: Set<string>; references: string[] };

/** Use declared types only when known projects covering this file agree on strict null checks. */
export function strictNullChecks(ctx: RuleContext): boolean {
  const root = resolve(ctx.project.root);
  const file = resolve(root, ctx.file.path);
  const visited = new Set<string>();
  let covered = false;
  function check(config: string): boolean {
    if (visited.has(config)) return true;
    visited.add(config);
    const project = readProject(ctx, config);
    if (!project) return false;
    if (project.files.has(file)) {
      if (!project.strict) return false;
      covered = true;
    }
    return project.references.every(check);
  }
  for (
    let directory = dirname(file);
    isInsideOrSame(directory, root);
    directory = dirname(directory)
  ) {
    if (!ctx.fs.glob("tsconfig*.json", { cwd: directory }).every(check)) return false;
    if (directory === root || directory === dirname(directory)) break;
  }
  return covered;
}

function readProject(ctx: RuleContext, config: string): TypeProject | null {
  const key = `typescript:strict-null-checks:${config}`;
  const cached = ctx.cache.get<TypeProject | null>(key);
  if (cached !== undefined) return cached;
  const ts = loadTypeScript();
  const parsed = parseTypeConfig(ts, config, ctx.fs);
  const project =
    parsed && parsed.errors.every((error) => error.code === 18003)
      ? {
          strict: (parsed.options.strictNullChecks ?? parsed.options.strict) === true,
          files: new Set(parsed.fileNames.map((file) => resolve(file))),
          references: (parsed.projectReferences ?? []).map((reference) =>
            resolve(ts.resolveProjectReferencePath(reference)),
          ),
        }
      : null;
  ctx.cache.set(key, project);
  return project;
}
