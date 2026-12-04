import { parse } from "@vue/compiler-sfc";
import { expect, test } from "vite-plus/test";
import { isNode } from "../../src/core/ast.ts";
import {
  bindingMaySet,
  createComponentFactsCollector,
} from "../../src/core/internal/component-facts.ts";
import { walkAstFacts } from "../../src/core/internal/facts.ts";
import { parseVueScriptsResult } from "../../src/core/internal/sfc.ts";
import {
  SFC_TEMPLATE_PARSE_OPTIONS,
  templateAstFromDescriptor,
} from "../../src/core/internal/template.ts";

/** Component Facts of one SFC, run the way the file facts walk runs them. */
function factsOf(source: string) {
  const { descriptor } = parse(source, {
    filename: "app.vue",
    sourceMap: false,
    templateParseOptions: SFC_TEMPLATE_PARSE_OPTIONS,
  });
  const { ast } = parseVueScriptsResult("app.vue", descriptor, source);
  const collector = createComponentFactsCollector(descriptor, ast, (start, end) => ({
    start,
    end,
    line: 0,
    column: 0,
  }));
  walkAstFacts(ast, (node) => {
    if (isNode(node)) collector.visitScript(node);
  });
  return collector.finish(templateAstFromDescriptor(descriptor), () => {});
}

/** The facts with source ranges dropped, so each expectation reads as data. */
function view(value: unknown): unknown {
  const text = JSON.stringify(value, (key, item: unknown) => (key === "range" ? undefined : item));
  return text === undefined ? "undefined" : JSON.parse(text);
}

const script = (body: string, options = "") =>
  `<script setup lang="ts">\n${body}\n</script>${options}`;

test("reads runtime prop keys", () => {
  const read = (body: string) => view(factsOf(script(body)).props);
  expect({
    plain: read(`defineProps({ a: String, "b-c": [Boolean, Number], d: null })`),
    optionObjects: read(
      "defineProps({ a: { type: Boolean }, b: { default: `x` }, c: { default: 'y' as const }, d: { default: 'z' }, e: { type: [Boolean, String], default: 1 } })",
    ),
    array: read(`defineProps(["a-b", "c"])`),
    arrayWithTemplate: read("defineProps([`a`])"),
    computedString: read(`defineProps({ a: String, ["d"]: String })`),
    computedTemplate: read("defineProps({ [`d`]: String })"),
    numberKey: read(`defineProps({ 1: String })`),
    spread: read(`defineProps({ ...other })`),
    none: read(`defineProps()`),
    reference: read(`defineProps(shared)`),
    wrapped: read(`defineProps({ a: ({ type: Boolean }) as any, b: (String) as any })`),
  }).toMatchInlineSnapshot(`
    {
      "array": [
        {
          "default": false,
          "name": "aB",
          "omittedValue": "undefined",
        },
        {
          "default": false,
          "name": "c",
          "omittedValue": "undefined",
        },
      ],
      "arrayWithTemplate": "undefined",
      "computedString": "undefined",
      "computedTemplate": "undefined",
      "none": [],
      "numberKey": "undefined",
      "optionObjects": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
        {
          "default": true,
          "defaultValue": "x",
          "name": "b",
          "omittedValue": "default",
        },
        {
          "default": true,
          "name": "c",
          "omittedValue": "default",
        },
        {
          "default": true,
          "defaultValue": "z",
          "name": "d",
          "omittedValue": "default",
        },
        {
          "default": true,
          "name": "e",
          "omittedValue": "default",
        },
      ],
      "plain": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "undefined",
        },
        {
          "default": false,
          "name": "bC",
          "omittedValue": "false",
        },
        {
          "default": false,
          "name": "d",
          "omittedValue": "undefined",
        },
      ],
      "reference": "undefined",
      "spread": "undefined",
      "wrapped": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
        {
          "default": false,
          "name": "b",
          "omittedValue": "undefined",
        },
      ],
    }
  `);
});

test("reads type-based prop keys", () => {
  const read = (body: string) => view(factsOf(script(body)).props);
  expect({
    members: read(
      `defineProps<{ a: string; "b-c"?: boolean; m(): void; n?: number | null; o: "x" | 1 }>()`,
    ),
    computedString: read(`defineProps<{ a: string; ["d"]: number }>()`),
    numberKey: read(`defineProps<{ 1: string }>()`),
    intersection: read(
      `interface Base { a?: boolean }\ntype Own = { b: string }\ndefineProps<Base & Own>()`,
    ),
    extended: read(
      `interface Base { a?: boolean }\ninterface Props extends Base { b: string }\ndefineProps<Props>()`,
    ),
    exportedType: read(`export type Props = { a: boolean }\ndefineProps<Props>()`),
    generic: read(`type Props<T> = { a: T }\ndefineProps<Props<string>>()`),
    alias: read(
      `type Flag = boolean\ntype Props = { a: Flag; b?: Flag | undefined }\ndefineProps<Props>()`,
    ),
    indexSignature: read(`defineProps<{ [key: string]: string }>()`),
    defaults: read(
      "withDefaults(defineProps<{ a?: string; b?: boolean; c?: number }>(), { a: `x`, b: false })",
    ),
    defaultsReference: read(`withDefaults(defineProps<{ a?: string }>(), defaultValues)`),
    duplicate: read(`type Props = { a: string } & { a: number }\ndefineProps<Props>()`),
  }).toMatchInlineSnapshot(`
    {
      "alias": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
        {
          "default": false,
          "name": "b",
          "omittedValue": "false",
        },
      ],
      "computedString": "undefined",
      "defaults": [
        {
          "default": true,
          "defaultValue": "x",
          "name": "a",
          "omittedValue": "default",
        },
        {
          "default": true,
          "name": "b",
          "omittedValue": "default",
        },
        {
          "default": false,
          "name": "c",
          "omittedValue": "undefined",
        },
      ],
      "defaultsReference": "undefined",
      "duplicate": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "undefined",
        },
      ],
      "exportedType": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
      ],
      "extended": [
        {
          "default": false,
          "name": "b",
          "omittedValue": "undefined",
        },
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
      ],
      "generic": "undefined",
      "indexSignature": "undefined",
      "intersection": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "false",
        },
        {
          "default": false,
          "name": "b",
          "omittedValue": "undefined",
        },
      ],
      "members": [
        {
          "default": false,
          "name": "a",
          "omittedValue": "undefined",
        },
        {
          "default": false,
          "name": "bC",
          "omittedValue": "false",
        },
        {
          "default": false,
          "name": "m",
        },
        {
          "default": false,
          "name": "n",
          "omittedValue": "undefined",
        },
        {
          "default": false,
          "name": "o",
          "omittedValue": "undefined",
        },
      ],
      "numberKey": "undefined",
    }
  `);
});

test("reads destructured props", () => {
  const facts = (body: string) => {
    const { props, propsBinding, propAliases } = factsOf(script(body));
    return view({ props, propsBinding, propAliases });
  };
  expect({
    aliases: facts(
      "const { a = 'x', b: bb = `y`, 'c-d': cd, ...rest } = defineProps<{ a?: string; b?: string; 'c-d'?: string }>()",
    ),
    computedKey: facts(`const { [key]: v } = defineProps<{ a?: string }>()`),
    binding: facts(`const props = defineProps<{ a?: string }>()`),
    withDefaults: facts(
      `const { a = 'x' } = withDefaults(defineProps<{ a?: string }>(), { a: 'y' })`,
    ),
  }).toMatchInlineSnapshot(`
    {
      "aliases": {
        "propAliases": {
          "a": "a",
          "bb": "b",
          "cd": "cD",
        },
        "props": [
          {
            "default": true,
            "defaultValue": "x",
            "name": "a",
            "omittedValue": "default",
          },
          {
            "default": true,
            "defaultValue": "y",
            "name": "b",
            "omittedValue": "default",
          },
          {
            "default": false,
            "name": "cD",
            "omittedValue": "undefined",
          },
        ],
        "propsBinding": "rest",
      },
      "binding": {
        "props": [
          {
            "default": false,
            "name": "a",
            "omittedValue": "undefined",
          },
        ],
        "propsBinding": "props",
      },
      "computedKey": {
        "propAliases": {},
      },
      "withDefaults": {
        "propAliases": {
          "a": "a",
        },
        "props": [
          {
            "default": true,
            "defaultValue": "y",
            "localFallback": true,
            "name": "a",
            "omittedValue": "default",
          },
        ],
      },
    }
  `);
});

test("reads declared emits", () => {
  const read = (body: string) => view(factsOf(script(body)).emits);
  expect({
    array: read(`defineEmits(["a", "b"])`),
    arrayWithTemplate: read("defineEmits([`a`])"),
    object: read(`defineEmits({ a: null, "b-c": () => true })`),
    computedObject: read(`defineEmits({ ["a"]: null })`),
    callSignatures: read(`defineEmits<{ (e: "a" | "b"): void; (e: "c"): void; d: [] }>()`),
    computedMember: read(`defineEmits<{ ["a"]: [] }>()`),
    shorthandCall: read(`defineEmits<(e: "a") => void>()`),
    zeroArguments: read(`defineEmits()`),
    reference: read(`defineEmits(list)`),
    none: view(factsOf(script(`const x = 1`)).emits),
  }).toMatchInlineSnapshot(`
    {
      "array": [
        "a",
        "b",
      ],
      "arrayWithTemplate": "undefined",
      "callSignatures": [
        "a",
        "b",
        "c",
        "d",
      ],
      "computedMember": "undefined",
      "computedObject": "undefined",
      "none": [],
      "object": [
        "a",
        "b-c",
      ],
      "reference": "undefined",
      "shorthandCall": "undefined",
      "zeroArguments": [],
    }
  `);
});

test("reads models", () => {
  expect(
    view(
      factsOf(
        script(
          `const a = defineModel()\nconst b = defineModel("title", { default: "x" })\ndefineModel({ default: 1 })\nconst c = defineModel<string>("count")\ndefineModel("template" + 1)`,
        ),
      ).models,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "binding": "a",
        "default": false,
        "name": "modelValue",
      },
      {
        "binding": "b",
        "default": true,
        "name": "title",
      },
      {
        "default": true,
        "name": "modelValue",
      },
      {
        "binding": "c",
        "default": false,
        "name": "count",
      },
      {
        "default": false,
        "name": "modelValue",
      },
    ]
  `);
});

test("reads component options", () => {
  const read = (source: string) => {
    const { inheritAttrs, runtimeComponentName, localComponents, localComponentLookupKnown } =
      factsOf(source);
    return view({ inheritAttrs, runtimeComponentName, localComponents, localComponentLookupKnown });
  };
  const options = (body: string) => `<script lang="ts">\nexport default ${body}\n</script>`;
  expect({
    plain: read(
      options(`{ name: "N", inheritAttrs: false, components: { A, ["B"]: B, "c-d": C } }`),
    ),
    computedString: read(options(`{ ["inheritAttrs"]: false }`)),
    computedTemplate: read(options("{ [`inheritAttrs`]: false }")),
    computedIdentifier: read(options(`{ [key]: 1 }`)),
    numberKey: read(options(`{ 1: 2, inheritAttrs: false }`)),
    spread: read(options(`{ ...base, name: "N" }`)),
    spreadLast: read(options(`{ name: "N", ...base }`)),
    spreadKnown: read(options(`{ ...{ inheritAttrs: false } }`)),
    defineComponent: read(options(`defineComponent({ name: "D", inheritAttrs: false })`)),
    defineComponentWrapped: read(
      options(`(defineComponent({ name: "D", inheritAttrs: false }) as any)`),
    ),
    satisfies: read(options(`{ name: "S" } satisfies Options`)),
    nonNull: read(options(`{ name: "S" }!`)),
    mixins: read(options(`{ mixins: [a] }`)),
    extendsOption: read(options(`{ extends: base }`)),
    templateName: read(options("{ name: `T` }")),
    dynamicName: read(options(`{ name: dynamic }`)),
    registryIdentifier: read(
      options(`{ components: registry }`).replace(
        "export default",
        "const registry = { A, B }\nexport default",
      ),
    ),
    registryLet: read(
      options(`{ components: registry }`).replace(
        "export default",
        "let registry = { A }\nexport default",
      ),
    ),
    registryComputed: read(options(`{ components: { [key]: A, B } }`)),
    registryWrapped: read(options(`{ components: ({ A }) as any }`)),
    setupOptions: read(script(`defineOptions({ name: "O", inheritAttrs: false })`)),
    setupOverrides: read(
      script(
        `defineOptions({ inheritAttrs: false })`,
        `<script lang="ts">export default { inheritAttrs: true, name: "P" }</script>`,
      ),
    ),
    srcScript: read(`<script src="./a.ts"></script>`),
  }).toMatchInlineSnapshot(`
    {
      "computedIdentifier": {
        "localComponentLookupKnown": false,
      },
      "computedString": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
      },
      "computedTemplate": {
        "localComponentLookupKnown": false,
      },
      "defineComponent": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "D",
      },
      "defineComponentWrapped": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "D",
      },
      "dynamicName": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
      },
      "extendsOption": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
      },
      "mixins": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
      },
      "nonNull": {
        "inheritAttrs": true,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "S",
      },
      "numberKey": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
      },
      "plain": {
        "inheritAttrs": false,
        "localComponentLookupKnown": false,
        "localComponents": [
          "A",
          "c-d",
        ],
        "runtimeComponentName": "N",
      },
      "registryComputed": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
        "localComponents": [
          "B",
        ],
      },
      "registryIdentifier": {
        "inheritAttrs": true,
        "localComponentLookupKnown": true,
        "localComponents": [
          "A",
          "B",
        ],
      },
      "registryLet": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
      },
      "registryWrapped": {
        "inheritAttrs": true,
        "localComponentLookupKnown": true,
        "localComponents": [
          "A",
        ],
      },
      "satisfies": {
        "inheritAttrs": true,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "S",
      },
      "setupOptions": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "O",
      },
      "setupOverrides": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
        "runtimeComponentName": "P",
      },
      "spread": {
        "localComponentLookupKnown": false,
        "runtimeComponentName": "N",
      },
      "spreadKnown": {
        "inheritAttrs": false,
        "localComponentLookupKnown": true,
      },
      "spreadLast": {
        "localComponentLookupKnown": false,
      },
      "srcScript": {
        "localComponentLookupKnown": false,
      },
      "templateName": {
        "inheritAttrs": true,
        "localComponentLookupKnown": false,
      },
    }
  `);
});

test("reads the doctor option", () => {
  const read = (body: string) => view(factsOf(script(body)).doctorOption);
  expect({
    literals: read(
      "defineOptions({ doctor: { a: [1, -2, 's', `t`, null, true], b: { c: 1 }, 'd-e': false } })",
    ),
    wrapped: read(`defineOptions({ doctor: ({ a: 1 }) as any })`),
    computedString: read(`defineOptions({ doctor: { ["a"]: 1 } })`),
    computedTemplate: read("defineOptions({ doctor: { [`a`]: 1 } })"),
    computedIdentifier: read(`defineOptions({ doctor: { [k]: 1 } })`),
    spread: read(`defineOptions({ doctor: { a: 1, ...rest } })`),
    method: read(`defineOptions({ doctor: { a() {} } })`),
    regex: read(`defineOptions({ doctor: { a: /x/ } })`),
    bigint: read(`defineOptions({ doctor: { a: 1n } })`),
    hole: read(`defineOptions({ doctor: [1, , 2] })`),
    arraySpread: read(`defineOptions({ doctor: [...x] })`),
    reference: read(`defineOptions({ doctor: shared })`),
    overridden: read(`defineOptions({ doctor: { a: 1 }, ...other })`),
    overriddenByComputed: read(`defineOptions({ doctor: { a: 1 }, [k]: 2 })`),
    negative: read(`defineOptions({ doctor: -x })`),
  }).toMatchInlineSnapshot(`
    {
      "arraySpread": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 54,
          "line": 0,
          "start": 50,
        },
      },
      "bigint": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 56,
          "line": 0,
          "start": 54,
        },
      },
      "computedIdentifier": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 57,
          "line": 0,
          "start": 51,
        },
      },
      "computedString": {
        "value": {
          "a": 1,
        },
      },
      "computedTemplate": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 59,
          "line": 0,
          "start": 51,
        },
      },
      "hole": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 57,
          "line": 0,
          "start": 49,
        },
      },
      "literals": {
        "value": {
          "a": [
            1,
            -2,
            "s",
            "t",
            null,
            true,
          ],
          "b": {
            "c": 1,
          },
          "d-e": false,
        },
      },
      "method": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 57,
          "line": 0,
          "start": 51,
        },
      },
      "negative": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 51,
          "line": 0,
          "start": 49,
        },
      },
      "overridden": {
        "cause": "overridden",
        "unreadable": {
          "column": 0,
          "end": 67,
          "line": 0,
          "start": 62,
        },
      },
      "overriddenByComputed": {
        "cause": "overridden",
        "unreadable": {
          "column": 0,
          "end": 65,
          "line": 0,
          "start": 59,
        },
      },
      "reference": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 55,
          "line": 0,
          "start": 49,
        },
      },
      "regex": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 57,
          "line": 0,
          "start": 54,
        },
      },
      "spread": {
        "cause": "computed",
        "unreadable": {
          "column": 0,
          "end": 64,
          "line": 0,
          "start": 57,
        },
      },
      "wrapped": {
        "value": {
          "a": 1,
        },
      },
    }
  `);
});

test("decides whether an inline route rule may disable SSR", () => {
  const read = (body: string) =>
    factsOf(script(`defineRouteRules(${body})`)).inlineRouteRulesMayDisableSsr;
  expect({
    disabled: read(`{ ssr: false }`),
    enabled: read(`{ ssr: true }`),
    other: read(`{ prerender: true }`),
    asCast: read(`{ ssr: true } as Rules`),
    satisfies: read(`{ ssr: true } satisfies Rules`),
    parens: read(`({ ssr: true })`),
    nonNull: read(`{ ssr: true }!`),
    typeAssertion: read(`<Rules>{ ssr: true }`),
    computedString: read(`{ ["ssr"]: true }`),
    computedTemplate: read("{ [`ssr`]: true }"),
    computedIdentifier: read(`{ [key]: true }`),
    stringKey: read(`{ "ssr": true }`),
    spreadFirst: read(`{ ...base, ssr: true }`),
    spreadLast: read(`{ ssr: true, ...base }`),
    laterWins: read(`{ ssr: false, ssr: true }`),
    method: read(`{ ssr() {} }`),
    reference: read(`rules`),
    zeroArguments: read(``),
    empty: read(`{}`),
  }).toMatchInlineSnapshot(`
    {
      "asCast": false,
      "computedIdentifier": true,
      "computedString": false,
      "computedTemplate": false,
      "disabled": true,
      "empty": false,
      "enabled": false,
      "laterWins": false,
      "method": true,
      "nonNull": false,
      "other": false,
      "parens": false,
      "reference": true,
      "satisfies": false,
      "spreadFirst": false,
      "spreadLast": true,
      "stringKey": false,
      "typeAssertion": false,
      "zeroArguments": true,
    }
  `);
  expect(
    factsOf(script(`const x = rules.defineRouteRules({ ssr: false })`))
      .inlineRouteRulesMayDisableSsr,
  ).toBe(false);
});

test("reads imports, bindings and ownership of script code", () => {
  const read = (source: string) => {
    const {
      imports,
      registeredComponentImports,
      setupBindings,
      ownLogic,
      registeredComponentNames,
    } = factsOf(source);
    return view({
      imports,
      registeredComponentImports,
      setupBindings,
      ownLogic,
      registeredComponentNames,
    });
  };
  expect({
    imports: read(
      script(
        `import A from "./a.vue"\nimport * as ns from "ns"\nimport { b, c as d, type E, "str-name" as f } from "x"\nimport type G from "g"\nconst { h, i: [j], ...k } = foo()\nfunction l() {}\nclass M {}`,
      ),
    ),
    registry: read(
      script(
        `import A from "./a.vue"\nimport { B } from "./b"`,
        `<script lang="ts">export default { components: { A, ["B"]: B, C: A } }</script>`,
      ),
    ),
    registryUnknownKey: read(
      script(
        `import A from "./a.vue"`,
        `<script lang="ts">export default { components: { A, [key]: A } }</script>`,
      ),
    ),
    typeOnly: read(
      script(`interface P { a: 1 }\nexport type Q = 1\nexport type { R }\ndeclare module "x" {}`),
    ),
    optionsOnly: read(
      `<script lang="ts">export default { name: "x", inheritAttrs: false }</script>`,
    ),
    optionsWithLogic: read(
      `<script lang="ts">export default { name: "x", data() { return {} } }</script>`,
    ),
    optionsComputed: read(`<script lang="ts">export default { [name]: "x" }</script>`),
    macroOnly: read(
      script(`const props = defineProps<{ a: 1 }>()\nconst emit = defineEmits(["a"])`),
    ),
    macroWithLogic: read(script(`const props = defineProps<{ a: 1 }>()\nconst x = props.a + 1`)),
    mixedDeclaration: read(script(`const a = defineProps(), b = 1`)),
    plainScriptCode: read(
      `<script lang="ts">const a = 1</script>` + script(`defineProps<{ a: 1 }>()`),
    ),
  }).toMatchInlineSnapshot(`
    {
      "imports": {
        "imports": [
          {
            "imported": "default",
            "local": "A",
            "source": "./a.vue",
          },
          {
            "imported": "*",
            "local": "ns",
            "source": "ns",
          },
          {
            "imported": "b",
            "local": "b",
            "source": "x",
          },
          {
            "imported": "c",
            "local": "d",
            "source": "x",
          },
          {
            "imported": "str-name",
            "local": "f",
            "source": "x",
          },
        ],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [
          "h",
          "j",
          "k",
          "l",
          "M",
        ],
      },
      "macroOnly": {
        "imports": [],
        "ownLogic": false,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [
          "props",
          "emit",
        ],
      },
      "macroWithLogic": {
        "imports": [],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [
          "props",
          "x",
        ],
      },
      "mixedDeclaration": {
        "imports": [],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [
          "a",
          "b",
        ],
      },
      "optionsComputed": {
        "imports": [],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [],
      },
      "optionsOnly": {
        "imports": [],
        "ownLogic": false,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [],
      },
      "optionsWithLogic": {
        "imports": [],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [],
      },
      "plainScriptCode": {
        "imports": [],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [],
      },
      "registry": {
        "imports": [
          {
            "imported": "default",
            "local": "A",
            "source": "./a.vue",
          },
          {
            "imported": "B",
            "local": "B",
            "source": "./b",
          },
        ],
        "ownLogic": true,
        "registeredComponentImports": [
          {
            "imported": "default",
            "local": "A",
            "source": "./a.vue",
          },
          {
            "imported": "B",
            "local": "B",
            "source": "./b",
          },
          {
            "imported": "default",
            "local": "C",
            "source": "./a.vue",
          },
        ],
        "registeredComponentNames": [
          "A",
          "B",
          "C",
        ],
        "setupBindings": [],
      },
      "registryUnknownKey": {
        "imports": [
          {
            "imported": "default",
            "local": "A",
            "source": "./a.vue",
          },
        ],
        "ownLogic": true,
        "registeredComponentImports": [],
        "registeredComponentNames": [
          "A",
        ],
        "setupBindings": [],
      },
      "typeOnly": {
        "imports": [],
        "ownLogic": false,
        "registeredComponentImports": [],
        "registeredComponentNames": [],
        "setupBindings": [],
      },
    }
  `);
});

test("reads attrs readers in script", () => {
  const read = (body: string) => {
    const { readsAttrs, nuxtAttrsReferences } = factsOf(script(body));
    return { readsAttrs, nuxtAttrsReferences };
  };
  expect({
    named: read(`import { useAttrs } from "vue"\nuseAttrs()`),
    renamed: read(`import { useAttrs as ua } from "vue"\nua()`),
    stringImported: read(`import { "useAttrs" as ua } from "vue"\nua()`),
    unused: read(`import { useAttrs } from "vue"`),
    namespace: read(`import * as V from "vue"\nV.useAttrs()`),
    namespaceOptional: read(`import * as V from "vue"\nV?.useAttrs?.()`),
    namespaceComputed: read(`import * as V from "vue"\nV["useAttrs"]()`),
    namespaceOther: read(`import * as V from "vue"\nV.ref()`),
    typeImport: read(`import type { useAttrs } from "vue"\nuseAttrs()`),
    inlineTypeImport: read(`import { type useAttrs } from "vue"\nuseAttrs()`),
    nuxtExplicit: read(`import { useAttrs } from "#imports"\nuseAttrs()`),
    nuxtRenamed: read(`import { getCurrentInstance as gci } from "#imports"\ngci()`),
    implicit: read(`useAttrs()\ngetCurrentInstance()`),
    shadowed: read(`function f(useAttrs) { useAttrs() }`),
    templateAttrs: view(factsOf(script(``, `<template><div :a="$attrs" /></template>`)).readsAttrs),
  }).toMatchInlineSnapshot(`
    {
      "implicit": {
        "nuxtAttrsReferences": [
          {
            "explicit": false,
            "name": "useAttrs",
          },
          {
            "explicit": false,
            "name": "getCurrentInstance",
          },
        ],
        "readsAttrs": false,
      },
      "inlineTypeImport": {
        "nuxtAttrsReferences": [],
        "readsAttrs": false,
      },
      "named": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "namespace": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "namespaceComputed": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "namespaceOptional": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "namespaceOther": {
        "nuxtAttrsReferences": [],
        "readsAttrs": false,
      },
      "nuxtExplicit": {
        "nuxtAttrsReferences": [
          {
            "explicit": true,
            "name": "useAttrs",
          },
        ],
        "readsAttrs": false,
      },
      "nuxtRenamed": {
        "nuxtAttrsReferences": [
          {
            "explicit": true,
            "name": "getCurrentInstance",
          },
        ],
        "readsAttrs": false,
      },
      "renamed": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "shadowed": {
        "nuxtAttrsReferences": [],
        "readsAttrs": false,
      },
      "stringImported": {
        "nuxtAttrsReferences": [],
        "readsAttrs": true,
      },
      "templateAttrs": true,
      "typeImport": {
        "nuxtAttrsReferences": [],
        "readsAttrs": false,
      },
      "unused": {
        "nuxtAttrsReferences": [],
        "readsAttrs": false,
      },
    }
  `);
});

test("reads comparisons in script and template", () => {
  const facts = factsOf(
    script(
      `if (a.b === c?.d) {}\nif (x == y) {}\nif (a["b"] === c) {}\nif ((a.b) !== c.d.e) {}\nif (a?.b?.c != (d)) {}\nif (f() === g) {}\nif (a < b) {}`,
      `<template><i :k="id === props?.activeId" @click="a.b !== c.d">{{ p == q.r }}</i></template>`,
    ),
  );
  expect(facts.comparisons).toMatchInlineSnapshot(`
    [
      {
        "in": "script",
        "left": "a.b",
        "right": "c.d",
      },
      {
        "in": "script",
        "left": "x",
        "right": "y",
      },
      {
        "in": "template",
        "left": "id",
        "right": "props.activeId",
      },
      {
        "in": "template",
        "left": "a.b",
        "right": "c.d",
      },
      {
        "in": "template",
        "left": "p",
        "right": "q.r",
      },
    ]
  `);
});

test("reads references to imports", () => {
  expect(
    factsOf(
      script(
        `import A from "./a.vue"\nimport B from "./b.vue"\nimport { C, D } from "x"\nconst x = C\nfunction f(D) { return D }`,
        `<template><A /><div :b="B" /></template>`,
      ),
    ).bindingReferences,
  ).toMatchInlineSnapshot(`
    [
      "B",
      "C",
      "D",
    ]
  `);
});

test("reads dynamic component renders", () => {
  const read = (template: string, body = "") => {
    const { dynamicRenders, templateOnlyDynamicLookups } = factsOf(
      script(`import Foo from "./foo.vue"\n${body}`, `<template>${template}</template>`),
    );
    return view({ dynamicRenders, templateOnlyDynamicLookups });
  };
  expect({
    binding: read(`<component :is="Foo" />`),
    staticIs: read(`<component is="Foo" />`),
    literal: read(`<component :is="'bar'" />`),
    template: read('<component :is="`bar`" />'),
    shorthand: read(`<component :is />`),
    upperCase: read(`<Component :is="Foo" />`),
    expression: read(`<component :is="a ? Foo : Bar" />`),
    scoped: read(`<ul><li v-for="Foo in list"><component :is="Foo" /></li></ul>`),
    lookup: read(`<component :is="Dyn" />`, `const Dyn = resolveComponent("Dyn")`),
    lookupReferenced: read(
      `<component :is="Dyn" /><p>{{ Dyn }}</p>`,
      `const Dyn = resolveComponent("Dyn")`,
    ),
    plainTag: read(`<div is="Foo" />`),
  }).toMatchInlineSnapshot(`
    {
      "binding": {
        "dynamicRenders": [
          {
            "binding": "Foo",
            "wrappers": [],
          },
        ],
      },
      "expression": {
        "dynamicRenders": [
          {
            "wrappers": [],
          },
        ],
      },
      "literal": {
        "dynamicRenders": [
          {
            "name": "bar",
            "wrappers": [],
          },
        ],
      },
      "lookup": {
        "dynamicRenders": [
          {
            "binding": "Dyn",
            "wrappers": [],
          },
        ],
        "templateOnlyDynamicLookups": [
          {
            "binding": "Dyn",
            "offset": 65,
          },
        ],
      },
      "lookupReferenced": {
        "dynamicRenders": [
          {
            "binding": "Dyn",
            "wrappers": [],
          },
        ],
      },
      "plainTag": {
        "dynamicRenders": [],
      },
      "scoped": {
        "dynamicRenders": [
          {
            "wrappers": [],
          },
        ],
      },
      "shorthand": {
        "dynamicRenders": [
          {
            "binding": "is",
            "wrappers": [],
          },
        ],
      },
      "staticIs": {
        "dynamicRenders": [
          {
            "name": "Foo",
            "wrappers": [],
          },
        ],
      },
      "template": {
        "dynamicRenders": [
          {
            "wrappers": [],
          },
        ],
      },
      "upperCase": {
        "dynamicRenders": [
          {
            "binding": "Foo",
            "wrappers": [],
          },
        ],
      },
    }
  `);
});

test("reads slot outlets", () => {
  const read = (template: string) =>
    view(factsOf(script(``, `<template>${template}</template>`)).slotOutlets);
  expect({
    default: read(`<slot />`),
    named: read(`<slot name="x" />`),
    emptyName: read(`<slot name="" />`),
    dynamicName: read(`<slot :name="n" />`),
    dynamicArgument: read(`<slot :[arg]="n" />`),
    otherBinding: read(`<slot :other="n" />`),
    spreadObject: read(`<slot v-bind="{ other: 1 }" />`),
    spreadName: read(`<slot v-bind="{ name: 'a' }" />`),
    spreadComputedString: read(`<slot v-bind="{ ['name']: 'a' }" />`),
    spreadComputedTemplate: read("<slot v-bind=\"{ [`name`]: 'a' }\" />"),
    spreadReference: read(`<slot v-bind="props" />`),
    spreadWrapped: read(`<slot v-bind="({ other: 1 }) as any" />`),
    spreadEmpty: read(`<slot v-bind />`),
    fallbackContent: read(`<slot><Foo /></slot>`),
  }).toMatchInlineSnapshot(`
    {
      "default": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
      "dynamicArgument": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "dynamicName": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "emptyName": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
      "fallbackContent": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
      "named": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "x",
        },
      ],
      "otherBinding": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
      "spreadComputedString": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "spreadComputedTemplate": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "spreadEmpty": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "spreadName": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "spreadObject": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
      "spreadReference": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": null,
        },
      ],
      "spreadWrapped": [
        {
          "builtInHosts": [],
          "conditional": false,
          "inFor": false,
          "name": "default",
        },
      ],
    }
  `);
});

test("marks usages that may not render", () => {
  const read = (template: string) =>
    factsOf(script(``, `<template>${template}</template>`)).usages.map(({ tag, conditional }) => ({
      tag,
      conditional,
    }));
  expect({
    plain: read(`<Foo />`),
    vIf: read(`<Foo v-if="a" />`),
    vShow: read(`<Foo v-show="a" />`),
    hiddenAttribute: read(`<Foo hidden />`),
    popover: read(`<Foo popover />`),
    style: read(`<Foo style="color: red" />`),
    emptyStyle: read(`<Foo style=" " />`),
    hidingClass: read(`<Foo class="a lg:hidden" />`),
    importantClass: read(`<Foo class="!hidden" />`),
    srOnly: read(`<Foo class="sr-only" />`),
    plainClass: read(`<Foo class="a b" />`),
    hiddenFalse: read(`<Foo :hidden="false" />`),
    hiddenEmptyString: read(`<Foo :hidden="''" />`),
    hiddenNull: read(`<Foo :hidden="null" />`),
    hiddenExpression: read(`<Foo :hidden="a" />`),
    hiddenProp: read(`<Foo :hidden.prop="false" />`),
    hiddenAttr: read(`<Foo :hidden.attr="false" />`),
    styleNull: read(`<Foo :style="null" />`),
    styleObject: read(`<Foo :style="{ a: 1 }" />`),
    classString: read(`<Foo :class="'sr-only'" />`),
    classPlainString: read(`<Foo :class="'a'" />`),
    classTemplate: read('<Foo :class="`hidden`" />'),
    classWrapped: read(`<Foo :class="('hidden') as any" />`),
    classArray: read(`<Foo :class="['a', cond && 'hidden']" />`),
    classArrayPlain: read(`<Foo :class="['a', null]" />`),
    classArrayHole: read(`<Foo :class="['a', , 'b']" />`),
    classObject: read(`<Foo :class="{ hidden: cond }" />`),
    classObjectFalse: read(`<Foo :class="{ hidden: false }" />`),
    classObjectPlain: read(`<Foo :class="{ a: cond }" />`),
    classObjectSpread: read(`<Foo :class="{ ...rest }" />`),
    classObjectComputed: read(`<Foo :class="{ [k]: false }" />`),
    classObjectComputedString: read(`<Foo :class="{ ['hidden']: cond }" />`),
    classExpression: read(`<Foo :class="a" />`),
    classFalsy: read(`<Foo :class="null" />`),
    classConditional: read(`<Foo :class="cond ? 'a' : 'b'" />`),
    classProp: read(`<Foo :class.prop="'a'" />`),
    camel: read(`<Foo :Hidden.camel="false" />`),
    dynamicArgument: read(`<Foo :[arg]="a" />`),
    otherBinding: read(`<Foo :other="a" />`),
    spreadObject: read(`<Foo v-bind="{ class: 'a' }" />`),
    spreadHidden: read(`<Foo v-bind="{ hidden: false }" />`),
    spreadComputedString: read(`<Foo v-bind="{ ['hidden']: false }" />`),
    spreadComputedTemplate: read('<Foo v-bind="{ [`hidden`]: false }" />'),
    spreadOther: read(`<Foo v-bind="{ other: 1 }" />`),
    spreadNested: read(`<Foo v-bind="{ ...{ other: 1 } }" />`),
    spreadReference: read(`<Foo v-bind="attrs" />`),
    spreadWrapped: read(`<Foo v-bind="({ other: 1 }) as any" />`),
    spreadEmpty: read(`<Foo v-bind />`),
    dialog: read(`<dialog><Foo /></dialog>`),
    details: read(`<DETAILS><Foo /></DETAILS>`),
    inHidden: read(`<div hidden><Foo /></div>`),
    elementClass: read(`<div class="hidden"><Foo /></div>`),
    slotFallback: read(`<slot><Foo /></slot>`),
    templateIf: read(`<template v-if="a"><Foo /></template>`),
    builtIn: read(`<KeepAlive hidden><Foo /></KeepAlive>`),
  }).toMatchInlineSnapshot(`
    {
      "builtIn": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "camel": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classArray": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classArrayHole": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classArrayPlain": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classConditional": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classExpression": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classFalsy": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classObject": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classObjectComputed": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classObjectComputedString": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classObjectFalse": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classObjectPlain": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classObjectSpread": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classPlainString": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "classProp": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classString": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classTemplate": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "classWrapped": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "details": [
        {
          "conditional": false,
          "tag": "DETAILS",
        },
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "dialog": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "dynamicArgument": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "elementClass": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "emptyStyle": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "hiddenAttr": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "hiddenAttribute": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "hiddenEmptyString": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "hiddenExpression": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "hiddenFalse": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "hiddenNull": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "hiddenProp": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "hidingClass": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "importantClass": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "inHidden": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "otherBinding": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "plain": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "plainClass": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "popover": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "slotFallback": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "spreadComputedString": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "spreadComputedTemplate": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "spreadEmpty": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "spreadHidden": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "spreadNested": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "spreadObject": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "spreadOther": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "spreadReference": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "spreadWrapped": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "srOnly": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "style": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "styleNull": [
        {
          "conditional": false,
          "tag": "Foo",
        },
      ],
      "styleObject": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "templateIf": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "vIf": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
      "vShow": [
        {
          "conditional": true,
          "tag": "Foo",
        },
      ],
    }
  `);
});

test("decides whether a binding object may set a name", () => {
  const names = ["name"];
  expect({
    plain: bindingMaySet(`{ name: 1 }`, names),
    other: bindingMaySet(`{ other: 1 }`, names),
    stringKey: bindingMaySet(`{ "name": 1 }`, names),
    computedString: bindingMaySet(`{ ["name"]: 1 }`, names),
    computedTemplate: bindingMaySet("{ [`name`]: 1 }", names),
    computedNumber: bindingMaySet(`{ [1]: 1 }`, names),
    numberKey: bindingMaySet(`{ 1: 1 }`, names),
    computedIdentifier: bindingMaySet(`{ [key]: 1 }`, names),
    spread: bindingMaySet(`{ ...rest }`, names),
    spreadKnown: bindingMaySet(`{ ...{ other: 1 } }`, names),
    spreadKnownMatch: bindingMaySet(`{ ...{ name: 1 } }`, names),
    asCast: bindingMaySet(`{ other: 1 } as any`, names),
    satisfies: bindingMaySet(`{ other: 1 } satisfies X`, names),
    nonNull: bindingMaySet(`{ other: 1 }!`, names),
    parens: bindingMaySet(`({ other: 1 })`, names),
    reference: bindingMaySet(`attrs`, names),
    empty: bindingMaySet(``, names),
    noNames: bindingMaySet(`{ other: 1 }`, []),
    method: bindingMaySet(`{ name() {} }`, names),
  }).toMatchInlineSnapshot(`
    {
      "asCast": false,
      "computedIdentifier": true,
      "computedNumber": false,
      "computedString": true,
      "computedTemplate": true,
      "empty": true,
      "method": true,
      "noNames": false,
      "nonNull": false,
      "numberKey": true,
      "other": false,
      "parens": false,
      "plain": true,
      "reference": true,
      "satisfies": false,
      "spread": true,
      "spreadKnown": false,
      "spreadKnownMatch": true,
      "stringKey": true,
    }
  `);
});

test("reads usage bindings, listeners and directives", () => {
  const usage = (attributes: string) =>
    view(factsOf(script(``, `<template><Foo ${attributes} /></template>`)).usages[0]);
  expect({
    attributes: usage(`a="1" b`),
    bindings: usage(
      `:a-b.camel.prop="x" :c.attr="y" :d="d" :e :[dyn]="z" v-bind:f="g" v-bind="obj" :aria-label.camel`,
    ),
    listeners: usage(
      `@click="h" @click.right.once="r" @click.middle="m" @vue:mounted="v" @update:model-value.capture.passive="u" @[ev]="d" v-on="all" @keyup.enter`,
    ),
    models: usage(`v-model="a" v-model:title.trim="b" v-model:[dyn]="c"`),
    directives: usage(`v-foo v-bar.baz="x" v-custom:arg`),
    slotContent: usage(`v-if="a"`),
  }).toMatchInlineSnapshot(`
    {
      "attributes": {
        "attributes": [
          {
            "name": "a",
            "value": "1",
          },
          {
            "name": "b",
          },
        ],
        "bindings": [],
        "builtInHosts": [],
        "conditional": false,
        "directives": [],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [],
        "scope": [],
        "spreads": [],
        "tag": "Foo",
        "wrappers": [],
      },
      "bindings": {
        "attributes": [],
        "bindings": [
          {
            "expression": "x",
            "name": "a-b",
            "rawName": ":a-b.camel.prop",
            "vnodeKey": ".aB",
          },
          {
            "expression": "y",
            "name": "c",
            "rawName": ":c.attr",
            "vnodeKey": "^c",
          },
          {
            "expression": "d",
            "name": "d",
            "rawName": ":d",
            "vnodeKey": "d",
          },
          {
            "expression": "e",
            "name": "e",
            "rawName": ":e",
            "vnodeKey": "e",
          },
          {
            "expression": "g",
            "name": "f",
            "rawName": "v-bind:f",
            "vnodeKey": "f",
          },
          {
            "expression": "aria-label",
            "name": "aria-label",
            "rawName": ":aria-label.camel",
            "vnodeKey": "ariaLabel",
          },
        ],
        "builtInHosts": [],
        "conditional": true,
        "directives": [],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [],
        "scope": [],
        "spreads": [
          {
            "directive": "bind",
            "expression": "[dyn]",
          },
          {
            "directive": "bind",
            "expression": "obj",
          },
        ],
        "tag": "Foo",
        "wrappers": [],
      },
      "directives": {
        "attributes": [],
        "bindings": [],
        "builtInHosts": [],
        "conditional": false,
        "directives": [
          "foo",
          "bar",
          "custom",
        ],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [],
        "scope": [],
        "spreads": [],
        "tag": "Foo",
        "wrappers": [],
      },
      "listeners": {
        "attributes": [],
        "bindings": [],
        "builtInHosts": [],
        "conditional": false,
        "directives": [],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [
          {
            "event": "click",
            "expression": "h",
            "modifiers": [],
            "vnodeKey": "onClick",
          },
          {
            "event": "click",
            "expression": "r",
            "modifiers": [
              "right",
              "once",
            ],
            "vnodeKey": "onContextmenuOnce",
          },
          {
            "event": "click",
            "expression": "m",
            "modifiers": [
              "middle",
            ],
            "vnodeKey": "onMouseup",
          },
          {
            "event": "vue:mounted",
            "expression": "v",
            "modifiers": [],
            "vnodeKey": "onVnodeMounted",
          },
          {
            "event": "update:model-value",
            "expression": "u",
            "modifiers": [
              "capture",
              "passive",
            ],
            "vnodeKey": "onUpdate:modelValueCapturePassive",
          },
          {
            "event": "keyup",
            "modifiers": [
              "enter",
            ],
            "vnodeKey": "onKeyup",
          },
        ],
        "scope": [],
        "spreads": [
          {
            "directive": "on",
            "expression": "[ev]",
          },
          {
            "directive": "on",
            "expression": "all",
          },
        ],
        "tag": "Foo",
        "wrappers": [],
      },
      "models": {
        "attributes": [],
        "bindings": [
          {
            "expression": "a",
            "model": true,
            "modifiers": false,
            "name": "modelValue",
            "vnodeKey": "modelValue",
          },
          {
            "expression": "b",
            "model": true,
            "modifiers": true,
            "modifiersKey": "titleModifiers",
            "name": "title",
            "vnodeKey": "title",
          },
        ],
        "builtInHosts": [],
        "conditional": false,
        "directives": [],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [],
        "scope": [],
        "spreads": [
          {
            "directive": "bind",
            "expression": "[dyn]",
          },
        ],
        "tag": "Foo",
        "wrappers": [],
      },
      "slotContent": {
        "attributes": [],
        "bindings": [],
        "builtInHosts": [],
        "conditional": true,
        "directives": [
          "if",
        ],
        "hasSlotContent": false,
        "inFor": false,
        "listeners": [],
        "scope": [],
        "spreads": [],
        "tag": "Foo",
        "wrappers": [],
      },
    }
  `);
});

test("tracks slot hosts, scope and wrappers", () => {
  const read = (template: string) =>
    factsOf(script(``, `<template>${template}</template>`)).usages.map(
      ({ tag, parent, host, scope, wrappers, hasSlotContent, builtInHosts, inFor }) =>
        view({ tag, parent, host, scope, wrappers, hasSlotContent, builtInHosts, inFor }),
    );
  expect({
    named: read(
      `<Foo><template #header="{ a }"><Bar :x="a" /></template><template v-slot:[dyn]><Baz /></template><Qux /></Foo>`,
    ),
    defaultTemplate: read(`<Foo><template #default><Bar /></template></Foo>`),
    nonDefaultTemplate: read(`<Foo><template #other><Bar /></template></Foo>`),
    defaultSlotAttribute: read(`<Foo v-slot="{ a }"><Bar /></Foo>`),
    vFor: read(`<ul><li v-for="(item, index) in items"><Foo :a="item" /></li></ul>`),
    destructuredFor: read(`<Foo v-for="{ a, b: [c] } of items" />`),
    builtIn: read(`<Transition><Foo /></Transition>`),
    builtInSlot: read(`<KeepAlive><Foo /></KeepAlive>`),
    vueOverride: read(`<div is="vue:Bar"><Foo /></div>`),
    nested: read(`<Foo><Foo><Foo /></Foo></Foo>`),
    shadowed: read(`<Foo v-for="Bar in list"><Bar /></Foo>`),
    svg: read(`<svg><Foo /></svg>`),
    dynamicWrapper: read(`<component :is="x"><Foo /></component>`),
    isDirective: read(`<Foo :is="x"><Bar /></Foo>`),
    emptyContent: read(`<Foo>  </Foo>`),
    commentContent: read(`<Foo><!-- c --></Foo>`),
    interpolationContent: read(`<Foo>{{ a }}</Foo>`),
  }).toMatchInlineSnapshot(`
    {
      "builtIn": [
        {
          "builtInHosts": [
            "Transition",
          ],
          "hasSlotContent": false,
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Transition",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Transition",
              "shadowed": false,
              "tag": "Transition",
            },
          ],
        },
      ],
      "builtInSlot": [
        {
          "builtInHosts": [
            "KeepAlive",
          ],
          "hasSlotContent": false,
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "KeepAlive",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "KeepAlive",
              "shadowed": false,
              "tag": "KeepAlive",
            },
          ],
        },
      ],
      "commentContent": [
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "defaultSlotAttribute": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [
            "a",
          ],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "defaultTemplate": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "destructuredFor": [
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "inFor": true,
          "scope": [
            "a",
            "c",
          ],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "dynamicWrapper": [
        {
          "builtInHosts": [
            "component",
          ],
          "hasSlotContent": false,
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "component",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "component",
              "shadowed": false,
              "tag": "component",
            },
          ],
        },
      ],
      "emptyContent": [
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "interpolationContent": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "isDirective": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "named": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "header",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [
            "a",
          ],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": false,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": null,
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Baz",
          "wrappers": [
            {
              "defaultSlot": false,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Qux",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "nested": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 1,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
            {
              "defaultSlot": true,
              "offset": 50,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "nonDefaultTemplate": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "other",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": false,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "shadowed": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": true,
          "scope": [
            "Bar",
          ],
          "tag": "Foo",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": true,
          "parent": {
            "element": false,
            "tag": "Foo",
          },
          "scope": [
            "Bar",
          ],
          "tag": "Bar",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Foo",
              "shadowed": false,
              "tag": "Foo",
            },
          ],
        },
      ],
      "svg": [
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "inFor": false,
          "parent": {
            "element": true,
            "foreign": true,
            "tag": "svg",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "vFor": [
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "inFor": true,
          "parent": {
            "element": true,
            "tag": "li",
          },
          "scope": [
            "item",
            "index",
          ],
          "tag": "Foo",
          "wrappers": [],
        },
      ],
      "vueOverride": [
        {
          "builtInHosts": [],
          "hasSlotContent": true,
          "inFor": false,
          "scope": [],
          "tag": "div",
          "wrappers": [],
        },
        {
          "builtInHosts": [],
          "hasSlotContent": false,
          "host": {
            "slot": "default",
            "usage": 0,
          },
          "inFor": false,
          "parent": {
            "element": false,
            "tag": "div",
          },
          "scope": [],
          "tag": "Foo",
          "wrappers": [
            {
              "defaultSlot": true,
              "offset": 45,
              "renderTag": "Bar",
              "shadowed": false,
              "tag": "div",
            },
          ],
        },
      ],
    }
  `);
});

test("reads template references and markup", () => {
  const read = (template: string, body = "") => {
    const { ownMarkup, readsAttrs, bindingReferences, comparisons, templateOnlyDynamicLookups } =
      factsOf(script(`import A from "./a.vue"\nimport B from "./b.vue"\n${body}`, template));
    return view({
      ownMarkup,
      readsAttrs,
      bindingReferences,
      comparisons,
      templateOnlyDynamicLookups,
    });
  };
  expect({
    onlyComponents: read(`<template><A /></template>`),
    element: read(`<template><div /></template>`),
    text: read(`<template>text</template>`),
    whitespace: read(`<template>  </template>`),
    interpolation: read(`<template><A>{{ B }}</A></template>`),
    builtIn: read(`<template><Transition><A /></Transition></template>`),
    slotOutlet: read(`<template><slot /></template>`),
    templateWithoutDirective: read(`<template><template><A /></template></template>`),
    templateWithIf: read(`<template><template v-if="a"><A /></template></template>`),
    expressions: read(
      `<template><A :x="B" @click="a === b" v-if="c.d != e?.f" v-for="x in B" :[k]="B" /></template>`,
    ),
    attrs: read(`<template><A v-bind="$attrs" /></template>`),
    lookupReference: read(
      `<template><Dyn /><component :is="Other" /></template>`,
      `const Dyn = resolveComponent("Dyn")\nconst Other = resolveComponent("Other")`,
    ),
    lookupKebab: read(
      `<template><dyn-thing :a-b="1" /></template>`,
      `const DynThing = resolveComponent("DynThing")`,
    ),
    lookupDirectiveShorthand: read(
      `<template><A :other /></template>`,
      `const other = resolveComponent("other")`,
    ),
    lookupEscaped: read(
      `<template><A :x="\\u0044yn" /></template>`,
      `const Dyn = resolveComponent("Dyn")`,
    ),
  }).toMatchInlineSnapshot(`
    {
      "attrs": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": true,
      },
      "builtIn": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "element": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "expressions": {
        "bindingReferences": [
          "B",
        ],
        "comparisons": [
          {
            "in": "template",
            "left": "a",
            "right": "b",
          },
          {
            "in": "template",
            "left": "c.d",
            "right": "e.f",
          },
        ],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "interpolation": {
        "bindingReferences": [
          "B",
        ],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "lookupDirectiveShorthand": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "lookupEscaped": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "lookupKebab": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "lookupReference": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
        "templateOnlyDynamicLookups": [
          {
            "binding": "Other",
            "offset": 123,
          },
        ],
      },
      "onlyComponents": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "slotOutlet": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
      "templateWithIf": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "templateWithoutDirective": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "text": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": true,
        "readsAttrs": false,
      },
      "whitespace": {
        "bindingReferences": [],
        "comparisons": [],
        "ownMarkup": false,
        "readsAttrs": false,
      },
    }
  `);
});

test("reads template roots", () => {
  const read = (template: string) =>
    view(factsOf(script(``, `<template>${template}</template>`)).roots);
  expect({
    single: read(`<div />`),
    chain: read(`<A v-if="a" /><B v-else-if="b" /><div v-else />`),
    twoRoots: read(`<div /><A />`),
    textRoot: read(`<div />text`),
    interpolationRoot: read(`{{ a }}`),
    comments: read(`<!-- a --><div />`),
    fragment: read(`<div v-for="a in b" />`),
    slot: read(`<slot />`),
    template: read(`<template v-if="a"><div /></template>`),
    builtIn: read(`<Transition />`),
  }).toMatchInlineSnapshot(`
    {
      "builtIn": [
        {
          "branches": [
            {
              "kind": "component",
              "tag": "Transition",
            },
          ],
        },
      ],
      "chain": [
        {
          "branches": [
            {
              "kind": "component",
              "tag": "A",
            },
            {
              "kind": "component",
              "tag": "B",
            },
            {
              "kind": "element",
              "tag": "div",
            },
          ],
        },
      ],
      "comments": [
        {
          "branches": [
            {
              "kind": "element",
              "tag": "div",
            },
          ],
        },
      ],
      "fragment": [
        {
          "branches": [
            {
              "kind": "fragment",
            },
          ],
        },
      ],
      "interpolationRoot": [
        {
          "branches": [
            {
              "kind": "text",
            },
          ],
        },
      ],
      "single": [
        {
          "branches": [
            {
              "kind": "element",
              "tag": "div",
            },
          ],
        },
      ],
      "slot": [
        {
          "branches": [
            {
              "kind": "slot",
            },
          ],
        },
      ],
      "template": [
        {
          "branches": [
            {
              "kind": "fragment",
            },
          ],
        },
      ],
      "textRoot": [
        {
          "branches": [
            {
              "kind": "element",
              "tag": "div",
            },
          ],
        },
        {
          "branches": [
            {
              "kind": "text",
            },
          ],
        },
      ],
      "twoRoots": [
        {
          "branches": [
            {
              "kind": "element",
              "tag": "div",
            },
          ],
        },
        {
          "branches": [
            {
              "kind": "component",
              "tag": "A",
            },
          ],
        },
      ],
    }
  `);
});
