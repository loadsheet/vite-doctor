import { relative, resolve } from "pathe";
import type {
  ComponentUsageGraph,
  RuleContext,
  NuxtProjectInfo,
} from "../../../../../core/index.js";
import { isFrameworkApiReference } from "../../../../../core/internal/doctor-helpers/framework-calls.js";
import { expression } from "../../../../typescript/rules/local-evidence.js";
import { parseTemplateExpression } from "../../../../../core/internal/template.js";
import { tagCandidates } from "../../../../../core/internal/component-facts.js";
import { TemplateNodeType, type AnyNode } from "../../../../../core/rule-authoring.js";
import { pageNeverRendersOnServer } from "../../../../../core/internal/route-rules.js";
import { isClientOnlyPath } from "../client-only-files.js";
import { parentOf } from "../../../../../core/ast.js";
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
import {
  isReference,
  localEvidence,
  pluginProperty,
  pluginPropertyName,
  propertyName,
  topLevelDeclarations,
} from "./syntax.js";
import { COMPONENT, walkTemplate } from "./template-uses.js";

export function componentOnlyRendersOnClient(
  ctx: RuleContext,
  file: string,
  clientOnlyPage: (file: string, program: AnyNode) => boolean,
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
                  (node: AnyNode) => node?.name === binding.name && !isTypeImport(node),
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
        return statement.importKind !== "type" && specifier.importKind !== "type"
          ? [node.name]
          : [];
      return node.start >= range[0] && node.end <= range[1] ? [node.name] : [];
    }),
  );
}

function optionsComponentRegistrations(
  source: Source,
  nuxt?: NuxtProjectInfo,
): Map<string, AnyNode> {
  const registrations = new Map<string, AnyNode>();
  if (!source.template) return registrations;
  const exported = source.program.body.find(
    (node: AnyNode) => node.type === "ExportDefaultDeclaration",
  );
  let options = expression(exported?.declaration, true);
  if (
    options?.type === "CallExpression" &&
    isFrameworkApiReference(options.callee, "defineComponent", /^vue$/, nuxt)
  )
    options = expression(options.arguments[0], true);
  if (options?.type !== "ObjectExpression") return registrations;
  if (
    options.properties.some((property: AnyNode) => {
      const name = pluginPropertyName(property);
      return name === null || name === "render";
    })
  )
    return registrations;
  const components = pluginProperty(options, "components");
  if (components?.type !== "ObjectExpression") return registrations;
  for (const property of components.properties) {
    const name = pluginPropertyName(property);
    if (name === null) return new Map();
    const tag = normalizeTag(name);
    if (registrations.has(tag) || property.kind !== "init" || property.value?.type !== "Identifier")
      return new Map();
    registrations.set(tag, property.value);
  }
  return registrations;
}

function scriptUsesComponent(
  ctx: RuleContext,
  consumer: Source,
  file: string,
  registrations: Set<AnyNode>,
) {
  const evidence = localEvidence(consumer.program);
  const nuxt = callerNuxt(ctx, consumer.file);
  return (consumer.program.body as AnyNode[]).some((statement) => {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") return false;
    const path = statement.source?.value;
    const direct = typeof path === "string" && resolvesTo(ctx, path, consumer.file, file, nuxt);
    return statement.specifiers.some((specifier: AnyNode) => {
      if (specifier.importKind === "type") return false;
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
  local: AnyNode = declarationForTag(source.program, tag),
): Source | null {
  const specifier = parentOf(local);
  const statement = parentOf(specifier);
  if (local && (statement?.type !== "ImportDeclaration" || statement.importKind === "type"))
    return null;
  const path = statement?.source?.value;
  if (path && path !== "#components") {
    if (specifier.type !== "ImportDefaultSpecifier") return null;
    const child = resolveSourceImport(ctx, source, path);
    return child?.file.endsWith(".vue") ? child : null;
  }
  const name = path === "#components" ? propertyName(specifier.imported) : tag;
  if (!name || specifier?.importKind === "type") return null;
  const matches = registeredComponentFiles(ctx, name);
  return matches.length === 1 ? readSource(ctx, matches[0]!) : null;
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
function declarationForTag(program: AnyNode, tag: string): AnyNode {
  const names = tagCandidates(tag);
  const matches = topLevelDeclarations(program).filter(
    (node: AnyNode) => names.includes(node?.name) && !isTypeImport(node),
  );
  if (matches.length < 2) return matches[0];
  const kinds = matches.map((node: AnyNode) => bindingKind(program, node));
  if (kinds.includes("unknown")) return unresolvedBinding(matches);
  const constant = matches.filter((_: AnyNode, index: number) => kinds[index] === "constant");
  const tier = constant.length ? constant : matches;
  return tier.length > 1 ? unresolvedBinding(tier) : tier[0];
}

/** A tag Vue could bind to any of `candidates`: it proves neither a render nor its absence. */
function unresolvedBinding(candidates: AnyNode[]) {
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
function bindingKind(program: AnyNode, local: AnyNode): "constant" | "variable" | "unknown" {
  const parent = parentOf(local);
  const statement = parentOf(parent);
  if (statement?.type === "ImportDeclaration") {
    const source = String(statement.source?.value ?? "");
    const imported = parent.type === "ImportSpecifier" ? propertyName(parent.imported) : "default";
    return parent.type === "ImportNamespaceSpecifier" ||
      source === "vue" ||
      (imported === "default" && source.endsWith(".vue"))
      ? "constant"
      : "variable";
  }
  if (["FunctionDeclaration", "ClassDeclaration"].includes(parent?.type)) return "constant";
  if (parent?.type !== "VariableDeclarator" || parent.id !== local) return "unknown";
  if (statement?.kind !== "const") return "variable";
  let init = parent.init;
  while (/^TS(?:As|Satisfies|NonNull)Expression$/.test(init?.type ?? "")) init = init.expression;
  if (NEVER_REF.has(init?.type)) return "constant";
  if (init?.type !== "CallExpression" || init.callee?.type !== "Identifier") return "unknown";
  // Vue recognizes `reactive` and `ref` only through their import from `vue`.
  const fromVue = topLevelDeclarations(program).find(
    (node: AnyNode) =>
      node?.name === init.callee.name && parentOf(parentOf(node))?.source?.value === "vue",
  );
  if (!fromVue) return "unknown";
  return propertyName(parentOf(fromVue).imported) === "reactive" ? "constant" : "variable";
}

function isTypeImport(local: AnyNode) {
  const specifier = parentOf(local);
  return specifier?.importKind === "type" || parentOf(specifier)?.importKind === "type";
}

export function rendersComponent(
  ctx: RuleContext,
  consumer: Source,
  element: AnyNode,
  file: string,
) {
  return componentRenderMatch(ctx, consumer, element, file) !== undefined;
}

/** Whether `element` renders `file`: for certain, possibly through an unresolved tag, or not. */
function componentRenderMatch(
  ctx: RuleContext,
  consumer: Source,
  element: AnyNode,
  file: string,
): "definite" | "possible" | undefined {
  if (element.tagType !== COMPONENT) return undefined;
  const local = declarationForTag(consumer.program, element.tag);
  if (local?.type !== "UnresolvedBinding")
    return rendersDeclaration(ctx, consumer, element.tag, local, file) ? "definite" : undefined;
  return local.candidates.some((candidate: AnyNode) =>
    rendersDeclaration(ctx, consumer, element.tag, candidate, file),
  )
    ? "possible"
    : undefined;
}

function rendersDeclaration(
  ctx: RuleContext,
  consumer: Source,
  tag: string,
  local: AnyNode,
  file: string,
) {
  const child = resolveComponent(ctx, consumer, tag, local);
  if (child) return sameSource(ctx, child.file, file);
  const specifier = parentOf(local);
  if (local && parentOf(specifier)?.source?.value !== "#components") return false;
  const name = local ? propertyName(specifier.imported) : tag;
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
    const parts = match[1]!
      .replace(/(?:\.(?:client|server|global))+$/, "")
      .split("/")
      .map(normalizeTag);
    if (parts.length > 1 && parts.at(-1) === "index") parts.pop();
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
 * Whether `state.value` or `state.value.field` is falsy while Nuxt renders on the server: `state`
 * comes from `useState()` with a falsy initial value there, and every truthy write to it, in the
 * composable that returns it and in every caller of that composable, has no SSR caller.
 */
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
