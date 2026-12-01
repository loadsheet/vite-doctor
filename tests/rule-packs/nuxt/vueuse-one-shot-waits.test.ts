import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseTimers } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("alexanderop/excalidrawNuxt app/__test-utils__/browser/waiters.ts:22 keeps a one-frame wait", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseTimers],
    files: {
      "app/__test-utils__/browser/waiters.ts": `export async function waitForPaint(): Promise<void> {
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
}
async function wait(intervalMs: number) {
  await new Promise(resolve => setTimeout(resolve, intervalMs))
  await new Promise<void>((done) => window.setTimeout(() => { done() }, intervalMs))
}
setTimeout(doWork, 200)
requestAnimationFrame(function tick() { requestAnimationFrame(tick) })
new Promise<void>((done) => setTimeout(() => { doWork(); done() }, 200))`,
    },
  });
  expect(diagnostics.map(({ range }) => range?.line)).toEqual([8, 9, 9, 10]);
});
