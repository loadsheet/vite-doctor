import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import type ts from "typescript";
import type { RuleContext } from "../../../core/index.js";
import { loadTypeScript, loadVueCompilerSfc } from "../../../core/internal/lazy-parsers.js";

interface TypeProject {
  config: string;
  references: string[];
  files: Set<string>;
  declarations: string[];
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
  while (true) {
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
  const readFile = (file: string) => ctx.fs.readText(file);
  const fileExists = (file: string) => ctx.fs.stat(file)?.isFile() ?? false;
  const directoryExists = (dir: string) => ctx.fs.stat(dir)?.isDirectory() ?? false;
  const realpath = (file: string) => ctx.fs.realpath(file) ?? file;
  const entries = (dir: string) => {
    const files: string[] = [];
    const directories: string[] = [];
    for (const entry of ctx.fs.readDir(dir) ?? []) {
      const stat = entry.isSymbolicLink() ? ctx.fs.stat(join(dir, entry.name)) : entry;
      if (stat?.isFile()) files.push(entry.name);
      else if (stat?.isDirectory()) directories.push(entry.name);
    }
    return { files, directories };
  };
  const typeScript = ts as typeof ts & {
    matchFiles(
      path: string,
      extensions: readonly string[],
      excludes: readonly string[] | undefined,
      includes: readonly string[] | undefined,
      caseSensitive: boolean,
      currentDirectory: string,
      depth: number | undefined,
      getEntries: typeof entries,
      realpath: (path: string) => string,
    ): string[];
  };
  const raw = ts.readConfigFile(config, readFile);
  if (raw.error) return null;
  const parsed = ts.parseJsonConfigFileContent(
    raw.config,
    {
      readDirectory: (path, extensions, excludes, includes, depth) =>
        typeScript.matchFiles(
          path,
          extensions,
          excludes,
          includes,
          true,
          directory,
          depth,
          entries,
          realpath,
        ),
      readFile,
      fileExists,
      useCaseSensitiveFileNames: true,
    },
    directory,
    undefined,
    config,
    undefined,
    [{ extension: ".vue", isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
  );
  const options = { ...parsed.options, noEmit: true, noLib: true, allowNonTsExtensions: true };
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
    getSourceFile(file, target) {
      const text = readFile(file);
      if (text === undefined) return undefined;
      if (!file.endsWith(".vue")) return ts.createSourceFile(file, text, target);
      const { descriptor } = loadVueCompilerSfc().parse(text, { filename: file });
      const blocks = [descriptor.script, descriptor.scriptSetup];
      const script = blocks.map((block) => block?.content).join("\n");
      const jsx = blocks.some((block) => block?.lang === "tsx" || block?.lang === "jsx");
      return ts.createSourceFile(
        file,
        script,
        target,
        false,
        jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
    },
  };
  const program = ts.createProgram(parsed.fileNames, options, host);
  const sources = program.getSourceFiles();
  return {
    config,
    references: (parsed.projectReferences ?? []).map((reference) =>
      ts.resolveProjectReferencePath(reference),
    ),
    files: new Set(sources.map(({ fileName }) => resolve(fileName))),
    declarations: sources
      .filter(({ isDeclarationFile }) => isDeclarationFile)
      .map(({ fileName }) => fileName),
  };
}
