import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import type ts from "typescript";
import type { RuleContext } from "../../../core/index.js";
import { loadTypeScript, loadVueCompilerSfc } from "../../../core/internal/lazy-parsers.js";
import { matchViteAlias, readStaticViteAliases, type StaticViteAlias } from "./static-aliases.js";

interface TypeProject {
  config: string;
  references: string[];
  files: Set<string>;
  declarations: string[];
  incomplete: boolean;
}

export function envTypeProjects(ctx: RuleContext): TypeProject[] {
  const root = resolve(ctx.project.root);
  const file = resolve(root, ctx.file.path);
  let directory = dirname(file);
  const visited = new Set<string>();
  const containingProjects = (config: string): TypeProject[] => {
    if (visited.has(config)) return [];
    visited.add(config);
    const project = readTypeProject(ctx, config);
    if (!project) return [];
    const referenced = project.references.flatMap(containingProjects);
    return project.files.has(file) ? [project, ...referenced] : referenced;
  };
  for (;;) {
    const projects = containingProjects(join(directory, "tsconfig.json"));
    if (projects.length) return projects;
    const appProjects = containingProjects(join(directory, "tsconfig.app.json"));
    if (appProjects.length) return appProjects;
    if (directory === root) return [];
    const parent = dirname(directory);
    const fromRoot = relative(root, parent);
    if (parent === directory || isAbsolute(fromRoot) || /^\.\.(?:\/|$)/.test(fromRoot)) return [];
    directory = parent;
  }
}

function readTypeProject(ctx: RuleContext, config: string): TypeProject | null {
  const key = `vite:env-type-project:${config}`;
  const cached = ctx.cache.get<TypeProject | null>(key);
  if (cached !== undefined) return cached;
  const project = loadTypeProject(ctx, config);
  ctx.cache.set(key, project);
  return project;
}

function loadTypeProject(ctx: RuleContext, config: string): TypeProject | null {
  if (!ctx.fs.stat(config)?.isFile()) return null;
  const ts = loadTypeScript();
  const directory = dirname(config);
  const reads = typeFiles(ctx);
  const { readFile, fileExists, directoryExists, realpath, entries } = reads;
  const parsed = parseTypeConfig(ts, config, reads);
  if (!parsed) return null;
  const options = { ...parsed.options, noEmit: true, noLib: true, allowNonTsExtensions: true };
  const vueFiles = new Map<string, string>();
  const scriptSources = new Map<string, string>();
  const vueAliasTargets = new Set<string>();
  let incomplete = false;
  const resolutionHost: ts.ModuleResolutionHost = {
    readFile,
    directoryExists,
    realpath,
    fileExists(file) {
      if (fileExists(file)) return true;
      if (!file.endsWith(".d.vue.ts")) return false;
      const vueFile = `${file.slice(0, -".d.vue.ts".length)}.vue`;
      if (!fileExists(vueFile)) return false;
      vueFiles.set(file, vueFile);
      return true;
    },
  };
  const resolutionCache = ts.createModuleResolutionCache(directory, (file) => file, options);
  const aliasCacheKey = `vite:env-type-project:aliases:${ctx.project.root}`;
  const resolveViteVueAlias = (specifier: string) => {
    let aliases = ctx.cache.get<StaticViteAlias[]>(aliasCacheKey);
    if (!aliases) {
      aliases = readStaticViteAliases(ctx.fs, ctx.project.root);
      ctx.cache.set(aliasCacheKey, aliases);
    }
    const path = matchViteAlias(aliases, specifier)?.path;
    if (path?.endsWith(".vue")) return resolve(path);
  };
  const host: ts.CompilerHost = {
    readFile,
    fileExists,
    directoryExists,
    realpath,
    getDirectories: (dir) => entries(dir).directories,
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (file) => file,
    getNewLine: () => "\n",
    getCurrentDirectory: () => directory,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    writeFile: () => {},
    resolveModuleNameLiterals(literals, containingFile, redirectedReference, options, source) {
      return literals.map((literal) => {
        const result = ts.resolveModuleName(
          literal.text,
          containingFile,
          options,
          resolutionHost,
          resolutionCache,
          redirectedReference,
          ts.getModeForUsageLocation(source, literal, options),
        );
        const resolved = result.resolvedModule;
        if (!resolved) {
          if (literal.text.endsWith(".vue")) {
            const vueFile = resolveViteVueAlias(literal.text);
            if (vueFile) vueAliasTargets.add(vueFile);
            else incomplete = true;
          } else if (scriptSources.get(containingFile) === literal.text) {
            incomplete = true;
          }
          return result;
        }
        const vueFile = vueFiles.get(resolved.resolvedFileName);
        if (!vueFile) return result;
        return {
          ...result,
          resolvedModule: { ...resolved, resolvedFileName: vueFile, extension: ts.Extension.Ts },
        };
      });
    },
    getSourceFile(file, target) {
      const text = readFile(file);
      if (text === undefined) return undefined;
      if (!file.endsWith(".vue")) return ts.createSourceFile(file, text, target);
      return vueSourceFile(ts, file, text, target, scriptSources);
    },
  };
  const program = ts.createProgram(parsed.fileNames, options, host);
  const sources = program.getSourceFiles();
  const files = new Set(sources.map(({ fileName }) => resolve(fileName)));
  for (const target of vueAliasTargets) {
    if (!files.has(target)) incomplete = true;
  }
  return {
    config,
    references: (parsed.projectReferences ?? []).map((reference) =>
      ts.resolveProjectReferencePath(reference),
    ),
    files,
    incomplete,
    declarations: sources
      .filter(({ isDeclarationFile }) => isDeclarationFile)
      .map(({ fileName }) => fileName),
  };
}

function directoryEntries(ctx: RuleContext, dir: string) {
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of ctx.fs.readDir(dir) ?? []) {
    const stat = entry.isSymbolicLink() ? ctx.fs.stat(join(dir, entry.name)) : entry;
    if (stat?.isFile()) files.push(entry.name);
    else if (stat?.isDirectory()) directories.push(entry.name);
  }
  return { files, directories };
}

/** The file system reads a TypeScript host makes, answered from `ctx.fs`. */
function typeFiles(ctx: RuleContext) {
  return {
    readFile: (file: string) => ctx.fs.readText(file),
    fileExists: (file: string) => ctx.fs.stat(file)?.isFile() ?? false,
    directoryExists: (dir: string) => ctx.fs.stat(dir)?.isDirectory() ?? false,
    realpath: (file: string) => ctx.fs.realpath(file) ?? file,
    entries: (dir: string) => directoryEntries(ctx, dir),
  };
}

function parseTypeConfig(
  typescript: typeof ts,
  config: string,
  files: ReturnType<typeof typeFiles>,
): ts.ParsedCommandLine | null {
  const directory = dirname(config);
  const { readFile } = files;
  // `matchFiles` is TypeScript's internal directory walker; the public API does not expose it.
  const internal = typescript as typeof ts & {
    matchFiles(
      path: string,
      extensions: readonly string[],
      excludes: readonly string[] | undefined,
      includes: readonly string[] | undefined,
      caseSensitive: boolean,
      currentDirectory: string,
      depth: number | undefined,
      getEntries: (dir: string) => { files: string[]; directories: string[] },
      realpath: (path: string) => string,
    ): string[];
  };
  const raw = typescript.readConfigFile(config, readFile);
  if (raw.error) return null;
  return typescript.parseJsonConfigFileContent(
    raw.config,
    {
      readDirectory: (path, extensions, excludes, includes, depth) =>
        internal.matchFiles(
          path,
          extensions,
          excludes,
          includes,
          true,
          directory,
          depth,
          files.entries,
          files.realpath,
        ),
      readFile,
      fileExists: files.fileExists,
      useCaseSensitiveFileNames: true,
    },
    directory,
    undefined,
    config,
    undefined,
    [{ extension: ".vue", isMixedContent: true, scriptKind: typescript.ScriptKind.Deferred }],
  );
}

/** The script blocks of a Vue SFC as one TypeScript source, so its imports and types resolve. */
function vueSourceFile(
  typescript: typeof ts,
  file: string,
  text: string,
  target: ts.ScriptTarget | ts.CreateSourceFileOptions,
  scriptSources: Map<string, string>,
): ts.SourceFile {
  const { descriptor } = loadVueCompilerSfc().parse(text, { filename: file });
  const blocks = [descriptor.script, descriptor.scriptSetup];
  const script = blocks.flatMap((block) => (block ? [block.content] : []));
  const src = descriptor.script?.src;
  if (src) {
    const specifier = src.replace(/(?<!\.d)\.ts$/, ".js").replace(/\.tsx$/, ".jsx");
    scriptSources.set(file, specifier);
    script.push(`import ${JSON.stringify(specifier)};`);
  }
  const generic = descriptor.scriptSetup?.attrs.generic;
  if (typeof generic === "string" && generic)
    script.push(`type __DoctorSfcGeneric<${generic}> = never;`);
  const jsx = blocks.some((block) => block?.lang === "tsx" || block?.lang === "jsx");
  return typescript.createSourceFile(
    file,
    script.join("\n"),
    target,
    false,
    jsx ? typescript.ScriptKind.TSX : typescript.ScriptKind.TS,
  );
}
