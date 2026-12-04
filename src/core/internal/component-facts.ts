import type { SFCDescriptor } from "@vue/compiler-sfc";
import type { Program } from "oxc-parser";

import type { Node } from "../ast.js";
import type { ComponentFacts, SourceRange, TemplateRootNode } from "../primitives.js";
import { bindingExpression, objectMayBind } from "./component-facts-bindings.js";
import { callsIdentifier } from "./component-facts-props.js";
import {
  readAttrsReferences,
  readScriptDeclarations,
  setupComponentLookups,
  VUE_ATTRS_READERS,
} from "./component-facts-script.js";
import { walkComponentTemplate } from "./component-facts-template.js";

export type RangeOf = (start: number, end: number) => SourceRange;

export interface ComponentFactsCollector {
  /** Receives every script AST node of the File Facts walk. */
  visitScript(node: Node): void;
  /** Walks the template once; `visitAttribute` sees each static attribute for other File Facts. */
  finish(
    template: TemplateRootNode | null,
    visitAttribute: (name: string, value: string | undefined, start: number, end: number) => void,
  ): ComponentFacts;
}

/** Collects Component Facts of one SFC from the ASTs Doctor already parsed for it. */
export function createComponentFactsCollector(
  descriptor: SFCDescriptor,
  scriptAst: Program | null,
  rangeOf: RangeOf,
): ComponentFactsCollector {
  const facts: ComponentFacts = {
    inlineRouteRulesMayDisableSsr: false,
    dynamicRenders: [],
    localComponentLookupKnown: false,
    models: [],
    imports: [],
    registeredComponentImports: [],
    setupBindings: [],
    registeredComponentNames: [],
    ownLogic: false,
    ownMarkup: false,
    rootNodes: 0,
    roots: [],
    inheritAttrs: true,
    readsAttrs: false,
    nuxtAttrsReferences: [],
    comparisons: [],
    usages: [],
    slotOutlets: [],
    bindingReferences: [],
  };
  const references = new Set<string>();
  const namespaceAttrsReaders = new Set<Node>();
  let importEnd = -1;
  readScriptDeclarations(facts, descriptor, scriptAst, rangeOf);
  const lookups = setupComponentLookups(descriptor, scriptAst);
  return {
    visitScript(node) {
      if (
        node.type === "CallExpression" &&
        callsIdentifier(node, "defineRouteRules") &&
        inlineRouteRulesMayDisableSsr(node.arguments.at(0))
      )
        facts.inlineRouteRulesMayDisableSsr = true;
      if (node.type === "ImportDeclaration") {
        importEnd = node.end;
        return;
      }
      if (node.type === "Identifier" || node.type === "JSXIdentifier") {
        const lookup = lookups.get(node.name);
        if (lookup ? node !== lookup.id : node.start >= importEnd) references.add(node.name);
        return;
      }
      if (node.type === "MemberExpression" && node.object.type === "Identifier") {
        const name = node.computed
          ? node.property.type === "Literal"
            ? node.property.value
            : undefined
          : node.property.name;
        if (typeof name === "string" && VUE_ATTRS_READERS.has(name))
          namespaceAttrsReaders.add(node.object);
      }
      if (node.type === "BinaryExpression" && isEquality(node.operator)) {
        const left = memberPath(node.left);
        const right = memberPath(node.right);
        if (left && right) facts.comparisons.push({ left, right, in: "script" });
      }
    },
    finish(template, visitAttribute) {
      if (template)
        walkComponentTemplate(facts, template, references, lookups, rangeOf, visitAttribute);
      if (lookups.size) {
        const dynamicBindings = new Set(facts.dynamicRenders.map(({ binding }) => binding));
        for (const [binding, { offset }] of lookups) {
          if (dynamicBindings.has(binding) && !references.has(binding))
            (facts.templateOnlyDynamicLookups ??= []).push({ binding, offset });
        }
      }
      facts.readsAttrs ||= references.has("$attrs");
      if (!facts.readsAttrs)
        readAttrsReferences(facts, scriptAst, references, namespaceAttrsReaders);
      const imported = new Set(facts.imports.map((item) => item.local));
      facts.bindingReferences = [...references].filter((name) => imported.has(name)).sort();
      return facts;
    },
  };
}

/** Whether a `defineRouteRules()` argument may set `ssr` to anything but `true`. */
function inlineRouteRulesMayDisableSsr(argument: Node | undefined): boolean {
  let rules = argument;
  while (
    rules?.type === "TSAsExpression" ||
    rules?.type === "TSSatisfiesExpression" ||
    rules?.type === "ParenthesizedExpression"
  )
    rules = rules.expression;
  if (rules?.type !== "ObjectExpression") return true;
  for (const property of rules.properties.toReversed()) {
    if (property.type === "SpreadElement") return true;
    const { key } = property;
    if (property.computed && key.type !== "Literal") return true;
    const name =
      key.type === "Identifier" ? key.name : key.type === "Literal" ? key.value : undefined;
    if (name === "ssr") {
      const { value } = property;
      return !(value.type === "Literal" && value.value === true);
    }
  }
  return false;
}

function isEquality(operator: string): boolean {
  return operator === "===" || operator === "==" || operator === "!==" || operator === "!=";
}

function memberPath(node: Node | null | undefined): string | undefined {
  if (node?.type === "ChainExpression") return memberPath(node.expression);
  if (node?.type === "Identifier") return node.name;
  if (node?.type !== "MemberExpression" || node.computed || node.property.type !== "Identifier")
    return undefined;
  const object = memberPath(node.object);
  return object && `${object}.${node.property.name}`;
}

/** Whether an object binding may set any of `names`, or is not an object literal Doctor can read. */
export function bindingMaySet(expression: string, names: readonly string[]): boolean {
  return objectMayBind(bindingExpression(expression), (key) => names.includes(key));
}

/** Vue's prop name normalization: `active-id` and `activeId` name the same prop. */
export function camelize(name: string): string {
  return name.replace(/-(\w)/g, (_, char: string) => char.toUpperCase());
}

export function pascalCase(tag: string): string {
  const camel = camelize(tag);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

/** Names a `<script setup>` binding can have to render as `tag`. */
export function tagCandidates(tag: string): string[] {
  return [tag, camelize(tag), pascalCase(tag)];
}
