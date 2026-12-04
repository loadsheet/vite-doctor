import { relative, resolve } from "pathe";
import type { Program } from "oxc-parser";
import type {
  ComponentUsageGraph,
  RuleContext,
  NuxtProjectInfo,
  TemplateElementNode,
} from "../../../../../core/index.js";
import { isFrameworkApiReference } from "../../../../../core/internal/doctor-helpers/framework-calls.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { parseTemplateExpression } from "../../../../../core/internal/template.js";
import { tagCandidates } from "../../../../../core/internal/component-facts.js";
import { TemplateNodeType } from "../../../../../core/rule-authoring.js";
import { pageNeverRendersOnServer } from "../../../../../core/internal/route-rules.js";
import { isClientOnlyPath } from "../client-only-files.js";
import {
  defaultExportOf,
  moduleExportName,
  parentOf,
  type Node,
  type NodeOf,
  propertyName,
} from "../../../../../core/ast.js";
import { resolveSourceImport, resolvesTo } from "./module-links.js";
import {
  callerNuxt,
  MAX_DEPTH,
  moduleName,
  parsedSource,
  readSource,
  sameSource,
  type Source,
  sourceFiles,
  sourceRoot,
  vueFiles,
} from "./sources.js";
import { isReference, localEvidence, pluginProperty, topLevelDeclarations } from "./syntax.js";
import { COMPONENT, walkTemplate } from "./template-uses.js";

export function componentOnlyRendersOnClient(
  ctx: RuleContext,
  file: string,
  clientOnlyPage: (file: string, program: Program) => boolean,
): boolean {
  const seen = new Set<string>();
  function visit(component: Source, depth: number): boolean {
    if (isClientOnlyPath(component.file) || clientOnlyPage(component.file, component.program))
      return true;
    if (
      depth > MAX_DEPTH ||
      seen.has(component.file) ||
      !nuxtComponentNames(ctx, component.file).size
    )
      return false;
    seen.add(component.file);
    try {
      let found = false;
      for (const consumer of componentConsumers(ctx, component, true)) {
        const registrations = optionsComponentRegistrations(
          consumer,
          callerNuxt(ctx, consumer.file),
        );
        const match = (tag: string) =>
          componentRenderMatch(ctx, consumer, { tag, tagType: COMPONENT }, component.file);
        const renders = (tag: string) => match(tag) !== undefined;
        const declarations = topLevelDeclarations(consumer.program);
        const registeredTags = new Set(
          [...registrations]
            .filter(([, binding]) =>
              rendersDeclaration(
                ctx,
                consumer,
                binding.name,
                declarations.find(
                  (node): node is NodeOf<"Identifier"> =>
                    node?.type === "Identifier" &&
                    node.name === binding.name &&
                    !isTypeImport(node),
                ),
                component.file,
              ),
            )
            .map(([tag]) => tag),
        );
        const setupBindings = componentSetupBindings(consumer);
        let serverUse = scriptUsesComponent(
          ctx,
          consumer,
          component.file,
          new Set(registrations.values()),
        );
        walkTemplate(consumer.template?.children ?? [], false, (node, skipped) => {
          if (node.type !== TemplateNodeType.ELEMENT || node.tagType !== COMPONENT) return;
          if (node.tag === "component" || node.tag === "Component") {
            const target = node.props.find((prop) =>
              prop.type === TemplateNodeType.ATTRIBUTE
                ? prop.name === "is"
                : prop.name === "bind" && prop.arg?.isStatic && prop.arg.content === "is",
            );
            const bound = target?.type === TemplateNodeType.DIRECTIVE ? target.exp : undefined;
            const value = bound && parseTemplateExpression(bound);
            const name =
              target?.type === TemplateNodeType.ATTRIBUTE
                ? (target.value?.content ?? null)
                : value?.type === "Literal" && typeof value.value === "string"
                  ? value.value
                  : null;
            if (name === null) {
              if (
                bound &&
                (registeredTags.size ||
                  bound.content
                    .split(/[^\w-]/)
                    .some(
                      (token) =>
                        nuxtComponentNames(ctx, component.file).has(normalizeTag(token)) ||
                        renders(token),
                    ))
              )
                serverUse ||= !skipped;
              return;
            }
            const tag = normalizeTag(name);
            if (!registeredTags.has(tag)) {
              if (!registrations.has(tag) && nuxtComponentNames(ctx, component.file).has(tag))
                serverUse ||= !skipped;
              return;
            }
          } else {
            const tag = normalizeTag(node.tag);
            const setupBinding = tagCandidates(node.tag).some((name) => setupBindings.has(name));
            if (registrations.has(tag) && !setupBinding) {
              if (!registeredTags.has(tag)) return;
            } else {
              const rendered = match(node.tag);
              if (!rendered) return;
              // A possible render can rule out the proof but never complete it.
              if (rendered === "possible") {
                serverUse ||= !skipped;
                return;
              }
            }
          }
          found = true;
          serverUse ||= !skipped;
        });
        if (serverUse && !visit(consumer, depth + 1)) return false;
      }
      return found;
    } finally {
      seen.delete(component.file);
    }
  }
  const source = readSource(ctx, file);
  return source !== null && visit(source, 0);
}

function componentSetupBindings(source: Source): Set<string> {
  const range = source.setupRange;
  if (!range) return new Set();
  return new Set(
    topLevelDeclarations(source.program).flatMap((node) => {
      if (node?.type !== "Identifier") return [];
      const specifier = parentOf(node);
      const statement = parentOf(specifier);
      if (statement?.type === "ImportDeclaration")
        return statement.importKind !== "type" && !isTypeSpecifier(specifier) ? [node.name] : [];
      return node.start >= range[0] && node.end <= range[1] ? [node.name] : [];
    }),
  );
}

function optionsComponentRegistrations(
  source: Source,
  nuxt?: NuxtProjectInfo,
): Map<string, NodeOf<"Identifier">> {
  const registrations = new Map<string, NodeOf<"Identifier">>();
  if (!source.template) return registrations;
  let options: Node | undefined = expression(defaultExportOf(source.program), true);
  if (
    options?.type === "CallExpression" &&
    isFrameworkApiReference(options.callee, "defineComponent", /^vue$/, nuxt)
  )
    options = expression(options.arguments.at(0), true);
  if (options?.type !== "ObjectExpression") return registrations;
  if (
    options.properties.some((property) => {
      const name = propertyName(property);
      return name === undefined || name === "render";
    })
  )
    return registrations;
  const components = pluginProperty(options, "components");
  if (components?.type !== "ObjectExpression") return registrations;
  for (const property of components.properties) {
    const name = propertyName(property);
    // A named property is a `Property`; the type check only narrows it.
    if (name === undefined || property.type !== "Property") return new Map();
    const tag = normalizeTag(name);
    if (registrations.has(tag) || property.kind !== "init" || property.value.type !== "Identifier")
      return new Map();
    registrations.set(tag, property.value);
  }
  return registrations;
}

function scriptUsesComponent(
  ctx: RuleContext,
  consumer: Source,
  file: string,
  registrations: Set<Node>,
) {
  const evidence = localEvidence(consumer.program);
  const nuxt = callerNuxt(ctx, consumer.file);
  return consumer.program.body.some((statement) => {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") return false;
    const path = statement.source.value;
    const direct = resolvesTo(ctx, path, consumer.file, file, nuxt);
    return statement.specifiers.some((specifier) => {
      if (isTypeSpecifier(specifier)) return false;
      if (
        !direct &&
        !(
          path === "#components" &&
          rendersComponent(ctx, consumer, { tag: specifier.local.name, tagType: COMPONENT }, file)
        )
      )
        return false;
      return evidence
        .references(specifier.local)
        .some((node) => !registrations.has(node) && isReference(node));
    });
  });
}

/** Use only explicit imports and current Nuxt registrations to prove a prop is unused. */
export function resolveComponent(
  ctx: RuleContext,
  source: Source,
  tag: string,
  local: TagBinding = declarationForTag(source.program, tag),
): Source | null {
  if (local?.type === "UnresolvedBinding") return null;
  const specifier = parentOf(local);
  const statement = parentOf(specifier);
  if (local && (statement?.type !== "ImportDeclaration" || statement.importKind === "type"))
    return null;
  const path = statement?.type === "ImportDeclaration" ? statement.source.value : undefined;
  if (path && path !== "#components") {
    if (specifier?.type !== "ImportDefaultSpecifier") return null;
    const child = resolveSourceImport(ctx, source, path);
    return child?.file.endsWith(".vue") ? child : null;
  }
  const name =
    path !== "#components"
      ? tag
      : specifier?.type === "ImportSpecifier"
        ? moduleExportName(specifier.imported)
        : null;
  if (!name || isTypeSpecifier(specifier)) return null;
  const matches = registeredComponentFiles(ctx, name);
  return matches.length === 1 ? readSource(ctx, matches[0]) : null;
}

function registeredComponentFiles(ctx: RuleContext, tag: string): string[] {
  const wanted = normalizeTag(tag);
  const entries = ctx.project.nuxt?.manifest?.resolvedComponents ?? [];
  return [
    ...new Set(
      entries.flatMap(({ name, file, mode }) =>
        !file.endsWith(".vue") ||
        mode === "client" ||
        ![normalizeTag(name), `lazy${normalizeTag(name)}`].includes(wanted)
          ? []
          : [resolve(ctx.project.root, file)],
      ),
    ),
  ];
}

/**
 * The declaration Vue's compiler binds to `tag`. Vue checks binding kinds before spellings, so a
 * constant binding wins over a ref or `let` whose name is a closer spelling of the tag. When the
 * kinds do not single one out, the result is an unresolved local rather than a guess.
 */
function declarationForTag(program: Program, tag: string): TagBinding {
  const names = tagCandidates(tag);
  const matches = topLevelDeclarations(program).filter(
    (node): node is NodeOf<"Identifier"> =>
      node?.type === "Identifier" && names.includes(node.name) && !isTypeImport(node),
  );
  if (matches.length < 2) return matches.at(0);
  const kinds = matches.map((node) => bindingKind(program, node));
  if (kinds.includes("unknown")) return unresolvedBinding(matches);
  const constant = matches.filter((_, index) => kinds[index] === "constant");
  const tier = constant.length ? constant : matches;
  return tier.length > 1 ? unresolvedBinding(tier) : tier[0];
}

/** The local Vue binds a tag to, an unresolved choice between locals, or none. */
type TagBinding = NodeOf<"Identifier"> | UnresolvedBinding | undefined;

/** A tag Vue could bind to any of `candidates`: it proves neither a render nor its absence. */
interface UnresolvedBinding {
  type: "UnresolvedBinding";
  candidates: NodeOf<"Identifier">[];
}

function unresolvedBinding(candidates: NodeOf<"Identifier">[]): UnresolvedBinding {
  return { type: "UnresolvedBinding", candidates };
}

const NEVER_REF = new Set([
  "Literal",
  "TemplateLiteral",
  "ObjectExpression",
  "ArrayExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassExpression",
]);

/** Whether Vue compiles `local` as a constant setup binding, a possible ref or `let`, or neither is known. */
function bindingKind(
  program: Program,
  local: NodeOf<"Identifier">,
): "constant" | "variable" | "unknown" {
  const parent = parentOf(local);
  const statement = parentOf(parent);
  if (statement?.type === "ImportDeclaration") {
    const source = statement.source.value;
    const imported =
      parent?.type === "ImportSpecifier" ? moduleExportName(parent.imported) : "default";
    return parent?.type === "ImportNamespaceSpecifier" ||
      source === "vue" ||
      (imported === "default" && source.endsWith(".vue"))
      ? "constant"
      : "variable";
  }
  if (parent?.type === "FunctionDeclaration" || parent?.type === "ClassDeclaration")
    return "constant";
  if (parent?.type !== "VariableDeclarator" || parent.id !== local) return "unknown";
  if (statement?.type !== "VariableDeclaration" || statement.kind !== "const") return "variable";
  let init = parent.init;
  while (
    init?.type === "TSAsExpression" ||
    init?.type === "TSSatisfiesExpression" ||
    init?.type === "TSNonNullExpression"
  )
    init = init.expression;
  if (init && NEVER_REF.has(init.type)) return "constant";
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return "unknown";
  // Vue recognizes `reactive` and `ref` only through their import from `vue`.
  const callee = init.callee.name;
  const fromVue = topLevelDeclarations(program).find((node) => {
    const declaration = parentOf(parentOf(node));
    return (
      node?.type === "Identifier" &&
      node.name === callee &&
      declaration?.type === "ImportDeclaration" &&
      declaration.source.value === "vue"
    );
  });
  if (!fromVue) return "unknown";
  const specifier = parentOf(fromVue);
  return specifier?.type === "ImportSpecifier" &&
    moduleExportName(specifier.imported) === "reactive"
    ? "constant"
    : "variable";
}

function isTypeImport(local: NodeOf<"Identifier">) {
  const specifier = parentOf(local);
  const declaration = parentOf(specifier);
  return (
    isTypeSpecifier(specifier) ||
    (specifier?.type === "TSImportEqualsDeclaration" && specifier.importKind === "type") ||
    (declaration?.type === "ImportDeclaration" && declaration.importKind === "type")
  );
}

function isTypeSpecifier(specifier: Node | undefined): boolean {
  return specifier?.type === "ImportSpecifier" && specifier.importKind === "type";
}

/** The parts of a template element that pick the component it renders. */
type ComponentTag = Pick<TemplateElementNode, "tag" | "tagType">;

export function rendersComponent(
  ctx: RuleContext,
  consumer: Source,
  element: ComponentTag,
  file: string,
) {
  return componentRenderMatch(ctx, consumer, element, file) !== undefined;
}

/** Whether `element` renders `file`: for certain, possibly through an unresolved tag, or not. */
function componentRenderMatch(
  ctx: RuleContext,
  consumer: Source,
  element: ComponentTag,
  file: string,
): "definite" | "possible" | undefined {
  if (element.tagType !== COMPONENT) return undefined;
  const local = declarationForTag(consumer.program, element.tag);
  if (local?.type !== "UnresolvedBinding")
    return rendersDeclaration(ctx, consumer, element.tag, local, file) ? "definite" : undefined;
  return local.candidates.some((candidate) =>
    rendersDeclaration(ctx, consumer, element.tag, candidate, file),
  )
    ? "possible"
    : undefined;
}

function rendersDeclaration(
  ctx: RuleContext,
  consumer: Source,
  tag: string,
  local: NodeOf<"Identifier"> | undefined,
  file: string,
) {
  const child = resolveComponent(ctx, consumer, tag, local);
  if (child) return sameSource(ctx, child.file, file);
  const specifier = parentOf(local);
  const declaration = parentOf(specifier);
  if (
    local &&
    (declaration?.type !== "ImportDeclaration" || declaration.source.value !== "#components")
  )
    return false;
  const name = !local
    ? tag
    : specifier?.type === "ImportSpecifier"
      ? moduleExportName(specifier.imported)
      : null;
  if (!name) return false;
  const registered = registeredComponentFiles(ctx, name);
  if (ctx.project.nuxt?.manifest?.resolvedComponents)
    return registered.some((entry) => sameSource(ctx, entry, file));
  return nuxtComponentNames(ctx, file).has(normalizeTag(name));
}

/** SFCs whose source names the component: by Nuxt name, file name, or import path. */
export function componentConsumers(
  ctx: RuleContext,
  component: Source,
  includeModules = false,
): Source[] {
  const names = [
    ...nuxtComponentNames(ctx, component.file),
    ...(ctx.project.nuxt?.manifest?.resolvedComponents ?? []).flatMap(({ name, file }) =>
      sameSource(ctx, file, component.file) ? [normalizeTag(name)] : [],
    ),
    moduleName(component.file).toLowerCase(),
  ];
  const files = includeModules
    ? sourceFiles(ctx, sourceRoot(ctx, component.file))
    : vueFiles(ctx, component.file);
  return files.flatMap((file) => {
    if (file === component.file) return [];
    const text = ctx.fs.readText(file);
    if (!text) return [];
    const flat = text.toLowerCase().replace(/-/g, "");
    if (!names.some((name) => flat.includes(name))) return [];
    const source = parsedSource(ctx, file, text);
    return source ? [source] : [];
  });
}

export function normalizeTag(tag: string) {
  return tag.replace(/-/g, "").toLowerCase();
}

/** Names Nuxt registers for a file under `components/`, normalized, with `Lazy` variants. */
function nuxtComponentNames(ctx: RuleContext, file: string): Set<string> {
  const key = `nuxt:browser-global-callers:component-names:${file}`;
  const cached = ctx.cache.get<Set<string>>(key);
  if (cached) return cached;
  const names = new Set<string>();
  const app = ctx.project.nuxt?.appDir ?? ctx.project.root;
  const match = /^components\/(.+)\.vue$/.exec(relative(app, resolve(ctx.project.root, file)));
  if (match) {
    const parts = match[1]
      .replace(/(?:\.(?:client|server|global))+$/, "")
      .split("/")
      .map(normalizeTag);
    if (parts.length > 1 && parts.at(-1) === "index") parts.pop();
    // `split` returns at least one part, and the `index` pop above leaves one.
    const base = parts.pop()!;
    for (let index = 0; index <= parts.length; index++) {
      const prefix = parts.slice(index).join("");
      if (index === parts.length || base.startsWith(prefix))
        names.add(parts.slice(0, index).join("") + base);
    }
    for (const name of Array.from(names)) names.add(`lazy${name}`);
  }
  ctx.cache.set(key, names);
  return names;
}

/**
 * A component that only `ssr: false` pages render, directly or through other components, never
 * runs during SSR. Any other consumer, such as a layout, `app.vue` or an SSR page, keeps it
 * universal.
 */
export async function rendersOnlyInClientOnlyPages(ctx: RuleContext): Promise<boolean> {
  if (
    !ctx.project.nuxt?.manifest?.clientOnlyRoutePages?.length ||
    !nuxtComponentNames(ctx, ctx.file.path).size
  )
    return false;
  const graph = await ctx.inventory.componentUsage();
  if (
    [...graph.components.values()].some(
      (component) =>
        component.hasUnresolvedDynamicRender &&
        !pageNeverRendersOnServer(ctx.project, component.file),
    )
  )
    return false;
  if (
    graph.unresolved.some(
      ({ from, usage, clientOnlySlot }) =>
        !clientOnlySlot && usage.tag.includes(".") && !pageNeverRendersOnServer(ctx.project, from),
    )
  )
    return false;
  return rendersOnlyInClientOnlyPagesFrom(ctx, graph, ctx.file.path, new Set());
}

function rendersOnlyInClientOnlyPagesFrom(
  ctx: RuleContext,
  graph: ComponentUsageGraph,
  file: string,
  seen: Set<string>,
): boolean {
  if (pageNeverRendersOnServer(ctx.project, file)) return true;
  if (seen.has(file) || seen.size > 8 || nuxtComponentNames(ctx, file).size === 0) return false;
  const component = graph.components.get(resolve(ctx.project.root, file));
  if (!component || component.hasUntrackedImporter || component.indirectImporters.length)
    return false;
  seen.add(file);
  const consumers = component.callers;
  const clientOnly =
    consumers.length > 0 &&
    consumers.every(({ from }) => rendersOnlyInClientOnlyPagesFrom(ctx, graph, from, seen));
  seen.delete(file);
  return clientOnly;
}
