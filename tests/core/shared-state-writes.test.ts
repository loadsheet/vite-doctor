import { join } from "pathe";
import { expect, test } from "vite-plus/test";
import { createRule, type DoctorRule } from "../../src/core/index.ts";
import {
  findSharedStateWrites,
  type SharedStateBinding,
  type SharedStateWrite,
} from "../../src/core/internal/shared-state-writes.ts";
import { runRuleFixture } from "../../src/core/testkit.ts";

function captureWrites(binding: SharedStateBinding): {
  rule: DoctorRule;
  writes: () => SharedStateWrite[];
  graphLookups: () => number;
} {
  let captured: SharedStateWrite[] | undefined;
  let graphLookups = 0;
  const rule = createRule({
    meta: {
      id: "test/shared-state-writes",
      title: "Capture shared state writes",
      category: "state",
      severity: "info",
      execution: "workspace",
      cacheScope: "none",
    },
    create(ctx) {
      return {
        async onWorkspaceEnd() {
          const graph = await ctx.inventory.importGraph();
          const measuredGraph = {
            ...graph,
            importersOf(file: string) {
              graphLookups++;
              return graph.importersOf(file);
            },
            importsOf(file: string) {
              graphLookups++;
              return graph.importsOf(file);
            },
          };
          captured = await findSharedStateWrites(ctx, measuredGraph, {
            ...binding,
            file: join(ctx.project.root, binding.file),
          });
        },
      };
    },
  });
  return {
    rule,
    graphLookups: () => graphLookups,
    writes: () => {
      if (!captured) throw new Error("The capture Rule did not run.");
      return captured;
    },
  };
}

test("cyclic namespaces do not enumerate paths unused by consumers", async () => {
  const capture = captureWrites({ file: "store.ts", exportName: "store", shape: "reactive" });
  const features = Array.from({ length: 8 }, (_, index) => `feature${index}`);
  const files = {
    "store.ts": "export const store = { count: 0 }",
    "index.ts": [
      `export { store } from './store'`,
      ...features.map((name) => `export * as ${name} from './${name}'`),
    ].join("\n"),
    ...Object.fromEntries(
      features.map((name) => [`${name}.ts`, `export * as packageApi from './index'`]),
    ),
    "a.ts": `import { store } from './index'; store.count++`,
    "b.ts": `import { store } from './index'; store.count = 2`,
    "c.ts": `import * as api from './index';
api.feature0.packageApi.feature0.packageApi.store.count--;
api.feature0.packageApi.feature0.store.count++`,
  };
  await runRuleFixture({ rule: capture.rule, files });

  expect(capture.writes().map(({ target }) => target)).toEqual([
    "store.count",
    "store.count",
    "api.feature0.packageApi.feature0.packageApi.store.count",
  ]);
  expect(capture.graphLookups()).toBeLessThanOrEqual(2 * Object.keys(files).length);
});

test("call access finds writes to what importers get from calling the export", async () => {
  const capture = captureWrites({
    file: "src/stores/counter.ts",
    exportName: "useCounter",
    shape: "reactive",
    access: "call",
    collectionAt: (path) => (path.length === 1 && path[0] === "tags" ? "set" : undefined),
  });
  const result = await runRuleFixture({
    rule: capture.rule,
    files: {
      "src/stores/counter.ts": `export const useCounter = defineStore('counter', { state: () => ({ count: 0, tags: new Set<string>() }) })`,
      "src/components/A.vue": `<script setup lang="ts">
import { useCounter } from '../stores/counter'
const counter = useCounter()
counter.count++
counter.tags.add('a')
counter.$patch({ count: 1 })
useCounter().count = 2
</script>
<template><input v-model="counter.count"><p>{{ counter.count }}</p></template>`,
    },
  });

  expect(result.diagnostics).toEqual([]);
  expect(
    capture
      .writes()
      .map((write) => [
        write.file.slice(result.root.length + 1),
        write.range.line,
        write.kind,
        write.in,
        write.target,
      ]),
  ).toEqual([
    ["src/components/A.vue", 4, "update", "script", "counter.count"],
    ["src/components/A.vue", 5, "mutating-call", "script", "counter.tags"],
    ["src/components/A.vue", 7, "assignment", "script", "useCounter().count"],
    ["src/components/A.vue", 9, "v-model", "template", "counter.count"],
  ]);
});

test("template writes follow Vue directive scopes and raw source offsets", async () => {
  const capture = captureWrites({
    file: "src/store.ts",
    exportName: "store",
    shape: "reactive",
    collectionAt: (path) => (path.length === 1 && path[0] === "items" ? "array" : undefined),
  });
  const component = `<script setup lang="ts">
import { store } from './store'
</script>
<template>
  <button @click="(store as any).count++">TS</button>
  <li v-for="store in [1]" @click="store.count++" />
  <Comp v-slot="{ store }"><b @click="store.count++" /></Comp>
  <button @click="store.count++; store.items.push($event)" />
  <button @[store.count++]="ready" />
  <div v-pre @click="store.count++">{{ store.count++ }}</div>
  <p :title="ready &amp;&amp; (store.count = 1)" />
  <button @click="(() => { function update() { store.count++ } update() })()" />
  <button @click="(() => { function update(store) { store.count++ } update({}) })()" />
  <button @click="(() => { function update() { store.count++; var store } update() })()" />
  <p v-for="(row, i) of ok &amp;&amp; (store.count++, rows)" />
  <p v-for="(row = &quot;x&quot;, i) of (store.count += 2, rows)" />
  <p :title="'&#128;' &amp;&amp; (store.count += 3)" />
  <button @click="(() => { class Update { run() { store.count += 4 } } new Update().run() })()" />
  <button @click="(() => { class Update { run(store) { store.count += 5 } } new Update().run({}) })()" />
  <button @click="(() => { class Update { static { store.count += 6; var store } } store.count += 7 })()" />
</template>`;
  const result = await runRuleFixture({
    rule: capture.rule,
    files: {
      "src/store.ts": "export const store = reactive({ count: 0, items: [] })",
      "src/Template.vue": component,
      "src/Pug.vue": `<script setup>import { store } from './store'</script>
<template lang="pug">button(@click="store.count++")</template>`,
    },
  });

  expect(
    capture
      .writes()
      .map((write) => [
        write.file.slice(result.root.length + 1),
        write.range.line,
        write.kind,
        write.target,
        component.slice(write.range.start, write.range.end),
      ]),
  ).toEqual([
    ["src/Template.vue", 5, "update", "(store as any).count", "(store as any).count++"],
    ["src/Template.vue", 8, "update", "store.count", "store.count++"],
    ["src/Template.vue", 8, "mutating-call", "store.items", "store.items.push($event)"],
    ["src/Template.vue", 9, "update", "store.count", "store.count++"],
    ["src/Template.vue", 11, "assignment", "store.count", "store.count = 1"],
    ["src/Template.vue", 12, "update", "store.count", "store.count++"],
    ["src/Template.vue", 15, "update", "store.count", "store.count++"],
    ["src/Template.vue", 16, "assignment", "store.count", "store.count += 2"],
    ["src/Template.vue", 17, "assignment", "store.count", "store.count += 3"],
    ["src/Template.vue", 18, "assignment", "store.count", "store.count += 4"],
    ["src/Template.vue", 20, "assignment", "store.count", "store.count += 7"],
  ]);
});
