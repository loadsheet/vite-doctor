import ignore from "ignore";
import { dirname, isAbsolute, join, relative, resolve } from "pathe";
import picomatch from "picomatch";
import { normalizeScanDirs } from "unimport";
import type { RuleContext } from "../../../../core/index.js";
import { defaultExportOf, isNodeOf, propertyName, type Node } from "../../../../core/ast.js";
import { parseScript } from "../../../../core/internal/script.js";
import type { NuxtAppSource } from "./file-classification.js";

const configExtensions = ["ts", "mts", "js", "mjs", "cts", "cjs"];
/** A setting the scan can't read statically, such as a spread or a computed key in its object. */
const unknownSetting = { type: "Unknown" } as const;
type Setting = Node | typeof unknownSetting | undefined;
interface RegexPattern {
  source: string;
  flags: string;
}

export function sourceAutoImportScan(ctx: RuleContext, root: string, sources: NuxtAppSource[]) {
  const configs = sources
    .map((source) => {
      const config = configAt(ctx, source.root);
      const imports = property(config, "imports");
      const shared = literal(property(property(config, "dir"), "shared"));
      return {
        ...source,
        config,
        imports,
        scans: literal(property(imports, "scan")) !== false,
        sharedDirs: ["utils", "types"].map((dir) =>
          resolve(source.root, String(shared || "shared"), dir),
        ),
      };
    })
    .sort((left, right) => right.root.length - left.root.length);
  const config = configs.find((source) => source.root === root)?.config;
  const imports = property(config, "imports");
  const scan = literal(property(imports, "scan")) !== false;
  const prefix = String(literal(property(config, "ignorePrefix")) || "-");
  const excluded = ignore().add([
    ...["js", "cts", "mts", "ts", "jsx", "tsx"].flatMap((ext) =>
      ["stories", "spec", "test", "d", "d.vue"].map((suffix) => `**/*.${suffix}.${ext}`),
    ),
    "/vendor",
    `**/${prefix}*.*`,
    ...strings(property(config, "ignore")).flatMap(expandIgnoreGroups),
    ctx.fs.readText(join(root, ".nuxtignore")) ?? "",
  ]);
  const appGlobs = scan
    ? normalizeScanDirs(
        configs.flatMap((source) => {
          if (!source.scans) return [];
          return [
            ...["composables", "utils", "types"].map((dir) => join(source.srcDir, dir)),
            ...source.sharedDirs,
            ...strings(property(source.imports, "dirs")).map((dir) => {
              const negate = dir.startsWith("!");
              const path = negate ? dir.slice(1) : dir;
              const absolute = /^(~~|@@)\//.test(path)
                ? resolve(root, path.replace(/^(~~|@@)\//, ""))
                : resolve(source.srcDir, path.replace(/^[~@]\//, ""));
              return negate ? `!${absolute}` : absolute;
            }),
          ];
        }),
        { cwd: root },
      )
    : [];
  const positive = appGlobs.filter(({ glob }) => !glob.startsWith("!")).map(({ glob }) => glob);
  const negative = appGlobs
    .filter(({ glob }) => glob.startsWith("!"))
    .map(({ glob }) => glob.slice(1));
  const appMatchers = positive.map((glob) => picomatch(glob, { dot: false }));
  const appExclusions = negative.map((glob) => picomatch(glob, { dot: false }));
  const nitroImports = property(property(config, "nitro"), "imports");
  const nitroDirs = new Set(
    scan
      ? configs
          .filter((source) => source.scans)
          .flatMap((source) => [...source.sharedDirs, join(source.serverDir, "types")])
      : [],
  );
  const nitroUtils = configs.map((source) => `${join(source.serverDir, "utils")}/`);
  const stableConfig =
    configs.length === 1 &&
    staticSettings(config, []) &&
    !property(config, "extends") &&
    !(
      config?.type === "ObjectExpression" &&
      config.properties.some((entry) => {
        const key = propertyName(entry) ?? "";
        return (
          key.startsWith("$") &&
          !(key === "$meta" && entry.type === "Property" && isLayerNameOnly(entry.value))
        );
      })
    );
  const appKnown =
    stableConfig && staticSettings(config, ["imports", "dir", "ignore", "ignorePrefix"]);
  const nitroKnown =
    appKnown &&
    staticSettings(config, ["nitro"]) &&
    !["dirs", "imports", "presets", "resolveId"].some((key) => property(nitroImports, key));
  const appDisabled = stableConfig && literal(property(imports, "autoImport")) === false;
  const effectiveNitroImports = property(property(config, "nitro"), "imports", unknownSetting);
  const nitroAutoImport = property(effectiveNitroImports, "autoImport", unknownSetting);
  const nitroDisabled =
    stableConfig &&
    (literal(effectiveNitroImports) === false ||
      literal(nitroAutoImport) === false ||
      (appDisabled &&
        (!nitroAutoImport ||
          (nitroAutoImport.type === "Literal" && nitroAutoImport.value === null))));
  const nitroInclude = nitroPatterns(root, property(nitroImports, "include"));
  return {
    appKnown,
    nitroKnown,
    appScanEnabled: scan,
    appDisabled,
    appCommentsDisable: commentMarkers(imports),
    appTransform: {
      include: regexPatterns(property(property(imports, "transform"), "include")),
      exclude: regexPatterns(property(property(imports, "transform"), "exclude")),
    },
    nitroDisabled,
    nitroTransform: {
      include: nitroInclude?.length
        ? nitroInclude
        : [{ source: String.raw`\.[cm]?[jt]sx?$|\.vue$`, flags: "" }],
      exclude: nitroPatterns(root, property(nitroImports, "exclude")) ?? [],
      commentsDisable: commentMarkers(nitroImports) ?? ["@unimport-disable", "@imports-disable"],
    },
    appScans(file: string) {
      const owner = configs.find((source) => file.startsWith(`${source.root}/`));
      if (!scan || !owner || excluded.ignores(relative(owner.root, file))) return false;
      return (
        !appExclusions.some((matches) => matches(file)) &&
        appMatchers.some((matches) => matches(file))
      );
    },
    nitroScans(file: string) {
      return (
        literal(nitroImports) !== false &&
        (nitroDirs.has(dirname(file)) || nitroUtils.some((dir) => file.startsWith(dir)))
      );
    },
  };
}

function regexPatterns(node: Node | undefined): RegexPattern[] {
  if (node?.type !== "ArrayExpression") return [];
  return node.elements.flatMap(regexPattern);
}

function regexPattern(entry: Node | null): RegexPattern[] {
  return entry?.type === "Literal" && "regex" in entry
    ? [{ source: entry.regex.pattern, flags: entry.regex.flags }]
    : [];
}

function commentMarkers(node: Node | undefined): string[] | undefined {
  const markers = property(node, "commentsDisable");
  if (markers?.type !== "ArrayExpression") return undefined;
  return markers.elements.flatMap((entry) => {
    const value = stringValue(entry);
    return value === undefined ? [] : [value];
  });
}

function nitroPatterns(root: string, node: Node | undefined) {
  if (!node) return undefined;
  const entries: (Node | null)[] = node.type === "ArrayExpression" ? node.elements : [node];
  return entries.flatMap((entry): Array<RegexPattern | { glob: string }> => {
    const regex = regexPattern(entry);
    if (regex.length) return regex;
    const glob = stringValue(entry);
    if (glob === undefined) return [];
    return [{ glob: isAbsolute(glob) || glob.startsWith("**") ? glob : join(root, glob) }];
  });
}

function configAt(ctx: RuleContext, root: string): Setting {
  for (const ext of configExtensions) {
    const file = join(root, `nuxt.config.${ext}`);
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    const ast = parseScript(file, text);
    const declaration = isNodeOf(ast, "Program") ? defaultExportOf(ast) : undefined;
    if (!declaration) return unknownSetting;
    return declaration.type === "CallExpression" &&
      declaration.callee.type === "Identifier" &&
      declaration.callee.name === "defineNuxtConfig"
      ? (declaration.arguments.at(0) ?? unknownSetting)
      : declaration;
  }
}

function staticSettings(node: Setting, keys: string[]): boolean {
  if (!node) return true;
  return (
    node.type === "ObjectExpression" &&
    node.properties.every(
      (entry) =>
        entry.type === "Property" &&
        !entry.computed &&
        (!keys.includes(propertyName(entry) ?? "") || isLiteralSetting(entry.value)),
    )
  );
}

function isLayerNameOnly(node: Node): boolean {
  return (
    node.type === "ObjectExpression" &&
    node.properties.length === 1 &&
    typeof literal(property(node, "name")) === "string"
  );
}

function isLiteralSetting(node: Node | null): boolean {
  if (!node) return false;
  if (node.type === "Literal") return true;
  if (node.type === "ArrayExpression") return node.elements.every(isLiteralSetting);
  return (
    node.type === "ObjectExpression" &&
    node.properties.every(
      (entry) => entry.type === "Property" && !entry.computed && isLiteralSetting(entry.value),
    )
  );
}

function property(node: Setting, name: string): Node | undefined;
function property(node: Setting, name: string, unknown: typeof unknownSetting): Setting;
function property(node: Setting, name: string, unknown?: typeof unknownSetting): Setting {
  if (!node) return;
  if (node.type !== "ObjectExpression") return unknown;
  for (const entry of [...node.properties].reverse()) {
    if (entry.type !== "Property" || entry.computed) return unknown;
    if (propertyName(entry) === name) return entry.value;
  }
}

function literal(setting: Setting) {
  return setting?.type === "Literal" ? setting.value : undefined;
}

function stringValue(node: Node | null): string | undefined {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}

function strings(node: Node | undefined): string[] {
  if (node?.type !== "ArrayExpression") return [];
  return node.elements.flatMap((entry) => {
    const value = stringValue(entry);
    return value ? [value] : [];
  });
}

function expandIgnoreGroups(pattern: string): string[] {
  const group = /\{([^{}]+)\}/.exec(pattern);
  if (!group) return [pattern];
  return group[1].split(",").flatMap((part) => expandIgnoreGroups(pattern.replace(group[0], part)));
}
