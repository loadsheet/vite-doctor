import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.js";
import { requireLifecycleCleanup } from "../../../src/rule-packs/vue/rules/vue/index.js";

test.each([
  `import { addEventListener } from './events'; export const directive = { created(el) { addEventListener(el, 'input', () => {}) } }`,
  `import { setInterval } from './scheduler'; setInterval(() => {}, 1000)`,
  `function addEventListener() {}; addEventListener('input', () => {})`,
  `function setup(setInterval) { setInterval(() => {}, 1000) }`,
  `function setup(window) { window.addEventListener('resize', () => {}) }`,
  `const window = { setInterval() {} }; window.setInterval(() => {}, 1000)`,
  `import { ResizeObserver } from './test-observer'; new ResizeObserver(() => {})`,
  `const setInterval = 'other'; window[setInterval](() => {}, 1000)`,
  `const directive = { created(el) { el.addEventListener('input', () => {}) } }`,
  `const message = "setInterval(() => {}, 1000)"`,
  `// addEventListener('input', () => {})`,
])("cleanup ignores browser API lookalikes: %s", async (source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/useResource.ts": source },
  });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  `setInterval(() => {}, 1000)`,
  `window.setInterval(() => {}, 1000)`,
  `window['setInterval'](() => {}, 1000)`,
  `globalThis.setInterval(() => {}, 1000)`,
  `addEventListener('input', () => {})`,
  `window.addEventListener('resize', () => {})`,
  `document.addEventListener('visibilitychange', () => {})`,
  `new ResizeObserver(() => {})`,
  `new window.ResizeObserver(() => {})`,
  `new IntersectionObserver(() => {})`,
  `new WebSocket('wss://example.test')`,
])("cleanup retains browser resource evidence: %s", async (source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/Resource.vue": `<script setup>${source}</script>` },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.code).toBe("VUE0004");
});

test.each([
  `<script>window.addEventListener('resize', () => {})</script>\n<script setup>const window = {}</script>`,
  `<script>setInterval(() => {}, 1000)</script>\n<script setup>const setInterval = () => {}</script>`,
  `<script lang="ts">new ResizeObserver(() => {})</script>\n<script setup lang="ts">const ResizeObserver = class {}</script>`,
  `<script lang="ts">interface ResizeObserver { observe(): void }</script>\n<script setup lang="ts">new ResizeObserver(() => {})</script>`,
  `<template><div /></template><script setup lang="tsx">window.addEventListener('resize', () => <div />)</script>`,
])("cleanup preserves SFC browser resource scopes: %s", async (source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/Component.vue": source },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.code).toBe("VUE0004");
});

test.each([
  `<script>import { setInterval } from './scheduler'</script>\n<script setup>setInterval(() => {}, 1000)</script>`,
  `<script>const window = { addEventListener() {} }</script>\n<script setup>window.addEventListener('resize', () => {})</script>`,
  `<script setup>const window = { addEventListener() {} }; window.addEventListener('resize', () => {})</script>`,
])("cleanup respects SFC local resource bindings: %s", async (source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/Component.vue": source },
  });
  expect(result.diagnostics).toHaveLength(0);
});

const tabCapture = `export function useTabCapture() {
  let stream: MediaStream | null = null
  async function start() {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true })
    const track = stream.getVideoTracks()[0]!
    track.addEventListener("ended", stop)
  }
  function stop() {
    stream?.getTracks().forEach(track => track.stop())
    stream = null
  }
  onScopeDispose(stop)
  return { start, stop }
}`;

test.each([
  ["a listener on a local object, stopped through onScopeDispose", tabCapture],
  [
    "a window listener removed by a named onScopeDispose callback",
    `export function useResize() {
  function onResize() {}
  window.addEventListener("resize", onResize)
  function stop() { window.removeEventListener("resize", onResize) }
  onScopeDispose(stop)
}`,
  ],
  [
    "a window listener removed by an auto-imported tryOnScopeDispose",
    `export function useResize() {
  function onResize() {}
  window.addEventListener("resize", onResize)
  tryOnScopeDispose(() => window.removeEventListener("resize", onResize))
}`,
  ],
  [
    "useEventListener, which removes its own listener",
    `export function useResize() { useEventListener(window, "resize", () => {}) }`,
  ],
])("cleanup accepts a Nuxt composable with %s", async (_, source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "nuxt",
    files: { "app/composables/useResource.ts": source },
  });
  expect(result.diagnostics).toHaveLength(0);
});

test.each([
  [
    "never removes its listener",
    `export function useResize() { window.addEventListener("resize", () => {}) }`,
  ],
  [
    "removes its listener from another composable's scope",
    `function onResize() {}
export function useResize() { window.addEventListener("resize", onResize) }
export function useOther() { onScopeDispose(() => window.removeEventListener("resize", onResize)) }`,
  ],
])("cleanup reports a Nuxt composable that %s", async (_, source) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "nuxt",
    files: { "app/composables/useResource.ts": source },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.code).toBe("VUE0004");
});

const helperCleanup = ({
  start = "stopWatching()",
  stop = "clearInterval(poller)\n  poller = undefined",
  caller = "watch(open, (value) => { if (value) startWatching(); else stopWatching() })",
  stopKeyword = "function",
  teardown = "onBeforeUnmount(() => {\n  stopWatching()\n})",
  acquire = "poller = setInterval(checkLanded, 3000)",
} = {}) => `<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue"
const open = ref(false)
let poller: ReturnType<typeof setInterval> | undefined
function checkLanded() {}
function startWatching() {
  ${start}
  ${acquire}
}
${stopKeyword} stopWatching() {
  ${stop}
}
${caller}
${teardown}
</script>`;

test.each(["vue", "nuxt"] as const)(
  "cleanup follows a local helper that onBeforeUnmount calls to clear an interval (%s)",
  async (framework) => {
    const result = await runRuleFixture({
      rule: requireLifecycleCleanup,
      framework,
      files: { "app/components/OnboardingDemoWidget.vue": helperCleanup() },
    });
    expect(result.diagnostics).toHaveLength(0);
  },
);

test.each([
  ["if (poller !== undefined) return", 0],
  ["if (poller) return", 0],
  ["if (!open.value || poller != null) return", 0],
])("cleanup accepts a helper that returns while the interval runs: %s", async (start, count) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/components/Poller.vue": helperCleanup({ start }) },
  });
  expect(result.diagnostics).toHaveLength(count);
});

test.each([
  ["the guard checks other state", { start: "if (open.value) return" }],
  ["the guard does not exit", { start: "if (poller) console.log(poller)" }],
  ["the guard needs both conditions", { start: "if (open.value && poller) return" }],
  [
    "the guard runs only before entering the loop",
    {
      start: "if (poller) return",
      acquire:
        "for (const channel of [1, 2]) { poller = setInterval(() => checkLanded(channel), 3000) }",
    },
  ],
  [
    "a later stop forgets the handle without clearing it",
    { start: "if (poller) return", stop: "poller = undefined" },
  ],
] as const)("cleanup reports a guarded interval when %s", async (_, options) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework: "vue",
    files: { "src/components/Poller.vue": helperCleanup(options) },
  });
  expect(result.diagnostics.map(({ code }) => code)).toEqual(["VUE0004"]);
});

test.each([
  ["getCurrentInstance", true],
  ["getCurrentScope", true],
  ["getCurrentInstance", false],
  ["getCurrentScope", false],
] as const)(
  "cleanup trusts %s only at setup registration (guard at registration: %s)",
  async (probe, atRegistration) => {
    const cleanup = atRegistration
      ? `if (${probe}()) onScopeDispose(() => clearInterval(timer))`
      : `onScopeDispose(() => { if (${probe}()) clearInterval(timer) })`;
    const result = await runRuleFixture({
      rule: requireLifecycleCleanup,
      framework: "vue",
      files: {
        "src/Component.vue": `<script setup>
const timer = setInterval(() => {}, 1000)
${cleanup}
</script>`,
      },
    });
    expect(result.diagnostics.map(({ code }) => code)).toEqual(atRegistration ? [] : ["VUE0004"]);
  },
);

test.each([
  ["onMounted", "getCurrentInstance", "", false, 0],
  ["onBeforeMount", "getCurrentScope", "", false, 0],
  ["onMounted", "getCurrentScope", "await load();", false, 1],
  ["onMounted", "getCurrentInstance", "", true, 1],
] as const)(
  "%s cleanup with %s (%s, deferred probe: %s)",
  async (hook, probe, before, deferred, count) => {
    const cleanup = deferred
      ? `onScopeDispose(() => { if (${probe}()) clearInterval(timer) })`
      : `if (${probe}()) onScopeDispose(() => clearInterval(timer))`;
    const result = await runRuleFixture({
      rule: requireLifecycleCleanup,
      framework: "vue",
      files: {
        "src/Component.vue": `<script setup>
${hook}(${before ? "async " : ""}() => {
  const timer = setInterval(tick, 1000)
  ${before}
  ${cleanup}
})
</script>`,
      },
    });
    expect(result.diagnostics).toHaveLength(count);
  },
);

test.each([
  ["clearInterval(poller); poller = undefined; await Promise.resolve()", 0],
  ["await Promise.resolve(); clearInterval(poller); poller = undefined", 1],
  ["for await (const item of [1]) {} clearInterval(poller); poller = undefined", 1],
] as const)(
  "watcher reuse checks when an async helper clears the interval: %s",
  async (stop, count) => {
    const result = await runRuleFixture({
      rule: requireLifecycleCleanup,
      files: {
        "app/components/Poller.vue": `<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue"
const open = ref(false)
let poller: ReturnType<typeof setInterval> | undefined
async function stopWatching() { ${stop} }
watch(open, () => {
  stopWatching()
  poller = setInterval(() => {}, 3000)
})
onBeforeUnmount(stopWatching)
</script>`,
      },
    });
    expect(result.diagnostics).toHaveLength(count);
  },
);

test.each([
  ["vue", "the helper onBeforeUnmount calls does not clear it", { stop: "poller = undefined" }],
  ["vue", "the helper starts again without clearing the previous one", { start: "" }],
  [
    "nuxt",
    "setup starts it during SSR, where onBeforeUnmount never runs",
    { caller: "startWatching()" },
  ],
  [
    "vue",
    "the teardown hook registers in a function nothing calls",
    { teardown: "function registerCleanup() { onBeforeUnmount(stopWatching) }" },
  ],
  [
    "vue",
    "the helper that clears it before a restart is async",
    {
      stopKeyword: "async function",
      stop: "await Promise.resolve()\n  clearInterval(poller)\n  poller = undefined",
    },
  ],
  [
    "nuxt",
    "setup calls the watcher callback directly during SSR",
    {
      caller:
        "const onChange = (value: boolean) => { if (value) startWatching(); else stopWatching() }\nwatch(open, onChange)\nonChange(true)",
    },
  ],
] as const)("cleanup reports an interval in %s when %s", async (framework, _, options) => {
  const result = await runRuleFixture({
    rule: requireLifecycleCleanup,
    framework,
    files: { "app/components/OnboardingDemoWidget.vue": helperCleanup(options) },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.code).toBe("VUE0004");
});
