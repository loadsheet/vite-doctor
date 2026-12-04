import { existsSync, readdirSync } from "node:fs";
import type { ObjectExpression, Program } from "oxc-parser";
import { dirname, join, relative } from "pathe";
import { allDiagnosticCodeListsByRuleId } from "../../../src/core/diagnostic-code-map.js";
import { validatedInputSuggestion } from "../../../src/rule-packs/h3/rules/request-helpers.js";
import { ruleDocumentationMetadata, type RuleDocumentationMetadata } from "../metadata.js";
import { ruleNavigationTitles } from "../navigation-titles.js";
import {
  findMetaObjects,
  findRuleFactoryOptions,
  loadParser,
  parseModule,
  readExamples,
  readFixable,
  readPackName,
  readSeverity,
  readString,
  readStringArray,
} from "./ast.js";
import { githubSourceUrl, repoRoot } from "./repo.js";
import { slugSegment } from "./text.js";
import type {
  CodedRule,
  PathedRule,
  RuleDocument,
  RuleDraft,
  RuleExample,
  RuleFramework,
} from "./types.js";

interface RulePackSource {
  pack: string;
  framework: RuleFramework;
  basePath: string;
  files: () => string[];
}

const rulePacksDir = join(repoRoot, "src/rule-packs");

function listRuleFiles(dir: string, excluded: readonly string[] = []) {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".ts") && !excluded.includes(file))
    .sort()
    .map((file) => join(dir, file));
}

// A rule split into a directory keeps its rules in that directory's index.ts.
function viteRuleFiles(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isDirectory())
        return existsSync(join(dir, entry.name, "index.ts")) ? [`${entry.name}/index.ts`] : [];
      return entry.name.endsWith(".ts") && !["index.ts", "shared.ts"].includes(entry.name)
        ? [entry.name]
        : [];
    })
    .sort()
    .map((file) => join(dir, file));
}

function nuxtRuleFiles(dir: string) {
  return [
    ...ruleSourcesFromIndex(join(dir, "nuxt/index.ts")),
    join(rulePacksDir, "nuxt/review/authorization.ts"),
    ...listRuleFiles(dir, ["index.ts", "nuxt.ts"]),
  ];
}

const rulePackSources: RulePackSource[] = [
  {
    pack: "vite-doctor/package",
    framework: "package",
    basePath: "/package/rules",
    files: () => listRuleFiles(join(rulePacksDir, "package/rules")),
  },
  {
    pack: "vite-doctor/vue",
    framework: "vue",
    basePath: "/vue/rules",
    files: () => ruleSourcesFromIndex(join(rulePacksDir, "vue/rules/vue/index.ts")),
  },
  {
    pack: "vite-doctor/vite",
    framework: "vite",
    basePath: "/vite/rules",
    files: () => viteRuleFiles(join(rulePacksDir, "vite/rules")),
  },
  {
    pack: "vite-doctor/typescript",
    framework: "typescript",
    basePath: "/typescript/rules",
    files: () => listRuleFiles(join(rulePacksDir, "typescript/rules"), ["index.ts", "shared.ts"]),
  },
  {
    pack: "vite-doctor/nitro",
    framework: "nitro",
    basePath: "/nitro/rules",
    files: () =>
      listRuleFiles(join(rulePacksDir, "nitro/rules"), ["ast.ts", "index.ts", "shared.ts"]),
  },
  {
    pack: "vite-doctor/h3",
    framework: "h3",
    basePath: "/h3/rules",
    files: () => listRuleFiles(join(rulePacksDir, "h3/rules"), ["index.ts", "shared.ts"]),
  },
  {
    pack: "vite-doctor/nuxt",
    framework: "nuxt",
    basePath: "/nuxt/rules",
    files: () => nuxtRuleFiles(join(rulePacksDir, "nuxt/rules")),
  },
  {
    pack: "vite-doctor/design-system",
    framework: "design-system",
    basePath: "/design-system/rules",
    files: () => listRuleFiles(join(rulePacksDir, "design-system/rules"), ["copy.ts", "shared.ts"]),
  },
  {
    pack: "vite-doctor/pinia",
    framework: "pinia",
    basePath: "/pinia/rules",
    files: () => listRuleFiles(join(rulePacksDir, "pinia/rules"), ["index.ts", "shared.ts"]),
  },
  {
    pack: "vite-doctor/mcp",
    framework: "mcp",
    basePath: "/mcp/rules",
    files: () => listRuleFiles(join(rulePacksDir, "mcp/rules"), ["index.ts", "shared.ts"]),
  },
];

export function collectRuleDocuments(): RuleDocument[] {
  const drafts = rulePackSources.flatMap(({ pack, framework, basePath, files }) =>
    withRulePath(collectRules(files(), pack, framework), basePath),
  );
  return withNavigationTitles(withDiagnosticCodes(drafts));
}

function withDiagnosticCodes(rules: PathedRule[]): CodedRule[] {
  const codesByRuleId: Partial<Record<string, readonly string[]>> = allDiagnosticCodeListsByRuleId;
  return rules.map((rule) => ({ ...rule, diagnosticCodes: [...(codesByRuleId[rule.id] ?? [])] }));
}

function withNavigationTitles(rules: CodedRule[]): RuleDocument[] {
  return rules.map((rule) => {
    const navigationTitle = ruleNavigationTitles[rule.id];
    if (!navigationTitle)
      throw new Error(
        `Rule ${rule.id} is missing a sidebar title in docs/rules/navigation-titles.ts`,
      );
    return { ...rule, navigationTitle };
  });
}

function withRulePath(rules: RuleDraft[], basePath: string): PathedRule[] {
  return rules.map((rule) => {
    const path = `${basePath}/${rulePath(rule)}`;
    return { ...rule, path, key: `${path.slice(1)}.md` };
  });
}

function rulePath(rule: Pick<RuleDocument, "id" | "category" | "pack">) {
  const parts = rule.id.split("/");
  const pathParts =
    parts.length > 2
      ? parts.slice(1)
      : [rule.category || rule.pack.split("/").at(-1) || "rules", parts.at(-1) || rule.id];
  return pathParts.map(slugSegment).join("/");
}

interface RuleSite {
  pack: string;
  source: string;
  framework: RuleFramework;
}

function metaRuleDrafts(ast: Program, site: RuleSite): RuleDraft[] {
  const { visitorKeys } = loadParser();
  return findMetaObjects(ast, visitorKeys).map(({ meta, id }) =>
    applyDocumentationMetadata({
      ...site,
      id,
      title: readString(meta, "title"),
      description: readString(meta, "description"),
      why: readString(meta, "why"),
      recommendedReplacement: readString(meta, "recommendedReplacement"),
      examples: readExamples(meta),
      category: readString(meta, "category"),
      severity: readSeverity(meta),
      fixable: readFixable(meta),
      docsUrl: readString(meta, "docsUrl"),
      sourceUrl: githubSourceUrl(site.source),
    }),
  );
}

function validatedInputDrafts(ast: Program, site: RuleSite): RuleDraft[] {
  const { visitorKeys } = loadParser();
  return findRuleFactoryOptions(ast, visitorKeys, "createValidatedInputRule").map((opts) => ({
    ...site,
    id: readString(opts, "id"),
    title: readString(opts, "title"),
    description: readString(opts, "description"),
    why: "Raw request input and validation can drift apart when they are separate operations. Nitro and h3 provide validated helpers that keep parsing and validation coupled at the request boundary.",
    recommendedReplacement: validatedInputSuggestion(readString(opts, "validatedUtility")),
    examples: validatedInputExamples(opts),
    category: "request",
    severity: "warn",
    fixable: "suggestion",
    docsUrl: readString(opts, "docsUrl"),
    sourceUrl: githubSourceUrl(site.source),
  }));
}

function designSystemDrafts(ast: Program, site: RuleSite): RuleDraft[] {
  const { visitorKeys } = loadParser();
  return findRuleFactoryOptions(ast, visitorKeys, "createDesignSystemRule").map((opts) =>
    applyDocumentationMetadata({
      ...site,
      id: readString(opts, "id"),
      title: readString(opts, "title"),
      description: readString(opts, "description"),
      why: "",
      recommendedReplacement: "",
      examples: [],
      category: "ui",
      severity: readSeverity(opts),
      fixable: "suggestion",
      docsUrl: readString(opts, "docsUrl"),
      sourceUrl: githubSourceUrl(site.source),
    }),
  );
}

function collectRules(files: string[], defaultPack: string, framework: RuleFramework) {
  return files.flatMap((file) => {
    const ast = parseModule(file);
    const site: RuleSite = {
      pack: readPackName(ast) ?? defaultPack,
      source: relative(repoRoot, file),
      framework,
    };
    return [
      ...metaRuleDrafts(ast, site),
      ...validatedInputDrafts(ast, site),
      ...designSystemDrafts(ast, site),
    ].filter((rule) => rule.id);
  });
}

function applyDocumentationMetadata(rule: RuleDraft): RuleDraft {
  const documentation: Partial<Record<string, RuleDocumentationMetadata>> =
    ruleDocumentationMetadata;
  const metadata = documentation[rule.id];
  const documented = {
    ...rule,
    description: rule.description || metadata?.description || "",
    why: rule.why || metadata?.why || "",
    recommendedReplacement: rule.recommendedReplacement || metadata?.recommendedReplacement || "",
    examples: rule.examples.length ? rule.examples : (metadata?.examples ?? []),
  };
  assertCompleteRuleDocumentation(documented);
  return documented;
}

function assertCompleteRuleDocumentation(rule: RuleDraft) {
  const missing: string[] = [];
  if (!rule.description) missing.push("description");
  if (!rule.why) missing.push("why");
  if (!rule.recommendedReplacement) missing.push("recommendedReplacement");
  if (!rule.examples.length) missing.push("examples");

  for (const [index, example] of rule.examples.entries()) {
    if (!example.title) missing.push(`examples[${index}].title`);
    if (!example.language) missing.push(`examples[${index}].language`);
    if (!example.invalid) missing.push(`examples[${index}].invalid`);
    if (!example.valid) missing.push(`examples[${index}].valid`);
  }

  if (missing.length) {
    throw new Error(`Rule ${rule.id} is missing documentation metadata: ${missing.join(", ")}`);
  }
}

function ruleSourcesFromIndex(indexFile: string) {
  const sources = new Set<string>();
  for (const statement of parseModule(indexFile).body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type") continue;
      const values = statement.specifiers.filter(
        (specifier) => specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
      );
      if (!values.length) continue;
    } else if (statement.type === "ExportNamedDeclaration") {
      if (statement.exportKind === "type") continue;
      if (!statement.specifiers.some((specifier) => specifier.exportKind !== "type")) continue;
    } else continue;
    const source = statement.source?.value;
    if (source?.startsWith("./") && source.endsWith(".js"))
      sources.add(join(dirname(indexFile), `${source.slice(0, -3)}.ts`));
  }
  return [...sources];
}

function validatedInputExamples(opts: ObjectExpression): RuleExample[] {
  const validatedUtility = readString(opts, "validatedUtility");
  const [rawUtility] = readStringArray(opts, "rawUtilities");
  if (!validatedUtility || !rawUtility) return [];
  const schema = `import { z } from "zod"\n\nconst schema = z.object({ name: z.string() })`;
  return [
    {
      title: "Use the helper with an object-returning parser",
      language: "ts",
      invalid: `${schema}\n\nexport default defineEventHandler(async (event) => {
  const input = await ${rawUtility}(event)
  const value = schema.parse(input)

  return value
})`,
      valid: `${schema}\n\nexport default defineEventHandler(async (event) => {
  const value = await ${validatedUtility}(event, (input) => schema.parse(input))

  return value
})`,
    },
  ];
}
