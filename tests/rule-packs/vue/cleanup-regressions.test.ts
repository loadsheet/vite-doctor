import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import {
  preferUseEventListener,
  requireLifecycleCleanup,
  requireWatcherCleanup,
} from "../../../src/rule-packs/vue/rules/vue/index.js";

async function diagnose(files: Record<string, string>, framework: "vue" | "nuxt" = "nuxt") {
  const result = await runProjectFixture({
    framework,
    dependencies: { "@vueuse/core": "^14.0.0" },
    rules: [requireLifecycleCleanup, requireWatcherCleanup, preferUseEventListener],
    files,
  });
  return result.diagnostics.map(({ code }) => code).sort();
}

test("lissy93/dashy src/utils/InitServiceWorker.js:107 and src/main.js:50, tranxuanthang/lrcget src/main.js:51", async () => {
  const files = {
    "src/main.js": `import { createApp } from 'vue'
import App from './App.vue'
import serviceWorker from './utils/InitServiceWorker.js'
const app = createApp(App)
app.mount('#app')
window.addEventListener('unhandledrejection', (event) => {
  ErrorHandler('Unhandled promise rejection', event.reason)
})
document.addEventListener('contextmenu', event => {
  event.preventDefault()
  return false
}, { capture: true })
serviceWorker()`,
    "src/utils/InitServiceWorker.js": `export default async () => {
  const { registerSW } = await import('virtual:pwa-register')
  registerSW({
    onRegisteredSW(swUrl, reg) {
      if (reg) setInterval(() => reg.update().catch(() => {}), UPDATE_CHECK_INTERVAL_MS)
    },
  })
}`,
  };
  expect(await diagnose(files, "vue")).toEqual([]);
  expect(
    await diagnose(
      {
        ...files,
        "src/App.vue": `<script setup>
window.addEventListener('unhandledrejection', (event) => {
  ErrorHandler('Unhandled promise rejection', event.reason)
})
</script>`,
        "src/composables/useServiceWorker.js": `export function useServiceWorker(reg) {
  if (reg) setInterval(() => reg.update().catch(() => {}), UPDATE_CHECK_INTERVAL_MS)
}`,
      },
      "vue",
    ),
  ).toEqual(["VUE0004", "VUE0004"]);
});

test("tranxuanthang/lrcget src/composables/edit-lyrics-v2/useEditLyricsV2WordBoundaryDrag.js:245", async () => {
  const path = "src/composables/edit-lyrics-v2/useEditLyricsV2WordBoundaryDrag.js";
  const source = `export function useEditLyricsV2WordBoundaryDrag() {
  const stopBoundaryDrag = () => {
    document.removeEventListener('pointermove', handlePotentialDragStart)
    document.removeEventListener('pointermove', handlePointerMove)
  }
  const handlePointerMove = () => {}
  const handlePotentialDragStart = event => {
    document.removeEventListener('pointermove', handlePotentialDragStart)
    document.addEventListener('pointermove', handlePointerMove)
    updateDragPosition(event.clientX)
  }
  const startBoundaryDrag = (rightWordIndex, event, clientXToTime) => {
    event.preventDefault()
    if (!isWordSyncAvailable.value || rightWordIndex < 0 || rightWordIndex >= words.value.length) {
      return
    }
    document.addEventListener('pointermove', handlePotentialDragStart)
  }
  const cancelBoundaryInteraction = () => {
    dragState.value = null
    dragStartPos.value = null
    isDraggingBoundary.value = false
    stopBoundaryDrag()
  }
  return { startBoundaryDrag, cancelBoundaryInteraction }
}`;
  const caller = {
    "src/components/library/edit-lyrics-v2/SyncedWordTimingLane.vue": `<script setup>
import { useEditLyricsV2WordBoundaryDrag } from '../../../composables/edit-lyrics-v2/useEditLyricsV2WordBoundaryDrag.js'
const { cancelBoundaryInteraction } = useEditLyricsV2WordBoundaryDrag()
onUnmounted(() => {
  cancelBoundaryInteraction()
})
</script>`,
  };
  expect(await diagnose({ [path]: source, ...caller }, "vue")).toEqual([]);
  expect(
    await diagnose(
      {
        [path]: source.replace(
          "    stopBoundaryDrag()",
          "    if (skip) return\n    stopBoundaryDrag()",
        ),
        ...caller,
      },
      "vue",
    ),
  ).toEqual(["VUE0004", "VUE0004"]);
});

test("cgwire/website app/components/MetricsChart.vue:167", async () => {
  const path = "app/components/MetricsChart.vue";
  const source = `<script setup>
const svgEl = ref(null)
let ro
onMounted(() => {
  if (!svgEl.value) return
  ro = new ResizeObserver(entries => {
    for (const e of entries) width.value = e.contentRect.width
  })
  ro.observe(svgEl.value)
})
onBeforeUnmount(() => ro && ro.disconnect())
</script>`;
  expect(await diagnose({ [path]: source })).toEqual([]);
  expect(await diagnose({ [path]: source.replace("ro &&", "skip &&") })).toEqual(["VUE0004"]);
});

test("noracast/podcastfreaks.com components/global-player.vue:797 and pages/index.vue:1453", async () => {
  const player = "components/global-player.vue";
  const page = "pages/index.vue";
  const source = `<script>
export default {
  mounted: function() {
    window.addEventListener('beforeunload', this.onBeforeUnload)
    window.addEventListener('resize', this.measureLabel)
    this.measureLabel()
  },
  beforeUnmount: function() {
    window.removeEventListener('beforeunload', this.onBeforeUnload)
    window.removeEventListener('resize', this.measureLabel)
    this.releasePointer()
  },
}
</script>`;
  const observer = `<script>
export default {
  mounted: function() {
    if (window.ResizeObserver) {
      this.stickyObserver = new ResizeObserver(this.updateStickyMetrics)
      this.stickyObserver.observe(this.$refs.tools)
    }
  },
  beforeUnmount: function() {
    if (this.stickyObserver) this.stickyObserver.disconnect()
  },
}
</script>`;
  expect(await diagnose({ [player]: source, [page]: observer })).toEqual([]);
  expect(
    await diagnose({
      [player]: source.replace(
        "removeEventListener('resize', this.measureLabel)",
        "removeEventListener('resize', this.otherMethod)",
      ),
      [page]: observer.replace(
        "this.stickyObserver.disconnect()",
        "this.otherObserver.disconnect()",
      ),
    }),
  ).toEqual(["VUE0004", "VUE0004"]);
});

const offlinePath = "app/composables/ui/useOffline.ts";
const offline = `export function useOffline() {
  const isOnline = ref(true)
  const handleOnline = () => { isOnline.value = true }
  const handleOffline = () => { isOnline.value = false }

  if (import.meta.client) {
    onMounted(() => {
      window.addEventListener('online', handleOnline)
      window.addEventListener('offline', handleOffline)
    })
    onUnmounted(() => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    })
  }
  return { isOnline }
}`;

test("yeonjulee1005/dewdew_v5 app/composables/ui/useOffline.ts:14 and Ojansen/co-driver app/composables/useSustained.ts:18", async () => {
  const timerPath = "app/composables/useSustained.ts";
  const timer = `export function useSustained(source, sustainMs) {
  const sustained = ref(false)
  let timer = null
  watch(source, (cond) => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (cond) {
      timer = setTimeout(() => {
        sustained.value = true
        timer = null
      }, sustainMs)
    } else {
      sustained.value = false
    }
  }, { immediate: true })
  if (import.meta.client) {
    onBeforeUnmount(() => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    })
  }
  return sustained
}`;
  expect(await diagnose({ [offlinePath]: offline, [timerPath]: timer })).toEqual([
    "VUE0021",
    "VUE0025",
    "VUE0025",
  ]);
  expect(
    await diagnose({
      [offlinePath]: offline,
      [timerPath]: timer.replace("watch(source", "if (import.meta.client) watch(source"),
    }),
  ).toEqual(["VUE0025", "VUE0025"]);
  expect(
    await diagnose({
      [offlinePath]: offline.replace("    onUnmounted", "    if (skip) return\n    onUnmounted"),
      [timerPath]: timer.replace("if (import.meta.client) {", "if (skip) {"),
    }),
  ).toEqual(["VUE0004", "VUE0004", "VUE0021"]);
});

const dialogPath = "app/composables/useDialogHistory.ts";
const dialog = `export function useDialogHistory(isOpen) {
  const onPopState = () => { isOpen.value = false }
  watch(isOpen, (open, wasOpen) => {
    if (open === wasOpen) return
    if (open) {
      window.history.pushState({ ...window.history.state, dialogOpen: true }, '')
      window.addEventListener('popstate', onPopState)
      return
    }
    window.removeEventListener('popstate', onPopState)
  })
  onScopeDispose(() => {
    window.removeEventListener('popstate', onPopState)
  })
}`;

test("florianjs/nagare app/components/HeatmapModal.vue:19 and Nagell/portfolio-nuxt app/composables/useDialogHistory.ts:48", async () => {
  const path = "app/components/HeatmapModal.vue";
  const source = `<script setup lang="ts">
function close() { open.value = false }
function onKey(e: KeyboardEvent) { if (e.key === 'Escape') close() }
watch(open, (v) => {
  if (v) {
    window.addEventListener('keydown', onKey)
    document.documentElement.style.overflow = 'hidden'
  } else {
    window.removeEventListener('keydown', onKey)
    document.documentElement.style.overflow = ''
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
})
</script>`;
  expect(await diagnose({ [path]: source, [dialogPath]: dialog })).toEqual([]);
  expect(
    await diagnose({
      [path]: source.replace("onBeforeUnmount(() => {", "onMounted(() => {"),
      [dialogPath]: dialog.replace(
        "addEventListener('popstate', onPopState)",
        "addEventListener('popstate', () => onPopState())",
      ),
    }),
  ).toEqual(["VUE0004", "VUE0004", "VUE0021", "VUE0021"]);
});

test("wolfstar-project/wolfstar.rocks app/components/ui/timestamp/Timestamp.vue:52", async () => {
  const path = "app/components/ui/timestamp/Timestamp.vue";
  const source = `<script setup lang="ts">
const now = ref(new Date())
let timer: ReturnType<typeof setInterval> | undefined
watchEffect((onCleanup) => {
  if (props.format !== "relative" || props.tick <= 0) return
  timer = setInterval(() => {
    now.value = new Date()
  }, props.tick)
  onCleanup(() => clearInterval(timer))
})
onBeforeUnmount(() => clearInterval(timer))
</script>`;
  expect(await diagnose({ [path]: source })).toEqual([]);
  expect(
    await diagnose({ [path]: source.replace("  onCleanup", "  if (skip) return\n  onCleanup") }),
  ).toEqual(["VUE0004", "VUE0021"]);
});

test("directus/docs app/components/HomeHeroShader.vue:306 agrees with dewdew_v5 useOffline.ts:14 and portfolio-nuxt useDialogHistory.ts:48", async () => {
  const path = "app/components/HomeHeroShader.vue";
  const source = `<script setup lang="ts">
function init() {
  const el = getContainerEl()
  if (!canvas.value || !el) return
  window.addEventListener('resize', resize)
  loadImage()
}
function resize() { syncCanvasSize() }
onMounted(() => {
  init()
})
onBeforeUnmount(() => {
  cancelAnimationFrame(raf)
  window.removeEventListener('resize', resize)
})
</script>`;
  expect(await diagnose({ [path]: source, [offlinePath]: offline, [dialogPath]: dialog })).toEqual([
    "VUE0025",
    "VUE0025",
    "VUE0025",
  ]);
  expect(
    await diagnose({
      [path]: source.replace(
        "removeEventListener('resize', resize)",
        "removeEventListener('resize', resize, true)",
      ),
    }),
  ).toEqual(["VUE0004"]);
});

test("Rule-34/App app/pages/__ad-debug/push.vue:128 and srcdev/nuxt-components app/composables/useAnchoredPopover.ts:93", async () => {
  const push = "app/pages/__ad-debug/push.vue";
  const popover = "app/composables/useAnchoredPopover.ts";
  const source = `<script setup lang="ts">
  const trackedListeners = []
  function addTrackedListener(target, type, handler, options) {
    target.addEventListener(type, handler, options)
    trackedListeners.push({ target, type, handler, options })
  }
  function installInstrumentation() {
    addTrackedListener(window, 'focus', () => addEvent('focus'))
  }
  function uninstallInstrumentation() {
    if (!instrumentationInstalled.value) return
    for (const { target, type, handler, options } of trackedListeners) {
      target.removeEventListener(type, handler, options)
    }
    trackedListeners.length = 0
  }
  onUnmounted(uninstallInstrumentation)
  function armAds() {
    if (armed.value) return
    armed.value = true
    installInstrumentation()
  }
</script>
<template><button @click="armAds">Arm</button></template>`;
  const anchored = `export function useAnchoredPopover() {
  const schedulePositionUpdate = () => {}
  const addListeners = () => {
    if (needsPositioning.value) {
      window.addEventListener("resize", schedulePositionUpdate, { passive: true })
    }
  }
  const removeListeners = () => {
    window.removeEventListener("resize", schedulePositionUpdate)
  }
  const afterOpen = () => {
    if (needsPositioning.value) updatePosition()
    addListeners()
  }
  const handleToggle = (event) => {
    isOpen.value = event.newState === "open"
    if (isOpen.value) afterOpen()
    else removeListeners()
  }
  onBeforeUnmount(removeListeners)
  return { handleToggle }
}`;
  expect(await diagnose({ [push]: source, [popover]: anchored })).toEqual([]);
  expect(
    await diagnose({
      [popover]:
        anchored.slice(0, anchored.indexOf("  const handleToggle")) +
        "  onMounted(afterOpen)\n  onBeforeUnmount(removeListeners)\n}",
    }),
  ).toEqual(["VUE0025"]);
});

test("yeonjulee1005/dewdew_v5 app/composables/party/usePresence.ts:98", async () => {
  const path = "app/composables/party/usePresence.ts";
  const source = `let subscribers = 0
export function usePresence() {
  if (import.meta.client) {
    client ??= useSupabaseClient()
    onMounted(() => {
      subscribers += 1
      if (subscribers === 1) {
        connect()
        document.addEventListener('visibilitychange', handleVisibilityChange)
        window.addEventListener('beforeunload', disconnect)
      }
    })
    onUnmounted(() => {
      subscribers -= 1
      if (subscribers === 0) {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
        window.removeEventListener('beforeunload', disconnect)
        disconnect()
      }
    })
  }
}`;
  expect(await diagnose({ [path]: source })).toEqual([]);
  expect(
    await diagnose({
      [path]: source.replaceAll(/window\.(add|remove)EventListener/g, "$1EventListener"),
    }),
  ).toEqual([]);
  expect(
    await diagnose({
      [path]: source.replace(
        "export function usePresence() {",
        "export function usePresence() {\n  const disconnect = () => {}",
      ),
    }),
  ).toEqual(["VUE0004"]);
  expect(
    await diagnose({
      [path]: source.replace("subscribers += 1", "subscribers += 2"),
    }),
  ).toEqual(["VUE0004", "VUE0004"]);
  expect(
    await diagnose({
      [path]: source
        .replace("subscribers += 1", "")
        .replace("subscribers -= 1", "")
        .replaceAll(/subscribers === [01]/g, "true"),
    }),
  ).toEqual(["VUE0025", "VUE0025"]);
});

test("deferred cleanup calls a helper by reference, but direct registration captures its value", async () => {
  const path = "app/components/Listener.vue";
  const source = `<script setup>
const handler = () => {}
window.addEventListener('resize', handler)
let detach = () => window.removeEventListener('resize', handler)
onUnmounted(() => detach())
detach = () => {}
</script>`;
  expect(await diagnose({ [path]: source })).toEqual(["VUE0004"]);
  expect(await diagnose({ [path]: source.replace("() => detach()", "detach") })).toEqual([
    "VUE0025",
  ]);
});

test.each(["watchEffect", "onMounted", "mounted"])(
  "%s can acquire a listener after teardown if it suspends first",
  async (hook) => {
    const path = "app/components/Listener.vue";
    const body = `await ready; window.addEventListener('resize', handler)`;
    const remove = `window.removeEventListener('resize', handler)`;
    const source =
      hook === "mounted"
        ? `<script>
const handler = () => {}
export default { async mounted() { ${body} }, beforeUnmount() { ${remove} } }
</script>`
        : `<script setup>
const handler = () => {}
${hook}(async () => { ${body} })
onUnmounted(() => ${remove})
</script>`;
    expect(await diagnose({ [path]: source })).toEqual(
      hook === "watchEffect" ? ["VUE0004", "VUE0021"] : ["VUE0004"],
    );
    expect(await diagnose({ [path]: source.replace("await ready; ", "") })).toEqual(
      hook === "onMounted" ? ["VUE0025"] : [],
    );
  },
);

test("client teardown cannot release an interval acquired on the server", async () => {
  const path = "app/components/Timer.vue";
  const source = `<script setup>
let timer
watch(source, () => { clearInterval(timer); timer = setInterval(tick, 1000) }, { immediate: true })
if (import.meta.client) onBeforeUnmount(() => clearInterval(timer))
</script>`;
  expect(await diagnose({ [path]: source })).toEqual(["VUE0004", "VUE0021"]);
  expect(
    await diagnose({
      [path]: source.replace("if (import.meta.client) onBeforeUnmount", "onBeforeUnmount"),
    }),
  ).toEqual(["VUE0004", "VUE0021"]);
  expect(
    await diagnose({
      [path]: source.replace("watch(source", "if (import.meta.client) watch(source"),
    }),
  ).toEqual([]);
  expect(
    await diagnose({
      [path]: source
        .replace("watch(source", "if (!import.meta.server) watch(source")
        .replace("if (import.meta.client) onBeforeUnmount", "onBeforeUnmount"),
    }),
  ).toEqual([]);
});

test("computed import.meta properties do not prove a watcher is client-only", async () => {
  expect(
    await diagnose({
      "app/components/Timer.vue": `<script setup>
let timer
if (!import.meta['server']) {
  watch(source, () => { clearInterval(timer); timer = setInterval(tick, 1000) }, { immediate: true })
}
onBeforeUnmount(() => clearInterval(timer))
</script>`,
    }),
  ).toEqual(["VUE0004", "VUE0021"]);
});

test("Nuxt client component registration does not cover real-path imports", async () => {
  const path = "app/components/Timer.client.vue";
  const files = {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: new Date(Date.now() + 10000).toISOString(),
      components: [{ name: "Timer", file: path, mode: "client" }],
    }),
    "app/app.vue": "<template><Timer /></template>",
    [path]: `<script setup>
let timer
watch(source, () => { clearInterval(timer); timer = setInterval(tick, 1000) }, { immediate: true })
onBeforeUnmount(() => clearInterval(timer))
</script>`,
  };
  expect(await diagnose(files)).toEqual([]);
  expect(await diagnose({ "app/app.vue": files["app/app.vue"], [path]: files[path] })).toEqual([
    "VUE0021",
  ]);
  expect(
    await diagnose({
      ...files,
      "app/app.vue": `<script setup>
import DirectTimer from './components/Timer.client.vue'
</script>
<template><Timer /><DirectTimer /></template>`,
    }),
  ).toEqual(["VUE0021"]);
  const globApp = `<script setup>
const timers = import.meta.glob('./components/*.client.vue', { eager: true, import: 'default' })
const DirectTimer = Object.values(timers)[0]
</script>
<template><Timer /><component :is="DirectTimer" /></template>`;
  expect(await diagnose({ ...files, "app/app.vue": globApp })).toEqual(["VUE0021"]);
  for (const prefix of ["~/", "@/", "~~/app/", "@@/app/", "/app/", "/app/../app/"]) {
    expect(
      await diagnose({
        ...files,
        "app/app.vue": globApp.replace("./components/", `${prefix}components/`),
      }),
      prefix,
    ).toEqual(["VUE0021"]);
    expect(
      await diagnose({
        ...files,
        "app/app.vue": `<script setup>
const utils = import.meta.glob('${prefix}utils/*.ts', { eager: true })
</script>
<template><Timer /></template>`,
        "app/utils/format.ts": "export const format = String",
      }),
      prefix,
    ).toEqual([]);
  }
  expect(
    await diagnose({
      ...files,
      "app/app.vue": globApp.replace("./components/*.client.vue", "./components/*.server.vue"),
    }),
  ).toEqual([]);
  for (const [pattern, options, expected] of [
    ["./utils/*.ts", ", caseSensitive: true", []],
    ["./utils/{format,parse}.ts", "", []],
    ["./{utils,components}/{format.ts,Timer.client.vue}", ", caseSensitive: true", ["VUE0021"]],
  ] as const) {
    expect(
      await diagnose({
        ...files,
        "app/app.vue": globApp
          .replace("./components/*.client.vue", pattern)
          .replace("import: 'default'", `import: 'default'${options}`),
        "app/utils/format.ts": "export default String",
      }),
      pattern,
    ).toEqual(expected);
  }
  for (const [pattern, options] of [
    ["./*/../components/*.client.vue", ""],
    ["./*.client.vue", ", base: './components'"],
    ["./components/timer.client.vue", ", caseSensitive: false"],
  ] as const) {
    expect(
      await diagnose({
        ...files,
        "app/app.vue": globApp
          .replace("./components/*.client.vue", pattern)
          .replace("import: 'default'", `import: 'default'${options}`),
      }),
      pattern,
    ).toEqual(["VUE0021"]);
  }
  expect(
    await diagnose({
      ...files,
      "app/app.vue": globApp.replace(
        "'./components/*.client.vue'",
        "[`./components/*.client.vue`, '!./components/Timer.client.vue']",
      ),
    }),
  ).toEqual([]);
});

test("watcher teardown registration cannot assume the timer has been acquired", async () => {
  const path = "app/components/Timer.vue";
  const source = `<script setup>
let timer
watch(source, () => { clearInterval(timer); timer = setInterval(tick, 1000) })
if (import.meta.client) {
  if (timer) onBeforeUnmount(() => clearInterval(timer))
}
</script>`;
  expect(await diagnose({ [path]: source })).toEqual(["VUE0004", "VUE0021"]);
  expect(
    await diagnose({
      [path]: source.replace(
        "if (timer) onBeforeUnmount(() => clearInterval(timer))",
        "onBeforeUnmount(() => { if (timer) clearInterval(timer) })",
      ),
    }),
  ).toEqual([]);
});

test.each(["createApp", "createSSRApp", "defineComponent"])(
  "Options API created hook respects the %s constructor",
  async (factory) => {
    const source = `import { ${factory} as make } from 'vue'
export const app = make({
  created() { this.timer = setInterval(tick, 1000) },
  beforeUnmount() { clearInterval(this.timer) },
})`;
    expect(await diagnose({ "src/App.ts": source }, "vue")).toEqual(
      factory === "createApp" ? [] : ["VUE0004"],
    );
  },
);

test.each(["created", "beforeCreate"])(
  "Options API %s can acquire a timer during SSR",
  async (hook) => {
    const path = "app/components/Timer.vue";
    const source = `<script>
export default {
  ${hook}() { this.timer = setInterval(tick, 1000) },
  beforeUnmount() { clearInterval(this.timer) },
}
</script>`;
    expect(await diagnose({ [path]: source })).toEqual(["VUE0004"]);
    expect(
      await diagnose({
        [path]: source.replace("this.timer =", "if (import.meta.client) this.timer ="),
      }),
    ).toEqual([]);
  },
);

test.each(["beforeDestroy", "destroyed"])("Vue 3 does not call %s", async (hook) => {
  const path = "src/App.vue";
  const source = `<script>
export default {
  mounted() { window.addEventListener('resize', this.handle) },
  ${hook}() { window.removeEventListener('resize', this.handle) },
}
</script>`;
  expect(await diagnose({ [path]: source }, "vue")).toEqual(["VUE0004"]);
  expect(await diagnose({ [path]: source.replace(hook, "beforeUnmount") }, "vue")).toEqual([]);
});

test("standalone defineComponent function signatures own a Vue scope", async () => {
  const path = "src/App.ts";
  const source = `import { defineComponent as component, h, onUnmounted } from 'vue'
export default component(() => {
  const handler = () => {}
  window.addEventListener('resize', handler)
  return () => h('div')
})`;
  expect(await diagnose({ [path]: source }, "vue")).toEqual(["VUE0004"]);
  expect(
    await diagnose(
      {
        [path]: source.replace(
          "  return",
          "  onUnmounted(() => window.removeEventListener('resize', handler))\n  return",
        ),
      },
      "vue",
    ),
  ).toEqual(["VUE0025"]);
});

test("VueUse advice preserves explicit listener removal points", async () => {
  const result = await runProjectFixture({
    framework: "vue",
    dependencies: { "@vueuse/core": "^14.0.0" },
    rules: [preferUseEventListener],
    files: {
      "src/App.vue": `<script setup>
const handler = () => {}
window.addEventListener('resize', handler)
const detach = () => window.removeEventListener('resize', handler)
onBeforeUnmount(() => { detach(); window.dispatchEvent(new Event('resize')) })
</script>`,
    },
  });
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.suggestion).toContain(
    "call its returned stop handle at the original removal point, including in lifecycle hooks",
  );
});
