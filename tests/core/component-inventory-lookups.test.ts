import { expect, test } from "vite-plus/test";
import { createRule, type ComponentUsageGraph } from "../../src/core/index.ts";
import { runProjectFixture } from "../../src/core/testkit.ts";

function captureGraph() {
  let captured: ComponentUsageGraph | undefined;
  const rule = createRule({
    meta: {
      id: "test/component-lookups",
      title: "Capture component usage",
      category: "architecture",
      severity: "info",
      execution: "workspace",
      cacheScope: "none",
    },
    create(ctx) {
      return {
        async onWorkspaceEnd() {
          captured = await ctx.inventory.componentUsage();
        },
      };
    },
  });
  return {
    rule,
    graph: () => {
      if (!captured) throw new Error("The capture Rule did not run.");
      return captured;
    },
  };
}

const manifest = JSON.stringify({
  generatedAt: new Date(Date.now() + 10_000).toISOString(),
  appDir: "app",
  componentIslands: "auto",
  appRegistrationIgnore: { patterns: [], layerRoots: ["."], fileHash: null },
  appRegistration: { components: { directories: [], files: [] } },
  resolvedComponents: [
    { name: "Clock", file: "app/components/Clock.vue", mode: "all" },
    { name: "Gauge", file: "app/components/Gauge.vue", mode: "all", global: true },
  ],
});

async function untrackedBy(lookup: string) {
  const { rule, graph } = captureGraph();
  const result = await runProjectFixture({
    framework: "nuxt",
    rules: [rule],
    files: {
      ".nuxt/doctor.manifest.json": manifest,
      "app/components/Clock.vue": "<template><p>clock</p></template>",
      "app/components/Gauge.vue": "<template><p>gauge</p></template>",
      "app/lookup.tsx": `import { resolveComponent } from 'vue'\n${lookup}`,
    },
  });
  const files = (name: string) =>
    graph()
      .components.get(`${result.root}/app/components/${name}.vue`)
      ?.indirectImporters.map((file) => file.slice(result.root.length + 1));
  return { clock: files("Clock"), gauge: files("Gauge") };
}

test.each([
  ["a string literal", "resolveComponent('Clock')", ["app/lookup.tsx"], []],
  ["a template literal without expressions", "resolveComponent(`Clock`)", ["app/lookup.tsx"], []],
  [
    "a template literal with an expression",
    "resolveComponent(`Clock${'x'}`)",
    [],
    ["app/lookup.tsx"],
  ],
  ["a wrapped string literal", "resolveComponent('Clock' as const)", [], ["app/lookup.tsx"]],
  ["a call without arguments", "resolveComponent()", [], ["app/lookup.tsx"]],
  ["a member call of a global name", "this.resolveComponent('Gauge')", [], ["app/lookup.tsx"]],
  ["a member call of a local name", "this.resolveComponent('Clock')", [], []],
  ["a computed member call", "this['resolveComponent']('Gauge')", [], []],
] as const)("a lookup by %s", async (_, lookup, clock, gauge) => {
  const found = await untrackedBy(lookup);
  expect(found.clock).toEqual(clock);
  expect(found.gauge).toEqual(gauge);
});
