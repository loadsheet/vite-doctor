import { expect, test } from "vite-plus/test";
import { runNuxtAppRuleFixture } from "../../rule-fixtures.ts";
import { noTimeDependentRenderWithoutNuxtTimeOrClientOnly } from "../../../src/rule-packs/nuxt/rules/nuxt/no-time-dependent-render-without-nuxt-time-or-client-only.ts";

async function reportedLines(source: string) {
  const result = await runNuxtAppRuleFixture(
    noTimeDependentRenderWithoutNuxtTimeOrClientOnly,
    source,
  );
  return result.diagnostics.map((item) => item.range?.line);
}

test.each([
  ["true", "value.stable", []],
  ["null", "value.stable", []],
  ["true", "value[true]", [2]],
])("projects a time-dependent [%s] property into %s", async (key, expression, lines) => {
  expect(
    await reportedLines(`<script setup lang="ts">
function clock() { return Date.now() }
const value = { stable: 'ready', [${key}]: clock() }
</script><template>{{ ${expression} }}</template>`),
  ).toEqual(lines);
});

test("follows a rendered call to a static boolean method", async () => {
  expect(
    await reportedLines(`<script setup lang="ts">
class Clock { static [true]() { return Date.now() } }
const time = Clock[true]()
</script><template>{{ time }}</template>`),
  ).toEqual([2]);
});

test.each([
  ["field", "static #time: number", "Clock.#time = Date.now(); return Clock.#time"],
  ["method", "static #read() { return Date.now() }", "return Clock.#read()"],
])("follows a private static %s into rendered output", async (_kind, member, body) => {
  expect(
    await reportedLines(`<script setup lang="ts">
class Clock { ${member}; static render() { ${body} } }
const time = Clock.render()
</script><template>{{ time }}</template>`),
  ).toEqual([2]);
});

test.each([
  ["time", "Clock.time"],
  ["['#time']", "Clock['#time']"],
])("does not project a private static field write onto %s", async (key, read) => {
  expect(
    await reportedLines(`<script setup lang="ts">
class Clock {
  static #time: number
  static ${key} = 0
  static render() { Clock.#time = Date.now(); return ${read} }
}
const time = Clock.render()
</script><template>{{ time }}</template>`),
  ).toEqual([]);
});

test.each(["read", "#read"])(
  "does not resolve a public %s call to a private method",
  async (key) => {
    expect(
      await reportedLines(`<script setup lang="ts">
class Clock {
  static #read() { return Date.now() }
  static ['${key}']() { return 0 }
  static render() { return Clock['${key}']() }
}
const time = Clock.render()
</script><template>{{ time }}</template>`),
    ).toEqual([]);
  },
);

test.each([
  ["new Date(value.year, value.month - 1, 1)"],
  ["new Date(value)"],
  ["new Date(now.value - 844 * 1_000)"],
])("does not treat Date construction from inputs as time-dependent: %s", async (expression) => {
  const lines = await reportedLines(`<script setup lang="ts">
const value = { year: 2026, month: 10 }
const now = useState("clock", () => 0)
const label = new Intl.DateTimeFormat("en").format(${expression})
</script>
<template><span>{{ label }}</span></template>`);
  expect(lines).toEqual([]);
});

test.each([["new Date()"], ["Date.now()"], ["new Date(Date.now() - 1_000)"]])(
  "still reports current-time reads rendered during SSR: %s",
  async (expression) => {
    const lines = await reportedLines(`<script setup lang="ts">
const label = String(${expression})
</script>
<template><span>{{ label }}</span></template>`);
    expect(lines).toEqual([2]);
  },
);

test("ignores time output rendered only inside ClientOnly", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template><ClientOnly><span>{{ label }}</span></ClientOnly></template>`);
  expect(lines).toEqual([]);
});

test("ignores direct interpolation rendered only inside ClientOnly", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template><ClientOnly>{{ label }}</ClientOnly></template>`);
  expect(lines).toEqual([]);
});

test("reports time output outside ClientOnly in a file that also uses ClientOnly", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const clientLabel = String(Date.now())
const label = String(new Date())
</script>
<template>
  <div>
    <ClientOnly><span>{{ clientLabel }}</span></ClientOnly>
    <span>{{ label }}</span>
  </div>
</template>`);
  expect(lines).toEqual([3]);
});

test("reports time output outside NuxtTime in a file that also uses NuxtTime", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template>
  <div>
    <NuxtTime :datetime="Date.now()" />
    <span>{{ label }}</span>
  </div>
</template>`);
  expect(lines).toEqual([2]);
});

test("reports time output in a ClientOnly fallback slot rendered during SSR", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template><ClientOnly><span>live</span><template #fallback>{{ label }}</template></ClientOnly></template>`);
  expect(lines).toEqual([2]);
});

test("ignores an unused ClientOnly placeholder when fallback is present", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template><ClientOnly><span>live</span><template #fallback>stable</template><template #placeholder>{{ label }}</template></ClientOnly></template>`);
  expect(lines).toEqual([]);
});

test("reports the ClientOnly placeholder when fallback is absent", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template><ClientOnly><span>live</span><template #placeholder>{{ label }}</template></ClientOnly></template>`);
  expect(lines).toEqual([2]);
});

test.each([
  ['<ClientOnly :fallback="label"><span>live</span></ClientOnly>'],
  ['<ClientOnly :title="label"><span>live</span></ClientOnly>'],
])("reports time output bound on ClientOnly, which SSR renders: %s", async (template) => {
  const lines = await reportedLines(`<script setup lang="ts">
const label = String(Date.now())
</script>
<template>${template}</template>`);
  expect(lines).toEqual([2]);
});

test.each([
  ['<NuxtTime v-if="show" :datetime="stable" />'],
  ['<NuxtTime v-show="show" :datetime="stable" />'],
  ['<span v-if="!stable" /><NuxtTime v-else-if="show" :datetime="stable" />'],
  ['<NuxtTime v-for="item in (show ? [stable] : [])" :key="item" :datetime="item" />'],
])("reports a time-dependent control directive on NuxtTime: %s", async (template) => {
  const lines = await reportedLines(`<script setup lang="ts">
const stable = "2026-01-01"
const show = new Date().getSeconds() < 30
</script>
<template>${template}</template>`);
  expect(lines).toEqual([3]);
});

test("ignores the time value NuxtTime formats", async () => {
  const lines = await reportedLines(`<script setup lang="ts">
const now = Date.now()
</script>
<template><NuxtTime v-if="true" :datetime="now" /></template>`);
  expect(lines).toEqual([]);
});

test.each(["trail.at(-1)", "trail. at(-1)", "trail?. at(-1)", "trail./* last */at(-1)"])(
  "ignores a local time name used only as a member call (DocsL10nEditor.vue:304): %s",
  async (expression) => {
    const lines = await reportedLines(`<script setup lang="ts">
const known = ref(new Map<string, { status: string, at: number }>())
const trail = ref<string[]>([])
async function save() {
  const response = await $fetch("/api/save", { method: "POST" })
  const at = Date.now()
  known.value.set("key", { status: response.status, at })
}
</script>
<template>
  <span>{{ ${expression} }}</span>
  <button @click="save">Save</button>
</template>`);
    expect(lines).toEqual([]);
  },
);

test.each(["at", "String(at)"])(
  "still reports a local time name read in an interpolation: %s",
  async (expression) => {
    const lines = await reportedLines(`<script setup lang="ts">
const trail = ref<string[]>([])
const at = Date.now()
</script>
<template><span>{{ trail.at(-1) }} {{ ${expression} }}</span></template>`);
    expect(lines).toEqual([3]);
  },
);
