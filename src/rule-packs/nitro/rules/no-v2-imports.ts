import type { ExportSpecifier, ImportDeclarationSpecifier } from "oxc-parser";
import { isTypeSpecifier, type ModuleReference } from "./nitro-package.js";
import { createRule, report } from "./shared.js";

export const noV2Imports = createRule({
  meta: {
    id: "nitro/migration/no-v2-imports",
    title: "Replace Nitro 2 package imports",
    description: "Nitro 3 renamed the package and removed several Nitro 2 public subpaths.",
    why: "Nitro 3 publishes the nitro package and a smaller public export map, so Nitro 2 package names and removed subpaths no longer resolve.",
    recommendedReplacement:
      "Import from nitro and its documented Nitro 3 public subpaths. Use nitro/builder for the old builder entry points.",
    category: "migration",
    severity: "error",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://nitro.build/docs/migration",
    requires: { script: true, nitro: true },
    applicability: {
      runtimes: { nitro: ">=3.0.0-0" },
      includePrerelease: true,
    },
  },
  create(ctx) {
    const visit = (node: ModuleReference) => {
      if (!node.source) return;
      const source = node.source.value;
      const replacement = v3Replacement(source, node);
      if (!replacement) return;
      report(
        ctx,
        node.source,
        "nitro/migration/no-v2-imports",
        "error",
        "migration",
        `${source} is not a supported Nitro 3 public import.`,
        replacement,
      );
    };
    return {
      ImportDeclaration: visit,
      ExportNamedDeclaration: visit,
      ExportAllDeclaration: visit,
    };
  },
});

/** The specifiers of an import or re-export; `export * from` has none. */
function specifiersOf(
  node: ModuleReference,
): readonly (ImportDeclarationSpecifier | ExportSpecifier)[] | undefined {
  return node.type === "ExportAllDeclaration" ? undefined : node.specifiers;
}

/** The imported name, or the local one when it is not an identifier: `"a" as b` gives `b`. */
function specifierName(specifier: ImportDeclarationSpecifier | ExportSpecifier) {
  if (specifier.type === "ImportSpecifier" && specifier.imported.type !== "Literal")
    return specifier.imported.name;
  return specifier.local.type === "Literal" ? undefined : specifier.local.name;
}

function v3Replacement(source: string, node: ModuleReference): string | null {
  if (source === "nitropack") return rootPackageReplacement(node);
  if (source === "nitropack/config") {
    const importsDefineNitroConfig = specifiersOf(node)?.some(
      (specifier) => specifierName(specifier) === "defineNitroConfig",
    );
    return importsDefineNitroConfig
      ? 'Replace defineNitroConfig with defineConfig and import it from "nitro".'
      : 'Import configuration APIs from "nitro".';
  }
  if (source === "nitropack/types") return 'Import types from "nitro/types".';
  if (source === "nitro/rollup" || source === "nitropack/core") {
    return 'Import builder APIs from "nitro/builder".';
  }
  if (source === "nitropack/kit" || source === "nitropack/presets") {
    return "Remove this import and migrate to a supported Nitro 3 API; this subpath has no direct replacement.";
  }
  if (source.startsWith("nitropack/runtime")) {
    return "Use the documented Nitro 3 public subpath for this runtime API.";
  }
  if (source.startsWith("nitro/deps/")) {
    return "Import the dependency directly; Nitro 3 removed nitro/deps subpaths.";
  }
  return null;
}

function rootPackageReplacement(node: ModuleReference): string {
  const typeOnlyDeclaration =
    (node.type === "ImportDeclaration" ? node.importKind : node.exportKind) === "type";
  const specifiers = specifiersOf(node);
  const typeImports = typeOnlyDeclaration || specifiers?.some(isTypeSpecifier);
  const valueImports =
    !typeOnlyDeclaration &&
    (specifiers?.length === 0 || specifiers?.some((specifier) => !isTypeSpecifier(specifier)));

  if (typeImports && valueImports) {
    return 'Import runtime values from "nitro" and types from "nitro/types".';
  }
  if (typeImports) return 'Import types from "nitro/types".';
  return 'Import from "nitro".';
}
