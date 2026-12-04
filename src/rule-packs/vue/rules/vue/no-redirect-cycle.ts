import { resolve } from "pathe";
import { preservesNuxtRoutes } from "../../../../core/internal/nuxt-route-evidence.js";
import { sha256 } from "../../../../core/internal/utils.js";
import type {
  Diagnostic,
  DiagnosticEvidence,
  NuxtResolvedRoute,
  RuleContext,
} from "../../../../core/index.js";
import { createRule, walkScriptLocal } from "./shared.js";
import { propertyName } from "./vue-api.js";
import { diagnostics } from "../../diagnostics.js";
import {
  isNodeOf,
  parentOf,
  staticString,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../../core/ast.js";

const RULE_ID = "vue/router/no-redirect-cycle";
const MANIFEST_FILE = ".nuxt/doctor.manifest.json";
// A path vue-router matches literally: no params, regexps, repeats, or query and hash.
const STATIC_PATH_RE = /^\/[\w\-.~/]*$/;
type Target = { path: string } | { name: string };

interface RouteRecord {
  path: string;
  name?: string;
  /** A static target, `null` for a redirect Doctor cannot follow, `undefined` for none. */
  redirect?: Target | null;
  node?: Node;
  file?: string;
}
/** A record read from a `createRouter` call, which always has the node to report. */
type SourceRecord = RouteRecord & { node: Node };
type Program = NodeOf<"Program">;
type ObjectExpression = NodeOf<"ObjectExpression">;
type Property = NodeOf<"Property">;

export const noRedirectCycle = createRule({
  meta: {
    id: RULE_ID,
    title: "Route redirects must not form a cycle",
    category: "routing",
    severity: "error",
    confidence: "proven",
    fixable: "suggestion",
    docsUrl: "https://router.vuejs.org/guide/essentials/redirect-and-alias.html",
    requires: { script: true },
    prefilter: { names: ["createRouter", "definePageMeta"] },
    reportScope: "project",
  },
  create(ctx) {
    const program = ctx.file.scriptAst;
    if (!isNodeOf(program, "Program")) return;
    reportNuxtRouteCycle(ctx, program);
    const createRouter = vueRouterImport(program);
    if (!createRouter || /\b(?:addRoute|removeRoute)\b/.test(ctx.file.text)) return;
    return {
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== createRouter) return;
        const options = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
        if (options?.type !== "ObjectExpression") return;
        const routes = routesArray(program, effectiveRoutes(options));
        const records = routes && routeRecords(routes.elements, undefined);
        if (!records) return;
        for (const cycle of redirectCycles(records)) {
          const members = cycle.map((index) => records[index]);
          report(ctx, members, {
            range: ctx.range(members[0].node),
            related: members.map((record, position) => ({
              file: ctx.file.path,
              range: ctx.range(record.node),
              message: redirectMessage(record, members[(position + 1) % members.length]),
            })),
            confidence: "proven",
            evidence: [
              {
                kind: "ast",
                summary:
                  "Every record in the cycle has a static redirect that resolves to exactly one record in this routes array.",
              },
            ],
          });
        }
      },
    };
  },
});

function report(
  ctx: RuleContext,
  members: RouteRecord[],
  location: Pick<Diagnostic, "range" | "related" | "confidence"> & {
    evidence: DiagnosticEvidence[];
  },
) {
  const chain = [...members, ...members.slice(0, 1)]
    .map((record) => `'${record.path}'`)
    .join(" → ");
  ctx.report(
    diagnostics.VUE0053({
      why: `These route records redirect in a cycle: ${chain}. vue-router follows a record redirect by resolving its target and following that record's redirect in turn, with no limit, so navigating to any of these paths recurses until the call stack overflows.`,
      fix: "Point one redirect at a record that renders a component, or remove the redirect that closes the cycle.",
    }),
    {
      ruleId: RULE_ID,
      severity: ctx.severity,
      category: "routing",
      file: ctx.file.path,
      ...location,
    },
  );
}

function redirectMessage(from: RouteRecord, to: RouteRecord) {
  return `'${from.path}' redirects to '${to.path}'.`;
}

function vueRouterImport(program: Program): string | undefined {
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || statement.source.value !== "vue-router") continue;
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        propertyName(specifier.imported) === "createRouter"
      )
        return specifier.local.name;
    }
  }
  return undefined;
}

function effectiveRoutes(options: ObjectExpression): Node | undefined {
  for (let index = options.properties.length - 1; index >= 0; index--) {
    const property = options.properties[index];
    if (property.type !== "Property" || property.computed) return undefined;
    if (keyName(property) === "routes")
      return property.kind === "init" ? property.value : undefined;
  }
  return undefined;
}

// A routes const counts only when createRouter is the one place the file uses it.
function routesArray(
  program: Program,
  value: Node | undefined,
): NodeOf<"ArrayExpression"> | undefined {
  const node = unwrapExpression(value, TYPE_AND_PARENS);
  if (node?.type === "ArrayExpression") return node;
  if (node?.type !== "Identifier") return undefined;
  // `null` marks a repeated declaration. A third one sets the slot again, as it always has.
  const found: { declaration?: NodeOf<"VariableDeclarator"> | null } = {};
  // A shorthand property's key and value are one source identifier.
  const references = new Set<number>();
  walkScriptLocal(program, (child) => {
    if (child.type === "VariableDeclarator" && child.id.type === "Identifier") {
      if (child.id.name === node.name) found.declaration = found.declaration ? null : child;
    } else if (child.type === "Identifier" && child.name === node.name && isReference(child)) {
      references.add(child.start);
    }
  });
  const { declaration } = found;
  if (!declaration || references.size !== 1) return undefined;
  const parent = parentOf(declaration);
  if (parent?.type !== "VariableDeclaration" || parent.kind !== "const") return undefined;
  const init = unwrapExpression(declaration.init, TYPE_AND_PARENS);
  return init?.type === "ArrayExpression" ? init : undefined;
}

// vue-router joins a relative child path onto its parent's full path.
function routeRecords(
  elements: NodeOf<"ArrayExpression">["elements"],
  parentPath: string | undefined,
): SourceRecord[] | null {
  const records: SourceRecord[] = [];
  for (const element of elements) {
    const node = unwrapExpression(element, TYPE_AND_PARENS);
    if (node?.type !== "ObjectExpression") return null;
    const properties = new Map<string, Property>();
    for (const property of node.properties) {
      const key = property.type === "Property" ? keyName(property) : undefined;
      if (!key || property.type !== "Property") return null;
      properties.set(key, property);
    }
    if (properties.has("alias") || properties.has("strict") || properties.has("sensitive"))
      return null;
    const own = staticString(properties.get("path")?.value, TYPE_AND_PARENS);
    if (own === undefined) return null;
    const path =
      parentPath === undefined || own.startsWith("/")
        ? own
        : parentPath + (own && (parentPath.endsWith("/") ? "" : "/") + own);
    const nameProperty = properties.get("name");
    const name = nameProperty ? staticString(nameProperty.value, TYPE_AND_PARENS) : undefined;
    if (nameProperty && name === undefined) return null;
    const redirectProperty = properties.get("redirect");
    records.push({
      path,
      name,
      redirect: redirectProperty
        ? redirectTarget(unwrapExpression(redirectProperty.value, TYPE_AND_PARENS))
        : undefined,
      node: redirectProperty ?? node,
    });
    const children = properties.get("children");
    if (children) {
      const array = unwrapExpression(children.value, TYPE_AND_PARENS);
      if (array.type !== "ArrayExpression") return null;
      const nested = routeRecords(array.elements, path);
      if (!nested) return null;
      records.push(...nested);
    }
  }
  return records;
}

function redirectTarget(node: Node | null | undefined): Target | null {
  const text = staticString(node, TYPE_AND_PARENS);
  if (text !== undefined) return STATIC_PATH_RE.test(text) ? { path: text } : null;
  if (node?.type !== "ObjectExpression") return null;
  const target: Record<string, unknown> = {};
  for (const property of node.properties) {
    const key = property.type === "Property" ? keyName(property) : undefined;
    if (!key || property.type !== "Property") return null;
    // A value that is not a static string stays `null`, which makes the target unfollowable.
    if (key === "path" || key === "name")
      target[key] = staticString(property.value, TYPE_AND_PARENS) ?? null;
  }
  return targetFromJson(target);
}

function targetFromJson(value: unknown): Target | null {
  if (typeof value === "string") return STATIC_PATH_RE.test(value) ? { path: value } : null;
  if (!value || typeof value !== "object") return null;
  const path: unknown = Reflect.get(value, "path");
  const name: unknown = Reflect.get(value, "name");
  if (path !== undefined && name !== undefined) return null;
  if (typeof path === "string") return STATIC_PATH_RE.test(path) ? { path } : null;
  if (typeof name === "string") return { name };
  return null;
}

/** Each redirect cycle once, starting at its earliest record. */
function redirectCycles(records: readonly RouteRecord[]): number[][] {
  const names = records.flatMap(({ name }) => (name ? [name] : []));
  if (new Set(names).size !== names.length) return [];
  const next = records.map((record) =>
    record.redirect ? resolveTarget(records, record.redirect) : null,
  );
  const cycles: number[][] = [];
  const seen = new Set<number>();
  for (let start = 0; start < records.length; start++) {
    const path: number[] = [];
    let current: number | null = start;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      path.push(current);
      current = next[current] ?? null;
    }
    const loopStart = current === null ? -1 : path.indexOf(current);
    if (loopStart < 0) continue;
    const cycle = path.slice(loopStart);
    const first = cycle.indexOf(Math.min(...cycle));
    cycles.push([...cycle.slice(first), ...cycle.slice(0, first)]);
  }
  return cycles.sort((a, b) => a[0] - b[0]);
}

// vue-router ranks a fully static path above any path with params at the same depth, but a
// longer path with optional params can still outrank it, and matching ignores case and a
// trailing slash. A target resolves only when no other record could take it.
function resolveTarget(records: readonly RouteRecord[], target: Target): number | null {
  if ("name" in target) {
    const index = records.findIndex((record) => record.name === target.name);
    return target.name && index >= 0 && STATIC_PATH_RE.test(records[index].path) ? index : null;
  }
  const key = matchKey(target.path);
  const matches = records.flatMap((record, index) =>
    matchKey(record.path) === key ? [index] : [],
  );
  if (matches.length !== 1 || records[matches[0]].path !== target.path) return null;
  const prefix = key === "/" ? "/" : `${key}/`;
  const shadowed = records.some(
    (record) => !STATIC_PATH_RE.test(record.path) && record.path.toLowerCase().startsWith(prefix),
  );
  return shadowed ? null : matches[0];
}

function matchKey(path: string) {
  const lower = path.toLowerCase();
  return lower.length > 1 && lower.endsWith("/") ? lower.slice(0, -1) : lower;
}

function reportNuxtRouteCycle(ctx: RuleContext, program: Program) {
  const manifest = ctx.project.nuxt?.manifest;
  if (!manifest?.isCurrent || !manifest.routes || !manifest.routerOptionsFiles) return;
  const records = nuxtRouteRecords(manifest.routes);
  if (!records) return;
  const current = resolve(ctx.project.root, ctx.file.path);
  const meta = definePageMetaRedirect(program);
  if (!meta) return;
  let verified = false;
  for (const cycle of redirectCycles(records)) {
    const members = cycle.map((index) => records[index]);
    const anchor = members.find(
      (record) => record.file && /\bdefinePageMeta\b/.test(ctx.fs.readText(record.file) ?? ""),
    );
    if (anchor?.file !== current) continue;
    if (!verified) {
      if (!manifest.routerOptionsFiles.every((file) => preservesNuxtRoutes(ctx, file))) return;
      for (const { file, sourceHash } of manifest.routes) {
        if (!file) continue;
        const source = sourceHash && ctx.fs.readText(file);
        if (source === undefined || !sourceHash || sha256(source) !== sourceHash) return;
      }
      verified = true;
    }
    report(ctx, members, {
      range: ctx.range(meta),
      related: members.map((record, position) => ({
        file: record.file ?? MANIFEST_FILE,
        message: redirectMessage(record, members[(position + 1) % members.length]),
      })),
      confidence: "manifest-backed",
      evidence: [
        {
          kind: "manifest",
          summary:
            "Nuxt resolved these page routes with static redirects, and no router.options file defines routes.",
        },
      ],
    });
  }
}

// Nuxt hands vue-router a route's own path, name and alias unless page meta sets them at runtime.
function nuxtRouteRecords(routes: NuxtResolvedRoute[]): RouteRecord[] | null {
  const records: RouteRecord[] = [];
  for (const route of routes) {
    const dynamic = new Set(route.dynamic ?? []);
    if (["path", "name", "alias"].some((key) => dynamic.has(key))) return null;
    if (route.alias !== undefined && (!Array.isArray(route.alias) || route.alias.length))
      return null;
    records.push({
      path: route.path,
      name: route.name,
      redirect: dynamic.has("redirect")
        ? null
        : route.redirect === undefined || route.redirect === null
          ? undefined
          : targetFromJson(route.redirect),
      file: route.file,
    });
  }
  return records;
}

function definePageMetaRedirect(program: Program): Node | undefined {
  let found: Node | undefined;
  walkScriptLocal(program, (node) => {
    if (found || node.type !== "CallExpression") return;
    if (node.callee.type !== "Identifier" || node.callee.name !== "definePageMeta") return;
    const meta = unwrapExpression(node.arguments.at(0), TYPE_AND_PARENS);
    found =
      meta?.type === "ObjectExpression"
        ? (meta.properties.find(
            (property) => property.type === "Property" && keyName(property) === "redirect",
          ) ?? node)
        : node;
  });
  return found;
}

/** A non-computed property key. Core's `propertyName` also names `{ ["a"]: 1 }`. */
function keyName(property: Property): string | undefined {
  return property.computed ? undefined : propertyName(property.key);
}

function isReference(node: NodeOf<"Identifier">): boolean {
  const parent = parentOf(node);
  if (parent?.type === "MemberExpression") return parent.object === node || parent.computed;
  if (parent?.type === "Property")
    return parent.key !== node || parent.computed || parent.shorthand;
  if (parent?.type === "VariableDeclarator") return parent.init === node;
  return true;
}
