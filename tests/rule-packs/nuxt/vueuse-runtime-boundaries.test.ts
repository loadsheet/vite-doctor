import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  preferUseBreakpoints,
  preferUseEventListener,
  preferUseObservers,
  preferUseScrollAndElement,
  preferUseStorage,
  preferUseTimers,
  preferUseWindowSize,
} from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test.each([
  [
    "harlan-zw/requestindexing.com layers/pro-gsc/server/utils/gscdump-client.ts:190",
    {
      "layers/pro-gsc/nuxt.config.ts": "export default defineNuxtConfig({})",
      "layers/pro-gsc/server/utils/gscdump-client.ts":
        "export async function provision() { await new Promise(resolve => setTimeout(resolve, intervalMs)) }",
    },
  ],
  [
    "ventic/ventic app/boot-diagnostics.js:401",
    {
      "nuxt.config.ts": `import { readFileSync } from 'node:fs'
const bootDiagnostics = readFileSync(new URL('app/boot-diagnostics.js', import.meta.url), 'utf8')
  .replace('__VERSION__', version)
export default defineNuxtConfig({ app: { head: { script: [{ innerHTML: bootDiagnostics }] } } })`,
      "app/boot-diagnostics.js": `setTimeout(check, HINT_MS)
window.addEventListener('error', onError)
new ResizeObserver(onResize).observe(document.body)
const width = window.innerWidth`,
    },
  ],
  [
    "Nagell/portfolio-nuxt tools/design-system/src/hooks/use-mobile.tsx:9",
    {
      "tools/design-system/src/hooks/use-mobile.tsx": `import * as React from "react"
export function useIsMobile() {
  React.useEffect(() => {
    const mql = window.matchMedia('(max-width: 767px)')
    const onChange = () => setIsMobile(window.innerWidth < MOBILE_BREAKPOINT)
    mql.addEventListener("change", onChange)
  }, [])
}`,
    },
  ],
  [
    "React JSX inside the Nuxt source directory",
    {
      "app/components/ReactWidget.tsx": `import { useEffect } from 'react'
export function Widget() {
  useEffect(() => { window.matchMedia('(max-width: 767px)') }, [])
  return <div />
}`,
    },
  ],
  [
    "alexanderop/excalidrawNuxt app/__test-utils__/commands/canvasWheel.ts:33",
    {
      "app/__test-utils__/commands/canvasWheel.ts": `await frame.evaluate(({ sel, px, py }) => {
  const el = document.querySelector(sel);
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const evt = new WheelEvent("wheel", { clientX: rect.left + px, clientY: rect.top + py });
  el.dispatchEvent(evt);
}, args)`,
    },
  ],
] as const)("%s does not run with a Vue composable scope", async (_source, files) => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [
      preferUseBreakpoints,
      preferUseEventListener,
      preferUseObservers,
      preferUseScrollAndElement,
      preferUseTimers,
      preferUseWindowSize,
    ],
    files: {
      ...files,
      "app/composables/useUI.ts": "export const useUI = () => matchMedia('(max-width: 767px)')",
    },
  });
  expect(diagnostics.map(({ code, file }) => [code, file.split("/").pop()])).toEqual([
    ["NUXT0069", "useUI.ts"],
  ]);
});

test.each(["config", "extensionless config", "current manifest", "stale manifest"])(
  "keeps advice for an external app plugin from %s",
  async (source) => {
    const { diagnostics } = await runProjectFixture({
      framework: "nuxt",
      rules: [preferUseBreakpoints],
      files: {
        "nuxt.config.js": `export default defineNuxtConfig({ plugins: ['~~/client/viewport${source === "extensionless config" ? "" : ".ts"}'] })`,
        "nuxt.config.ts":
          "export default defineNuxtConfig({ plugins: ['~~/client/unregistered.ts'] })",
        ...(source.endsWith("manifest")
          ? {
              ".nuxt/doctor.manifest.json": JSON.stringify({
                generatedAt:
                  source === "current manifest"
                    ? "2999-01-01T00:00:00.000Z"
                    : "2000-01-01T00:00:00.000Z",
                appDir: "app",
                pluginFiles: ["client/previous.ts"],
              }),
            }
          : {}),
        "app/app.vue": "<template><div /></template>",
        "client/viewport.ts":
          "export default defineNuxtPlugin(() => window.matchMedia('(max-width: 767px)'))",
        "client/previous.ts":
          "export default defineNuxtPlugin(() => window.matchMedia('(max-width: 767px)'))",
        "client/unregistered.ts": "window.matchMedia('(max-width: 767px)')",
      },
    });
    expect(
      new Set(diagnostics.map(({ code, file }) => `${code}:${file.split("/").pop()}`)),
    ).toEqual(
      new Set([source === "current manifest" ? "NUXT0069:previous.ts" : "NUXT0069:viewport.ts"]),
    );
  },
);

test("uses the JS config before TS to identify inlined head scripts", async () => {
  const config = (file: string) => `import { readFileSync } from 'node:fs'
export default defineNuxtConfig({ app: { head: { script: [
  { innerHTML: readFileSync(new URL('${file}', import.meta.url), 'utf8') }
] } } })`;
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseTimers],
    files: {
      "nuxt.config.js": config("app/boot.js"),
      "nuxt.config.ts": config("app/utils/useTimer.js"),
      "app/boot.js": "setTimeout(boot, 500)",
      "app/utils/useTimer.js":
        "import { ref } from 'vue'; export const useTimer = () => setTimeout(() => ref(0), 500)",
    },
  });
  expect(diagnostics.map(({ file }) => file.split("/").pop())).toEqual(["useTimer.js"]);
});

test("only suggests VueUse for browser storage references in Nuxt app files", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseStorage],
    files: {
      "app/composables/useTheme.ts": `const sessionStorage = new Map()
sessionStorage.get('theme')
export const useTheme = () => window['localStorage'].getItem('theme')`,
      "app/__test-utils__/theme.ts": "window['localStorage'].getItem('theme')",
    },
  });
  expect(diagnostics.map(({ file, range }) => [file.split("/").pop(), range?.line])).toEqual([
    ["useTheme.ts", 3],
  ]);
});
