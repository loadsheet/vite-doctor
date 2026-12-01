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
    "VUE0025",
    "VUE0025",
  ]);
  expect(
    await diagnose({
      [offlinePath]: offline.replace("    onUnmounted", "    if (skip) return\n    onUnmounted"),
      [timerPath]: timer.replace("if (import.meta.client)", "if (skip)"),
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
