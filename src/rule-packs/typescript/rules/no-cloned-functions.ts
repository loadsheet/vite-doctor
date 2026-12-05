import { createHash } from "node:crypto";
import { dirname, join, resolve, isAbsolute, relative } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import type { ImportGraphEdge } from "../../../core/file-facts.js";
import { diagnostics } from "../diagnostics.js";
import {
  cloneGroups,
  exportName,
  readFunctionCandidates,
  resolvedSource,
  type FunctionCandidate,
} from "./function-clones.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";

const ruleId = "typescript/strict/no-cloned-functions";

export const noClonedFunctions = createRule({
  meta: {
    id: ruleId,
    title: "Keep one copy of a function",
    description:
      "Report module-level functions whose bodies are equal, whose parameter and return types match, and whose outside names resolve to the same bindings. Opt-in: no Preset turns it on.",
    why: "A copy under another name passes every linter that matches names, and it diverges the first time someone fixes one side. Doctor compares the normalized body, so renamed locals and a renamed function still match, and it checks that every import and module binding the body reads is the same one, so two helpers that close over different registries do not. It names the copy to keep and says whether to import it or move it.",
    recommendedReplacement:
      "Reuse the function the Diagnostic names, preserving initialization order for functions in the same file. When the owner is not exported from an entry the copier's package can import, move the function to a package both can depend on.",
    examples: [
      {
        title: "Import the shared guard",
        language: "ts",
        invalid:
          "// packages/agent/src/git.ts\nconst isGitRecord = (value: unknown): value is Record<string, unknown> =>\n  typeof value === 'object' && value !== null && !Array.isArray(value)",
        valid: "// packages/agent/src/git.ts\nimport { isRecord } from '@acme/internal'",
      },
    ],
    category: "strict",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    execution: "workspace",
    cacheScope: "none",
    requires: { script: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "large",
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    return {
      async onWorkspaceEnd() {
        const root = ctx.project.root;
        const paths = await ctx.inventory.sourcePaths();
        const graph = await ctx.inventory.importGraph();
        const candidates = paths.flatMap((path) => {
          const text = ctx.fs.readText(path);
          return text === undefined
            ? []
            : readFunctionCandidates(path, root, text, graph.importsOf(path));
        });
        const groups = cloneGroups(candidates);
        if (!groups.length) return;
        const files = new Set(paths);
        const packages = new PackageIndex(ctx, files, (from) => graph.importsOf(from));
        for (const group of groups) {
          const owner = chooseOwner(group, packages);
          for (const copy of group) {
            if (copy === owner) continue;
            reportCopy(ctx, copy, owner, packages, group);
          }
        }
      },
    };
  },
});

function chooseOwner(
  group: readonly FunctionCandidate[],
  packages: PackageIndex,
): FunctionCandidate {
  const rank = (candidate: FunctionCandidate) =>
    packages.publicExport(candidate) ? 2 : candidate.exportNames.length ? 1 : 0;
  return group.reduce((best, candidate) => (rank(candidate) > rank(best) ? candidate : best));
}

function reportCopy(
  ctx: RuleContext,
  copy: FunctionCandidate,
  owner: FunctionCandidate,
  packages: PackageIndex,
  group: readonly FunctionCandidate[],
): void {
  const advice = packages.advice(copy, owner);
  const location = (candidate: FunctionCandidate) =>
    ctx.helpers.rangeFromOffsets(
      candidate.file,
      candidate.text,
      candidate.nameStart,
      candidate.nameEnd,
    );
  const ownerRange = location(owner);
  const ownerPlace = `${owner.relativePath}:${ownerRange.line}`;
  const sameFile = group.filter((candidate) => candidate.file === copy.file);
  ctx.report(
    diagnostics.TS0023({
      why: `\`${copy.name}\` is a copy of \`${owner.name}\` in ${ownerPlace}: the bodies, parameter types and return types are equal, and every name they use outside the function resolves to the same binding. When one copy gets a fix, the other keeps the old behavior.`,
      fix: advice.fix,
    }),
    {
      file: copy.file,
      range: location(copy),
      confidence: "heuristic-high",
      fingerprint: createHash("sha256")
        .update(`${ruleId}\0${copy.relativePath}\0${copy.digest}\0${sameFile.indexOf(copy)}`)
        .digest("hex"),
      related: [{ file: owner.file, range: ownerRange, message: `Keep \`${owner.name}\`` }],
      data: {
        name: copy.name,
        keep: { file: owner.relativePath, name: owner.name },
        action: advice.action,
        members: group.map(({ relativePath, start, end }) => ({ file: relativePath, start, end })),
      },
      evidence: [
        {
          kind: "ast",
          file: copy.file,
          range: location(copy),
          summary: `${copy.tokens} tokens, equal to ${owner.name} after renaming its own locals and name.`,
        },
        ...(advice.note ? [{ kind: "manifest" as const, summary: advice.note }] : []),
      ],
    },
  );
}

interface PackageFacts {
  root: string;
  name?: string;
  dependencies: Set<string>;
  entries: Array<{ specifier: string; file: string }>;
}

interface Advice {
  action: "import" | "move" | "reuse" | "consolidate";
  fix: string;
  note?: string;
}

interface PublicExport {
  specifier: string;
  name: string;
}

function runtimeEntry(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const conditions = Object.entries(value).filter(
    ([key]) => key !== "types" && !key.startsWith("types@"),
  );
  if (!conditions.some(([key]) => key === "import" || key === "default")) return;
  const targets = new Set(conditions.map(([, target]) => runtimeEntry(target)));
  return targets.size === 1 ? targets.values().next().value : undefined;
}

/** The owning package of a file, what it depends on, and the source files its entries are. */
class PackageIndex {
  private readonly byDirectory = new Map<string, PackageFacts | undefined>();
  private readonly exposure = new Map<FunctionCandidate, PublicExport | undefined>();

  constructor(
    private readonly ctx: RuleContext,
    private readonly sources: ReadonlySet<string>,
    private readonly importsOf: (file: string) => readonly ImportGraphEdge[],
  ) {}

  packageOf(file: string): PackageFacts | undefined {
    const root = this.ctx.project.root;
    let directory = dirname(file);
    const visited: string[] = [];
    let found: PackageFacts | undefined;
    while (directory.startsWith(root)) {
      if (this.byDirectory.has(directory)) {
        found = this.byDirectory.get(directory);
        break;
      }
      visited.push(directory);
      const manifest = this.ctx.fs.readJson(join(directory, "package.json"));
      if (manifest && typeof manifest === "object") {
        found = this.readPackage(directory, manifest);
        break;
      }
      if (directory === root) break;
      directory = dirname(directory);
    }
    for (const entry of visited) this.byDirectory.set(entry, found);
    return found;
  }

  private readPackage(root: string, manifest: object): PackageFacts {
    const read = (key: string): unknown => Reflect.get(manifest, key);
    const name = typeof read("name") === "string" ? (read("name") as string) : undefined;
    const dependencies = new Set<string>();
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const value = read(field);
      if (value && typeof value === "object") {
        for (const dependency of Object.keys(value)) dependencies.add(dependency);
      }
    }
    const entries: PackageFacts["entries"] = [];
    const add = (subpath: string, target: string | undefined) => {
      if (!name || !target || subpath.includes("*") || target.includes("*") || isAbsolute(target))
        return;
      const file = resolve(root, target);
      if (relative(root, file).startsWith("../") || !this.sources.has(file)) return;
      entries.push({ specifier: subpath === "." ? name : `${name}/${subpath.slice(2)}`, file });
    };
    const exports = read("exports");
    if (exports !== undefined) {
      const keys = exports && typeof exports === "object" ? Object.keys(exports) : [];
      if (keys.some((key) => key.startsWith("."))) {
        if (keys.every((key) => key === "." || key.startsWith("./"))) {
          for (const key of [".", ...keys.filter((key) => key !== ".")]) {
            const target = runtimeEntry(Reflect.get(exports as object, key));
            if (target?.startsWith("./")) add(key, target);
          }
        }
      } else {
        const target = runtimeEntry(exports);
        if (target?.startsWith("./")) add(".", target);
      }
    } else {
      const main = read("main");
      const module = read("module");
      if (typeof main === "string" && (module === undefined || module === main)) add(".", main);
    }
    return { root, name, dependencies, entries };
  }

  publicExport(candidate: FunctionCandidate): PublicExport | undefined {
    if (this.exposure.has(candidate)) return this.exposure.get(candidate);
    const entries = this.packageOf(candidate.file)?.entries ?? [];
    let exposed: PublicExport | undefined;
    for (const { specifier, file } of entries) {
      const name =
        file === candidate.file ? candidate.exportNames[0] : this.reExportName(file, candidate);
      if (name !== undefined) {
        exposed = { specifier, name };
        break;
      }
    }
    this.exposure.set(candidate, exposed);
    return exposed;
  }

  private reExportName(entry: string, candidate: FunctionCandidate): string | undefined {
    if (!candidate.exportNames.length) return;
    const imports = this.importsOf(entry);
    if (
      !imports.some(
        (edge) => edge.kind === "re-export" && !edge.typeOnly && edge.to === candidate.file,
      )
    )
      return;
    const text = this.ctx.fs.readText(entry);
    if (text === undefined) return;
    const scope = analyzeScript(text, scopeDialect(entry, true));
    if (!scope) return;
    for (const statement of scope.ast.body) {
      if (
        statement.type === "ExportAllDeclaration" &&
        !statement.exported &&
        statement.exportKind !== "type" &&
        scope.ast.body.length === 1
      ) {
        if (resolvedSource(imports, "re-export", statement.source.value) === candidate.file)
          return candidate.exportNames.find((name) => name !== "default");
      }
      if (
        statement.type !== "ExportNamedDeclaration" ||
        !statement.source ||
        statement.exportKind === "type"
      )
        continue;
      if (resolvedSource(imports, "re-export", statement.source.value) !== candidate.file) continue;
      for (const specifier of statement.specifiers) {
        if (
          specifier.exportKind !== "type" &&
          candidate.exportNames.includes(exportName(specifier.local))
        )
          return exportName(specifier.exported);
      }
    }
  }

  advice(copy: FunctionCandidate, owner: FunctionCandidate): Advice {
    if (copy.file === owner.file) {
      if (!owner.hoisted && owner.start > copy.start) {
        return {
          action: "consolidate",
          fix: `Initialize \`${owner.name}\` where \`${copy.name}\` is declared before replacing references to \`${copy.name}\`. Preserve the existing exports so the kept binding is available before any eager calls.`,
        };
      }
      return { action: "reuse", fix: `Delete this copy and reuse \`${owner.name}\` in this file.` };
    }
    const from = this.packageOf(copy.file);
    const to = this.packageOf(owner.file);
    if (from?.root === to?.root) {
      const name = owner.exportNames.at(0);
      return {
        action: "import",
        fix:
          name !== undefined
            ? `Delete this copy and ${importAdvice(name)} from ${owner.relativePath}, which is in the same package.`
            : `Export \`${owner.name}\` from ${owner.relativePath}, delete this copy, and import \`${owner.name}\` from there. Both files are in the same package.`,
      };
    }
    const move = (note: string): Advice => ({
      action: "move",
      fix: `Move \`${owner.name}\` to a package both ${copy.relativePath} and ${owner.relativePath} can depend on, then import it in both places. ${note}`,
      note,
    });
    if (!to?.name || !from?.dependencies.has(to.name))
      return move(
        `The package of ${copy.relativePath} does not declare ${to?.name ?? "the owner's package"} as a dependency.`,
      );
    const exposed = this.publicExport(owner);
    if (!exposed) return move(`${to.name} does not export \`${owner.name}\` from a package entry.`);
    if (!this.sameRuntime(from.root, to.root))
      return move(
        `${to.name} and the package of ${copy.relativePath} do not run in one proven runtime.`,
      );
    return {
      action: "import",
      fix: `Delete this copy and ${importAdvice(exposed.name)} from "${exposed.specifier}", an entry of a package this package already depends on.`,
    };
  }

  private sameRuntime(from: string, to: string): boolean {
    const packages = this.ctx.project.workspacePackages;
    const root = this.ctx.project.root;
    const find = (directory: string) =>
      packages?.find((item) => resolve(root, item.root) === directory);
    const left = find(from);
    const right = find(to);
    if (!left || !right) return false;
    const key = (item: NonNullable<typeof left>) =>
      JSON.stringify([item.framework, [...(item.declaredRuntimes ?? [])].sort()]);
    return key(left) === key(right);
  }
}

function importAdvice(name: string): string {
  return name === "default" ? "use the default import" : `import \`${name}\``;
}
