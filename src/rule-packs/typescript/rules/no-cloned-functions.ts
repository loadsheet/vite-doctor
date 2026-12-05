import { createHash } from "node:crypto";
import { dirname, join, resolve } from "pathe";
import { createRule, type RuleContext } from "../../../core/index.js";
import { invalidRuleOptions } from "../../../core/internal-diagnostic-handles.js";
import { diagnostics } from "../diagnostics.js";
import {
  cloneGroups,
  readFunctionCandidates,
  resolveSource,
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
      "Delete the copy and import the one the Diagnostic names. When the owner is not exported from an entry the copier's package can import, move the function to a package both can depend on.",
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
  validateOptions: readOptions,
  create(ctx) {
    const { canonical } = readOptions(ctx.options);
    return {
      async onWorkspaceEnd() {
        const root = ctx.project.root;
        const paths = await ctx.inventory.sourcePaths();
        const candidates = paths.flatMap((path) => {
          const text = ctx.fs.readText(path);
          return text === undefined ? [] : readFunctionCandidates(path, root, text);
        });
        const groups = cloneGroups(candidates);
        if (!groups.length) return;
        const graph = await ctx.inventory.importGraph();
        const files = new Set(paths);
        const packages = new PackageIndex(ctx, files, (from) => graph.importsOf(from));
        for (const group of groups) {
          const named = canonical.find((entry) =>
            group.some((candidate) => isCanonical(entry, candidate)),
          );
          const owner = named
            ? group.find((candidate) => isCanonical(named, candidate))!
            : chooseOwner(group, packages);
          for (const copy of group) {
            if (copy === owner) continue;
            reportCopy(ctx, copy, owner, packages, group, named?.import);
          }
        }
      },
    };
  },
});

function isCanonical(entry: CanonicalHelper, candidate: FunctionCandidate): boolean {
  return entry.name === candidate.name && entry.file === candidate.relativePath;
}

function chooseOwner(
  group: readonly FunctionCandidate[],
  packages: PackageIndex,
): FunctionCandidate {
  const rank = (candidate: FunctionCandidate) =>
    packages.exposes(candidate) ? 2 : candidate.exported ? 1 : 0;
  return group.reduce((best, candidate) => (rank(candidate) > rank(best) ? candidate : best));
}

interface CanonicalHelper {
  name: string;
  /** Project-relative path of the file that defines it. */
  file: string;
  /** What the copies import it from, when that is not the package name or a relative path. */
  import?: string;
}

interface Options {
  canonical: CanonicalHelper[];
}

function readOptions(options: unknown): Options {
  if (options === undefined) return { canonical: [] };
  const invalid = invalidRuleOptions(ruleId);
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw invalid("options must be an object with `canonical`");
  const { canonical = [], ...unknown } = options as Record<string, unknown>;
  const extra = Object.keys(unknown);
  if (extra.length) throw invalid(`unknown option ${extra.map((key) => `\`${key}\``).join(", ")}`);
  if (!Array.isArray(canonical)) throw invalid("`canonical` must be an array");
  return {
    canonical: canonical.map((entry: unknown, index) => {
      const where = `canonical[${index}]`;
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        throw invalid(`\`${where}\` must be an object with \`name\` and \`file\``);
      const { name, file, import: source, ...rest } = entry as Record<string, unknown>;
      const keys = Object.keys(rest);
      if (keys.length)
        throw invalid(
          `\`${where}\` has unknown option ${keys.map((key) => `\`${key}\``).join(", ")}`,
        );
      if (typeof name !== "string" || !name)
        throw invalid(`\`${where}.name\` must be a function name`);
      if (typeof file !== "string" || !file || file.startsWith("/") || file.startsWith(".."))
        throw invalid(`\`${where}.file\` must be a path relative to the project root`);
      if (source !== undefined && (typeof source !== "string" || !source))
        throw invalid(`\`${where}.import\` must be a module specifier`);
      return { name, file: file.replace(/^\.\//, ""), import: source };
    }),
  };
}

function reportCopy(
  ctx: RuleContext,
  copy: FunctionCandidate,
  owner: FunctionCandidate,
  packages: PackageIndex,
  group: readonly FunctionCandidate[],
  importFrom: string | undefined,
): void {
  const advice = packages.advice(copy, owner, importFrom);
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
  entries: string[];
}

interface Advice {
  action: "import" | "move";
  fix: string;
  note?: string;
}

/** The owning package of a file, what it depends on, and the source files its entries are. */
class PackageIndex {
  private readonly byDirectory = new Map<string, PackageFacts | undefined>();
  private readonly exposure = new Map<FunctionCandidate, boolean>();

  constructor(
    private readonly ctx: RuleContext,
    private readonly sources: ReadonlySet<string>,
    private readonly importsOf: (file: string) => readonly { kind: string; to?: string }[],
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
    const entries: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === "string") entries.push(...this.entrySources(root, value));
      else if (value && typeof value === "object") Object.values(value).forEach(visit);
    };
    visit(read("exports"));
    visit(read("main"));
    visit(read("module"));
    return { root, name, dependencies, entries: [...new Set(entries)] };
  }

  // Builds usually live in `dist`, so an entry also counts as the source file that builds it.
  private entrySources(root: string, target: string): string[] {
    if (!target.startsWith(".")) return [];
    const path = resolve(root, target);
    const stem = path.replace(/\.[cm]?[jt]sx?$/, "");
    const mapped = stem
      .replace(`${root}/dist/`, `${root}/src/`)
      .replace(`${root}/dist`, `${root}/src`);
    return [path, stem, mapped].flatMap((base) =>
      [
        base,
        ...["ts", "mts", "tsx", "js", "mjs"].map((extension) => `${base}.${extension}`),
      ].filter((candidate) => this.sources.has(candidate)),
    );
  }

  /** Whether a package entry exports the function, directly or through one re-export. */
  exposes(candidate: FunctionCandidate): boolean {
    const cached = this.exposure.get(candidate);
    if (cached !== undefined) return cached;
    const entries = this.packageOf(candidate.file)?.entries ?? [];
    const exposed =
      (candidate.exported && entries.includes(candidate.file)) ||
      entries.some((entry) => this.reExports(entry, candidate));
    this.exposure.set(candidate, exposed);
    return exposed;
  }

  private reExports(entry: string, candidate: FunctionCandidate): boolean {
    if (
      !this.importsOf(entry).some((edge) => edge.kind === "re-export" && edge.to === candidate.file)
    )
      return false;
    const text = this.ctx.fs.readText(entry);
    if (text === undefined) return false;
    const scope = analyzeScript(text, scopeDialect(entry, true));
    if (!scope) return false;
    return scope.ast.body.some((statement) => {
      if (statement.type === "ExportAllDeclaration") {
        return (
          !statement.exported &&
          this.resolves(entry, statement.source.value, candidate.file) &&
          candidate.exported
        );
      }
      if (statement.type !== "ExportNamedDeclaration" || !statement.source) return false;
      return (
        this.resolves(entry, statement.source.value, candidate.file) &&
        statement.specifiers.some(
          (specifier) =>
            specifier.local.type === "Identifier" && specifier.local.name === candidate.name,
        )
      );
    });
  }

  private resolves(entry: string, source: string, file: string): boolean {
    return (
      source.startsWith(".") &&
      resolveSource(source, entry) === file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "")
    );
  }

  /** `importFrom` is the specifier the project configured for the owner, if it named one. */
  advice(copy: FunctionCandidate, owner: FunctionCandidate, importFrom?: string): Advice {
    const from = this.packageOf(copy.file);
    const to = this.packageOf(owner.file);
    if (from?.root === to?.root) {
      const place = importFrom ? `"${importFrom}"` : owner.relativePath;
      return {
        action: "import",
        fix: owner.exported
          ? `Delete this copy and import \`${owner.name}\` from ${place}, which is in the same package.`
          : `Export \`${owner.name}\` from ${owner.relativePath}, delete this copy, and import \`${owner.name}\` from ${place}. Both files are in the same package.`,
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
    if (!this.exposes(owner))
      return move(`${to.name} does not export \`${owner.name}\` from a package entry.`);
    if (!this.sameRuntime(from.root, to.root))
      return move(
        `${to.name} and the package of ${copy.relativePath} do not run in one proven runtime.`,
      );
    return {
      action: "import",
      fix: `Delete this copy and import \`${owner.name}\` from "${importFrom ?? to.name}", which exports it from an entry this package already depends on.`,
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
