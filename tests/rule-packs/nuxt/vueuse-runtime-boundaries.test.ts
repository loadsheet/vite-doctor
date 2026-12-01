import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import {
  preferUseBreakpoints,
  preferUseEventListener,
  preferUseScrollAndElement,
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
