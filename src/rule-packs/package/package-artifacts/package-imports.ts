import { isRecord } from "../../../core/internal/utils.js";
import type { PackageReference } from "./index.js";
import { validExportTarget, type PackageManifest } from "./manifest.js";

type ResolvedPackageImport = {
  specifier: string;
  kind: PackageReference["kind"];
  required: boolean;
};

export function resolvePackageImport(
  specifier: string,
  imports: PackageManifest["imports"],
  kind: PackageReference["kind"],
  mode: "import" | "require",
  seen = new Set<string>(),
  selfRoot?: string,
  importsRoot?: string,
  addons = true,
): ResolvedPackageImport[] {
  if (!specifier.startsWith("#")) return [{ specifier, kind, required: true }];
  if (seen.has(specifier)) return [];
  seen.add(specifier);
  const entries = Object.entries(imports ?? {}).sort(
    ([a], [b]) =>
      b.replace(/\*.*/, "").length - a.replace(/\*.*/, "").length || b.length - a.length,
  );
  const match =
    entries.find(([key]) => key === specifier) ??
    entries.find(
      ([key]) =>
        key.includes("*") &&
        specifier.startsWith(key.split("*")[0]!) &&
        specifier.endsWith(key.split("*")[1]!),
    );
  if (!match) return [];
  const [key, target] = match;
  const wildcard = key.includes("*")
    ? specifier.slice(key.indexOf("*"), specifier.length - (key.length - key.indexOf("*") - 1))
    : "";
  function flatten(
    value: unknown,
    targetKind = kind,
    addons = true,
  ): ResolvedPackageImport[] | undefined {
    if (value === null) return [];
    if (typeof value === "string") {
      if (key.includes("*") && !validExportTarget(`./${wildcard}`, selfRoot ?? importsRoot ?? ""))
        return [];
      const substituted = value.replaceAll("*", wildcard);
      if (selfRoot && !validExportTarget(substituted, selfRoot)) return [];
      if (importsRoot && value.startsWith(".") && !validExportTarget(substituted, importsRoot))
        return [];
      return resolvePackageImport(
        substituted,
        imports,
        targetKind,
        mode,
        new Set(seen),
        selfRoot,
        importsRoot,
        addons,
      );
    }
    if (Array.isArray(value)) {
      let selected: ReturnType<typeof flatten> = value.length ? undefined : [];
      for (const entry of value) {
        const targets = flatten(entry, targetKind, addons);
        if (targets?.length) return targets;
        if (targets !== undefined) selected = targets;
      }
      return selected;
    }
    if (isRecord(value)) return flattenConditions(value, targetKind, addons);
    return undefined;
  }
  function flattenConditions(
    value: Record<string, unknown>,
    targetKind: PackageReference["kind"],
    addons: boolean,
  ): ResolvedPackageImport[] | undefined {
    for (const [condition, entry] of Object.entries(value)) {
      const types = condition === "types" || condition.startsWith("types@");
      if (
        condition !== "default" &&
        condition !== "node" &&
        !(addons && condition === "node-addons") &&
        condition !== mode &&
        !(types && targetKind === "types")
      )
        continue;
      const targets = flatten(entry, types ? "types" : targetKind, addons);
      if (targets !== undefined) return targets;
    }
    return undefined;
  }
  return flatten(target, kind, addons) ?? [];
}
