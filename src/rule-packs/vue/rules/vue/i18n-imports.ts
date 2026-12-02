import { isAbsolute, normalize } from "pathe";
import type { RuleContext } from "../../../../core/index.js";

export function isNuxtI18nImport(nuxt: RuleContext["project"]["nuxt"], name: string): boolean {
  if (!nuxt?.autoImportsAuthoritative) return false;
  const entries = (nuxt.runtimeAutoImportEntries ?? nuxt.autoImportEntries ?? []).filter(
    (entry) => !entry.type && (entry.as ?? entry.name) === name,
  );
  if (entries.length !== 1 || entries[0].name !== "useI18n") return false;
  const { from } = entries[0];
  return (
    from === "vue-i18n" ||
    (isAbsolute(from) &&
      /\/node_modules\/vue-i18n\/dist\/vue-i18n(?:\.runtime)?\.mjs$/.test(normalize(from)))
  );
}
