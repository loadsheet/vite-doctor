import { basename } from "pathe";
import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseTimers } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test("keeps the excalidrawNuxt one-frame wait when used in Nuxt app code", async () => {
  const source = `export async function waitForPaint(): Promise<void> {
  await new Promise<void>((r) => requestAnimationFrame(() => r()));
}
async function wait(intervalMs: number) {
  await new Promise(resolve => setTimeout(resolve, intervalMs))
  await new Promise<void>((done) => window.setTimeout(() => { done() }, intervalMs))
}
setTimeout(doWork, 200)
requestAnimationFrame(function tick() { requestAnimationFrame(tick) })
new Promise<void>((done) => setTimeout(() => { doWork(); done() }, 200))`;
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseTimers],
    files: {
      "app/__test-utils__/browser/waiters.ts": source,
      "app/utils/runtime-waiters.ts": source,
    },
  });
  expect(diagnostics.map(({ file, range }) => [basename(file), range?.line])).toEqual(
    [8, 9, 9, 10].map((line) => ["runtime-waiters.ts", line]),
  );
});

test("only exempts callbacks that settle the enclosing Promise without doing timer work", async () => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    rules: [preferUseTimers],
    files: {
      "app/waits.ts": `new Promise<number>(resolve => requestAnimationFrame(timestamp => resolve(timestamp)))
new Promise<number>(resolve => window.requestAnimationFrame(function (timestamp) { return resolve(timestamp) }))
new Promise<void>(resolve => { { setTimeout(resolve, 200) } })
new Promise<number>(resolve => setTimeout(() => resolve(updateState()), 200))
new Promise<number>(resolve => requestAnimationFrame(timestamp => resolve(timestamp + updateState())))
new Promise<void>(resolve => { { const resolve = updateState; setTimeout(resolve, 200) } })
new Promise<void>(resolve => { { const resolve = updateState; setTimeout(() => resolve(), 200) } })
new Promise<void>(resolve => requestAnimationFrame(resolve => resolve()))
new Promise<void>(resolve => requestAnimationFrame((timestamp = updateState()) => resolve()))
new Promise<void>(resolve => setInterval(resolve, 200))
new Promise<void>(resolve => { resolve = updateState; setTimeout(resolve, 200) })
new Promise<void>(resolve => setTimeout(function* () { resolve() }, 200))`,
      "app/Wait.vue": `<script setup lang="ts">
new Promise<number>(resolve => requestAnimationFrame(timestamp => resolve(timestamp)))
new Promise<boolean>(resolve => setTimeout(() => resolve(true), 200))
new Promise<number>(resolve => setTimeout(() => resolve(state.value), 200))
</script>`,
    },
  });
  expect(diagnostics.map(({ file, range }) => [file && basename(file), range?.line])).toEqual([
    ["Wait.vue", 4],
    ...[4, 5, 6, 7, 8, 9, 10, 11, 12].map((line) => ["waits.ts", line]),
  ]);
});
