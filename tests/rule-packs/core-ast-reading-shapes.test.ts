import { expect, test } from "vite-plus/test";
import type { DoctorRule } from "../../src/core/index.ts";
import { runProjectFixture, type ProjectFixtureOptions } from "../../src/core/testkit.ts";
import { noPreparedStatusWithResponse } from "../../src/rule-packs/h3/rules/no-prepared-status-with-response.ts";
import { noThrowPlainObject } from "../../src/rule-packs/h3/rules/no-throw-plain-object.ts";
import { preferSeoComposables } from "../../src/rule-packs/nuxt/rules/nuxt.ts";
import { cachedDataRespectsRefresh } from "../../src/rule-packs/nuxt/rules/nuxt/cached-data-respects-refresh.ts";
import { noNonSerializableUseState } from "../../src/rule-packs/nuxt/rules/nuxt/no-non-serializable-use-state.ts";
import { noServerUtilsInApp } from "../../src/rule-packs/nuxt/rules/nuxt/no-server-utils-in-app.ts";
import { noVueOrNitroContextInShared } from "../../src/rule-packs/nuxt/rules/nuxt/no-vue-or-nitro-context-in-shared.ts";
import { preferNuxtImg } from "../../src/rule-packs/nuxt/rules/nuxt-image.ts";
import { noPersonalizedCachedHandler } from "../../src/rule-packs/nuxt/rules/nuxthub.ts";
import * as v from "../../src/rule-packs/vue/rules/vue/index.ts";
import { noConfigHookArrayEcho, pluginPackageNamingConventions } from "../../src/rules.ts";

// The core AST helpers read code the way the JS program does: a template literal without
// expressions is its string, `x?.()`, `x!` and `<T>x` are `x`, and a computed identifier key is
// unknown (the identifier keys below are imported, so no reading of them is provable). The rows
// pin the diagnostics that changed when the rules adopted them (S1-S18), plus four controls that
// report the same on both readings.
type Setup = Pick<ProjectFixtureOptions, "files" | "framework" | "dependencies"> & {
  rule: DoctorRule;
};
type Files = Setup["files"];
type Row = [label: string, setup: Setup, codes: string[], severity?: string];

/** Strings built at runtime, so an imported key resolves but its value stays unknown. */
const keys = ["deep", "meta", "name"]
  .map((k) => `export const ${k} = ['${k}'].join('')\n`)
  .join("");

const sfc = (script: string, template = "") =>
  `<script setup lang="ts">\n${script}\n</script>\n<template>${template}</template>`;
const vue = (rule: DoctorRule, script: string, template = ""): Setup => ({
  rule,
  files: { "app.vue": sfc(script, template) },
});
const nuxt = (rule: DoctorRule, files: Files): Setup => ({ rule, files, framework: "nuxt" });
const app = (script: string) => ({ "app/app.vue": sfc(script) });
const h3 = (rule: DoctorRule, source: string): Setup => ({
  rule,
  files: { "src/server.ts": `import { H3, defineHandler } from "h3"\n${source}` },
  framework: "nitro",
  dependencies: { h3: "^2.0.8" },
});
const vite = (rule: DoctorRule, files: Files): Setup => ({ rule, files, framework: "vite" });
const plugin = (source: string) =>
  vite(pluginPackageNamingConventions, {
    "package.json": JSON.stringify({
      name: "sample",
      type: "module",
      exports: { ".": "./dist/index.mjs" },
      peerDependencies: { vite: "^8.0.0" },
    }),
    "src/keys.ts": keys,
    "src/index.ts": source,
  });

const shared = { "shared/clock.ts": "export const now = process.env.INTERNAL" };
const serverWidget = {
  "server/utils/pricing.ts": "export const price = () => 1",
  "app/components/Widget.server.vue": `<script setup>\nimport { price } from '#server/utils/pricing'\n</script>`,
};
const widget = (specifier: string) =>
  nuxt(noServerUtilsInApp, {
    ...serverWidget,
    ...app(`defineAsyncComponent(() => import(${specifier}))`),
  });
const cachedData = nuxt(cachedDataRespectsRefresh, {
  "nuxt.config.ts":
    "export default defineNuxtConfig({ experimental: { granularCachedData: true } })",
  ...app(`const { refresh } = await useAsyncData('k', () => $fetch('/a'), {
  getCachedData: (key, app) => app.payload['data'][key],
})`),
});
const attrs = (options: string) => {
  const setup = vue(
    v.noWatchUseAttrs,
    `import { deep } from './keys'\nconst a = useAttrs()\nwatch(() => a, () => {}, ${options})`,
  );
  return { ...setup, files: { ...setup.files, "keys.ts": keys } };
};
const head = (key: string) =>
  nuxt(preferSeoComposables, {
    "app/keys.ts": keys,
    ...app(
      `import { meta } from './keys'\nuseHead({ ${key}: [{ name: 'description', content: 'Docs' }] })`,
    ),
  });
const status = (returned: string, assign = "event.res.status = 201") =>
  h3(
    noPreparedStatusWithResponse,
    `export const a = new H3().post("/a", (event) => {\n  ${assign}\n  return ${returned}\n})`,
  );
const routeRules = (argument: string) =>
  nuxt(v.noInvalidRootNesting, {
    "nuxt.config.ts":
      "export default defineNuxtConfig({ experimental: { inlineRouteRules: true } })",
    "app/components/Card.vue": "<template><div /></template>",
    "app/pages/index.vue": `<script setup>import Card from '../components/Card.vue'</script>\n<template><p><Card /></p></template>`,
    "app/pages/about.vue": `<script setup lang="ts">defineRouteRules(${argument})</script><template><div /></template>`,
  });
const watchOf = (rule: DoctorRule, script: string) =>
  vue(rule, `import * as Vue from 'vue'\nconst count = ref(0)\n${script}`);
const model = (props: string, event: string, extra = "") =>
  vue(v.preferDefineModel, `${props}\nconst emit = defineEmits(['${event}'])\n${extra}`);
const redirect = (first: string): Setup => ({
  rule: v.noRedirectCycle,
  files: {
    "src/router.ts": `import { createRouter } from 'vue-router'
createRouter({ routes: [{ ${first}, redirect: '/b' }, { path: '/b', redirect: '/a' }] })`,
  },
});
const cached = (handler: string, options: string) =>
  nuxt(noPersonalizedCachedHandler, {
    "server/api/me.get.ts": `export default cachedEventHandler(${handler}, ${options})`,
  });
const image = (attributes: string, domains = "") =>
  nuxt(preferNuxtImg, {
    "nuxt.config.ts": `export default defineNuxtConfig({ image: { provider: 'ipx'${domains} } })`,
    "app/app.vue": `<template><img ${attributes} src="https://example.com/a.png" alt=""></template>`,
  });
const state = (value: string) =>
  nuxt(noNonSerializableUseState, app(`useState('x', () => (${value}))`));
const pluginFactory = "() => ({ name: 'sample', transform() {} })";

const rows: Row[] = [
  [
    "S1 import(`template`) reaches the browser entry",
    nuxt(noVueOrNitroContextInShared, { ...shared, ...app("await import(`../shared/clock`)") }),
    ["NUXT0059"],
    "error",
  ],
  [
    "S1 import(`template ${x}`) is no edge",
    nuxt(noVueOrNitroContextInShared, {
      ...shared,
      ...app("const x = 'clock'\nawait import(`../shared/${x}`)"),
    }),
    ["NUXT0059"],
    "warn",
  ],
  [
    "S1 defineAsyncComponent(import(`template`))",
    widget("`./components/Widget.server.vue`"),
    ["NUXT0075"],
  ],
  ["S2 app.payload['data'] with refresh", cachedData, ["NUXT0092"]],
  ["S3 watch option [deep] may be deep", attrs("{ [deep]: true }"), []],
  ["S3 watch option [`deep`] is deep", attrs("{ [`deep`]: true }"), []],
  ["S3 watch option ['immediate'] is not deep", attrs("{ ['immediate']: true }"), ["VUE0032"]],
  [
    "S3 watch option ['immediate' as const] is not deep",
    attrs("{ ['immediate' as const]: true }"),
    ["VUE0032"],
  ],
  ["S3 watch option [0] is not deep", attrs("{ [0]: true }"), ["VUE0032"]],
  [
    "S4 plugin key [name] is not name",
    plugin(`import { name } from './keys'\nexport default () => ({ [name]: 'x', transform() {} })`),
    [],
  ],
  [
    "S4 plugin key name is name",
    plugin(`export default () => ({ name: 'x', transform() {} })`),
    ["VITE0024", "VITE0024"],
  ],
  [
    "S5 export default <T>factory",
    plugin(`export default <any>(${pluginFactory})`),
    ["VITE0024", "VITE0024"],
  ],
  [
    "S5 module[`exports`] = factory",
    plugin(`module[\`exports\`] = ${pluginFactory}`),
    ["VITE0024", "VITE0024"],
  ],
  ["S6 useHead key [meta] is not meta", head("[meta]"), []],
  ["S6 useHead key [`meta`] is meta", head("[`meta`]"), ["NUXT0057"]],
  ["S7 return Response?.json() after status", status("Response?.json({ ok: true })"), ["H30012"]],
  ["S7 return <Response>new Response()", status("<Response>new Response('ok')"), ["H30012"]],
  [
    "S7 event.res.status = <number>200",
    status("new Response('ok')", "event.res.status = <number>200"),
    [],
  ],
  ["S8 defineRouteRules({ ssr: true }!)", routeRules("{ ssr: true }!"), ["VUE0052"]],
  ["S8 defineRouteRules({ [`ssr`]: true })", routeRules("{ [`ssr`]: true }"), ["VUE0052"]],
  [
    "S8 defineRouteRules(<T>{ ssr: true })",
    routeRules("<Record<string, boolean>>{ ssr: true }"),
    ["VUE0052"],
  ],
  [
    "S9 Vue[`watch`](prop)",
    vue(
      v.definePropsWatchGetter,
      "import * as Vue from 'vue'\nconst { n } = defineProps<{ n: number }>()\nVue[`watch`](n, () => {})",
    ),
    ["VUE0005"],
  ],
  [
    "S9 Vue[`watch`] reading the DOM",
    watchOf(
      v.requirePostFlushForDomWatch,
      "const el = ref()\nVue[`watch`](count, () => el.value.offsetWidth)",
    ),
    ["VUE0020"],
  ],
  [
    "S9 Vue[`defineComponent`] destructuring props",
    {
      rule: v.noSetupPropsDestructure,
      files: {
        "app.vue": `<script lang="ts">
import * as Vue from 'vue'
export default Vue[\`defineComponent\`]({ setup(props) { const { a } = props; return a } })
</script>`,
      },
    },
    ["VUE0007"],
  ],
  [
    "S10 defineProps({ ['modelValue']: String })",
    model("const props = defineProps({ ['modelValue']: String })", "update:modelValue"),
    ["VUE0014"],
  ],
  [
    "S10 withDefaults(..., { ['value']: 'abc' })",
    model(
      "const props = withDefaults(defineProps<{ value?: string }>(), { ['value']: 'abc' })",
      "update:value",
    ),
    ["VUE0014"],
  ],
  [
    "S10 vu[`useVModel`](...) suppresses it",
    model(
      "const props = defineProps({ modelValue: String })",
      "update:modelValue",
      "import * as vu from '@vueuse/core'\nvu[`useVModel`](props, 'modelValue', emit, { defaultValue: 1 })",
    ),
    [],
  ],
  ["S11 route key ['path']", redirect("['path']: '/a'"), ["VUE0053"]],
  [
    "S12 defineEmits({ ['other']: null })",
    vue(
      v.requireExplicitEmits,
      "defineEmits({ ['other']: null })",
      `<b @click="$emit('click')" />`,
    ),
    ["VUE0047"],
  ],
  [
    "S13 defineProps({ [`a`]: String }) read as props.a",
    vue(
      v.noDupeVElseIf,
      "const props = defineProps({ [`a`]: String })",
      `<p v-if="props.a" /><p v-else-if="props.a" />`,
    ),
    ["VUE0043"],
  ],
  [
    "S14 option [`getKey`] is getKey",
    cached("e => e.context.user", "{ [`getKey`]: e => e.context.user.id }"),
    [],
  ],
  [
    "S14 option [`handler`] is the handler",
    cached("{ [`handler`]: e => e.context.user }", "{}"),
    ["NUXT0062"],
  ],
  [
    "S15 { [`handler`]: fn, handler: 1 }, the later key wins",
    state("{ [`handler`]: () => 1, handler: 1 }"),
    [],
  ],
  ["S15 { [`handler`]: fn } alone", state("{ [`handler`]: () => 1 }"), ["NUXT0060"]],
  ["S16 <img bind src> is a plain attribute", image("bind"), []],
  ["S16 <img src> on an allowlisted domain", image("", ", domains: ['example.com']"), ["NUXT0006"]],
  [
    "S17 throw { [`statusCode`]: 400 }",
    h3(
      noThrowPlainObject,
      "export const a = defineHandler(() => {\n  throw { [`statusCode`]: 400 }\n})",
    ),
    ["H30015"],
  ],
  [
    "S18 config hook returning { 1: [...config[1]] }",
    vite(noConfigHookArrayEcho, {
      "src/vite.ts": `import type { Plugin } from 'vite'
export default (): Plugin => ({ name: 'x', config: (c) => ({ 1: [...c[1], 'extra'] }) })`,
    }),
    ["VITE0026"],
  ],
];

test.each(rows)("%s", { timeout: 30_000 }, async (_, { rule, ...fixture }, codes, severity) => {
  const result = await runProjectFixture({ ...fixture, rules: [rule] });
  const reported = result.diagnostics.filter((item) => item.ruleId === rule.meta.id);
  expect(reported.map((item) => item.code)).toEqual(codes);
  if (severity) expect(reported.map((item) => item.severity)).toEqual(codes.map(() => severity));
});
