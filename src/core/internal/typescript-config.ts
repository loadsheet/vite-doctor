import { dirname, join } from "pathe";
import type ts from "typescript";
import type { RuleFileSystem } from "../primitives.js";

export function directoryEntries(fs: RuleFileSystem, directory: string) {
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of fs.readDir(directory) ?? []) {
    const stat = entry.isSymbolicLink() ? fs.stat(join(directory, entry.name)) : entry;
    if (stat?.isFile()) files.push(entry.name);
    else if (stat?.isDirectory()) directories.push(entry.name);
  }
  return { files, directories };
}

export function parseTypeConfig(
  typescript: typeof ts,
  config: string,
  fs: RuleFileSystem,
): ts.ParsedCommandLine | null {
  const directory = dirname(config);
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
  const readFile = (file: string) => fs.readText(file);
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
          (dir) => directoryEntries(fs, dir),
          (file) => fs.realpath(file) ?? file,
        ),
      readFile,
      fileExists: (file) => fs.stat(file)?.isFile() ?? false,
      useCaseSensitiveFileNames: true,
    },
    directory,
    undefined,
    config,
    undefined,
    [{ extension: ".vue", isMixedContent: true, scriptKind: typescript.ScriptKind.Deferred }],
  );
}
