import { parseSync, type Program } from "oxc-parser";
import picomatch from "picomatch";
import { basename, dirname, relative, resolve } from "pathe";
import type { ProjectInfo, RuleContext } from "../../../core/index.js";
import { patternNames } from "../../../core/internal/script-index.js";
import { diagnostics } from "../diagnostics.js";
import { type AnyNode, createRule, walkScriptLocal } from "./shared.js";
import {
  type NitroServerFile,
  nitroServerDirs,
  nitroServerFile,
  readStaticConfigOptions,
  runtimeMajor,
  staticOptionValue,
} from "./server-layout.js";

const RULE_ID = "nitro/structure/prefer-server-utils";
const SCANNED_SERVER_DIRS = new Set(["api", "routes", "middleware", "plugins", "tasks"]);
// Directories with their own Nitro meaning, or conventional homes for non-helper modules.
const NON_HELPER_DIRS = new Set([
  ...SCANNED_SERVER_DIRS,
  "utils",
  "assets",
  "public",
  "modules",
  "db",
  "database",
  "migrations",
  "types",
  "emails",
  "templates",
]);
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const RESOLVE_EXTENSIONS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".tsx", ".jsx"];

export const preferServerUtils = createRule({
  meta: {
    id: RULE_ID,
    title: "Keep Nitro server helpers in server/utils",
    category: "imports",
    severity: "info",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    diagnosticCodes: ["NITRO0021", "NITRO0022"],
    docsUrl: "https://nuxt.com/docs/4.x/guide/directory-structure/server#server-utilities",
    requires: { script: true, nitro: true },
  },
  create(ctx) {
    const serverFile = nitroServerFile(ctx, ctx.file.path);
    if (!serverFile || !SCANNED_SERVER_DIRS.has(serverFile.dir)) return;
    if (!SCRIPT_FILE.test(ctx.file.path) || !serverAutoImportsEnabled(ctx)) return;
    return {
      ImportDeclaration(node: AnyNode) {
        const names = valueNames(node);
        if (!names.length) return;
        const target = resolveImport(ctx, String(node.source?.value ?? ""));
        if (!target) return;
        const targetFile = nitroServerFile(ctx, target);
        if (!targetFile || !targetFile.path.includes("/")) return;
        if (targetFile.dir === "utils") {
          // Runtime Evidence does not yet include Nitro's resolved provider and exclusion set.
          return;
        }
        if (NON_HELPER_DIRS.has(targetFile.dir) || isConfiguredImport(ctx, target)) return;
        const destination = resolve(targetFile.serverDir, "utils", basename(target));
        if (ctx.fs.stat(destination) || !canMoveModule(ctx, target, names)) return;
        reportAdHocHelper(ctx, node, names, targetFile, target, destination);
      },
    };
  },
});

function reportAdHocHelper(
  ctx: RuleContext,
  node: AnyNode,
  names: string[],
  targetFile: NitroServerFile,
  target: string,
  destination: string,
) {
  const utils = displayPath(ctx.project, dirname(destination));
  ctx.helpers.report(
    ctx,
    node,
    diagnostics.NITRO0021({
      why: `This server file imports ${formatNames(names)} from ${displayPath(ctx.project, target)}. Nitro does not auto-import from ${displayPath(ctx.project, resolve(targetFile.serverDir, targetFile.dir))}/, so every caller needs a relative import.`,
      fix: `Move ${displayPath(ctx.project, target)} to ${displayPath(ctx.project, destination)} and remove this import. Nitro auto-imports exports from ${utils}/ in server code and generates their types.`,
    }),
    { ruleId: RULE_ID, severity: "info", category: "imports" },
  );
}

function serverAutoImportsEnabled(ctx: RuleContext): boolean {
  const project = ctx.project;
  if (project.framework === "nuxt") {
    if (project.nuxt?.autoImportEnabled === false) return false;
    // Nuxt 4 runs on Nitro 2; later majors are not assumed to keep server auto-imports.
    const nitro =
      runtimeMajor(project, "nitro") ?? ((runtimeMajor(project, "nuxt") ?? 4) >= 5 ? 3 : 2);
    if (nitro >= 3) return false;
    const options = readStaticConfigOptions(ctx, "nuxt");
    return ![
      "imports.autoImport",
      "experimental.nitroAutoImports",
      "nitro.imports",
      "nitro.imports.autoImport",
    ].some((key) => staticOptionValue(options, (path) => path.join(".") === key) === false);
  }
  if (project.framework !== "nitro" || (runtimeMajor(project, "nitro") ?? 2) >= 3) return false;
  const options = readStaticConfigOptions(ctx, "nitro");
  return !["imports", "imports.autoImport"].some(
    (key) => staticOptionValue(options, (path) => path.join(".") === key) === false,
  );
}

function valueNames(node: AnyNode): string[] {
  if (node.importKind === "type") return [];
  const names: string[] = [];
  for (const specifier of node.specifiers ?? []) {
    if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") return [];
    const imported = specifier.imported?.name ?? specifier.imported?.value;
    if (typeof imported !== "string" || specifier.local?.name !== imported) return [];
    names.push(imported);
  }
  return names;
}

function isConfiguredImport(ctx: RuleContext, target: string) {
  const nuxt = ctx.project.framework === "nuxt";
  const dirs = readStaticConfigOptions(ctx, nuxt ? "nuxt" : "nitro")
    .filter(({ path }) => path.join(".") === (nuxt ? "nitro.imports.dirs" : "imports.dirs"))
    .flatMap(({ strings }) => strings ?? []);
  const matches = (dir: string) => {
    const pattern = resolve(ctx.project.root, dir);
    return picomatch.scan(pattern).isGlob
      ? picomatch(pattern, { dot: false })(target)
      : target === pattern || picomatch(`${pattern}/*`, { dot: false })(target);
  };
  return (
    dirs.some((dir) => !dir.startsWith("!") && matches(dir)) &&
    !dirs.some((dir) => dir.startsWith("!") && matches(dir.slice(1)))
  );
}

function canMoveModule(ctx: RuleContext, file: string, names: string[]) {
  if (/\.d\.[cm]?ts$/.test(file)) return false;
  const source = ctx.fs.readText(file);
  if (source === undefined) return false;
  const parsed = parseSync(file, source, { sourceType: "module" });
  if (parsed.errors.length) return false;

  if (/use (?:workflow|step)/.test(source)) {
    let workflow = false;
    walkScriptLocal(parsed.program, (node) => {
      if (node.directive === "use workflow" || node.directive === "use step") workflow = true;
    });
    if (workflow) return false;
  }

  const runtimeBindings = localRuntimeBindings(parsed.program);
  const valueExports = new Set<string>();
  for (const { entries } of parsed.module.staticExports) {
    for (const { isType, moduleRequest, localName, exportName } of entries) {
      if (
        !isType &&
        moduleRequest === null &&
        localName.name !== null &&
        runtimeBindings.has(localName.name) &&
        exportName.kind === "Name" &&
        exportName.name !== null
      ) {
        valueExports.add(exportName.name);
      }
    }
  }
  return names.every((name) => valueExports.has(name));
}

function localRuntimeBindings(program: Program) {
  const names = new Set<string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    switch (declaration?.type) {
      case "VariableDeclaration":
        if (!declaration.declare) {
          for (const item of declaration.declarations) {
            for (const name of patternNames(item.id)) names.add(name);
          }
        }
        break;
      case "ClassDeclaration":
      case "FunctionDeclaration":
        if (!declaration.declare && declaration.id) names.add(declaration.id.name);
        break;
      case "TSEnumDeclaration":
        if (!declaration.declare && !declaration.const) names.add(declaration.id.name);
        break;
    }
  }
  return names;
}

function resolveImport(ctx: RuleContext, source: string): string | null {
  const project = ctx.project;
  if (source.startsWith("./") || source.startsWith("../"))
    return resolveSourceFile(ctx, resolve(dirname(ctx.file.path), source));
  if (/^(?:~~|@@)\//.test(source))
    return resolveSourceFile(ctx, resolve(project.root, source.slice(3)));
  if (/^[~@]\//.test(source)) {
    const base = project.nuxt?.appDir ?? nitroServerDirs(ctx)[0];
    return base ? resolveSourceFile(ctx, resolve(base, source.slice(2))) : null;
  }
  const aliases = Object.entries(project.nuxt?.manifest?.aliases ?? {});
  const serverDir = nitroServerDirs(ctx)[0];
  if (project.framework === "nuxt" && serverDir && !aliases.some(([alias]) => alias === "#server"))
    aliases.push(["#server", serverDir]);
  aliases.sort(([left], [right]) => right.length - left.length);
  for (const [alias, target] of aliases) {
    if (source !== alias && !source.startsWith(`${alias}/`)) continue;
    return resolveSourceFile(
      ctx,
      resolve(String(target), source.slice(alias.length).replace(/^\//, "")),
    );
  }
  return null;
}

function resolveSourceFile(ctx: RuleContext, path: string): string | null {
  const isFile = (candidate: string) => ctx.fs.stat(candidate)?.isFile() === true;
  if (isFile(path)) return SCRIPT_FILE.test(path) ? path : null;
  const withoutJsExtension = path.replace(/\.([cm]?)js$/, ".$1ts");
  if (withoutJsExtension !== path && isFile(withoutJsExtension)) return withoutJsExtension;
  const candidates = [path, resolve(path, "index")].flatMap((base) =>
    RESOLVE_EXTENSIONS.map((extension) => `${base}${extension}`),
  );
  return candidates.find(isFile) ?? null;
}

function displayPath(project: ProjectInfo, path: string) {
  return relative(project.root, path);
}

function formatNames(names: string[]) {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
