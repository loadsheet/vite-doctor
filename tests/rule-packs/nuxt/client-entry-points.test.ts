import { writeFileSync } from "node:fs";
import { join, relative } from "pathe";
import { expect, test } from "vite-plus/test";
import { runViteDoctor } from "../../../src/doctor.ts";
import {
  navigateToExternal,
  noBrowserGlobalInUniversalCode,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";
import { createProjectFixture, runRuleFixture } from "../../../src/core/testkit.ts";

async function reported(files: Record<string, string>) {
  const result = await runRuleFixture({
    rule: noBrowserGlobalInUniversalCode,
    framework: "nuxt",
    files,
  });
  return result.diagnostics
    .map((item) => `${item.file?.replace(/^.*?\/(app|pages)\//, "$1/")}:${item.range?.line}`)
    .sort();
}

const crisp = `export default defineNuxtPlugin(() => {
  const { accepted } = useCookieConsent()

  const loadCrisp = () => {
    if (window.$crisp) return
    window.$crisp = []
    const s = document.createElement('script')
    document.getElementsByTagName('head')[0].appendChild(s)
  }

  if (accepted.value) loadCrisp()
  else watch(accepted, value => value && loadCrisp())
})
`;

const youtube = `export default defineNuxtPlugin(() => {
  const tag = document.createElement('script')
  window.onYouTubeIframeAPIReady = function () {}
})
`;

test("plugins nuxt.config registers with mode: 'client' are not reported (cgwire/website app/plugins/crisp.js:10)", async () => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({
  plugins: [
    { src: '~/plugins/youtube', mode: 'client', ssr: false },
    { src: '~/plugins/crisp.js', mode: 'client' },
  ],
})
`,
      "app/plugins/crisp.js": crisp,
      "app/plugins/youtube.js": youtube,
    }),
  ).toEqual([]);
});

test("plugins nuxt.config registers by a literal root-relative path are recognized", async () => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({
  plugins: [{ src: 'app/custom/youtube.js', mode: 'client' }],
})
`,
      "app/custom/youtube.js": youtube,
    }),
  ).toEqual([]);
});

test.each([
  "{ src: '~~/app/plugins/youtube.js', ssr: false }",
  "{ src: '~/plugins/youtube.js', mode: 'client', ssr: true }",
  "'~/plugins/youtube', { src: '~/plugins/youtube.js', mode: 'client' }",
  "{ src: '~/plugins/youtube.ts', mode: 'client' }",
])("does not skip a universal plugin for registration %s", async (plugins) => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({ plugins: [${plugins}] })`,
      "app/plugins/youtube.js": youtube,
      "app/plugins/youtube.ts": plugins.includes("youtube.ts")
        ? "export default defineNuxtPlugin(() => {})"
        : "",
    }),
  ).toEqual(["app/plugins/youtube.js:2", "app/plugins/youtube.js:3"]);
});

test("client plugin registration does not hide named exports or direct default imports", async () => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({
  plugins: [{ src: '~/plugins/viewport.ts', mode: 'client' }],
})`,
      "app/plugins/viewport.ts": `export const moduleWidth = window.innerWidth
export function readWidth() { return window.innerWidth }
export default defineNuxtPlugin(() => { console.log(window.innerWidth) })`,
      "app/pages/index.vue": `<script setup>
import install, { readWidth } from '../plugins/viewport'
readWidth()
install()
</script>`,
    }),
  ).toEqual([
    "app/plugins/viewport.ts:1",
    "app/plugins/viewport.ts:2",
    "app/plugins/viewport.ts:3",
  ]);
});

const viewportRegistration = `export default defineNuxtConfig({
  plugins: [{ src: '~/plugins/viewport.ts', mode: 'client' }],
})`;

test.each<[string, string]>([
  [
    "object hook",
    "export default defineNuxtPlugin({ hooks: { 'app:created'() { window.scrollTo(0, 0) } } })",
  ],
  [
    "import alias",
    "import { defineNuxtPlugin as plugin } from '#app'; export default plugin(() => window.innerWidth)",
  ],
  [
    "local function",
    "function setup() { return window.innerWidth }; export default defineNuxtPlugin(setup)",
  ],
  [
    "local object setup",
    "const setup = () => window.innerWidth; export default defineNuxtPlugin({ setup })",
  ],
  [
    "local hook",
    "const created = () => window.innerWidth; export default defineNuxtPlugin({ hooks: { 'app:created': created } })",
  ],
  [
    "composable-like callback name",
    "export default defineNuxtPlugin(function useViewport() { return window.innerWidth })",
  ],
])("recognizes the client plugin's %s", async (_form, plugin) => {
  expect(
    await reported({
      "nuxt.config.ts": viewportRegistration,
      "app/plugins/viewport.ts": plugin,
    }),
  ).toEqual([]);
});

test.each<[string, string[]]>([
  ["install()", []],
  ["install.hooks['app:created']()", ["app/plugins/viewport.ts:1"]],
  ["", ["app/plugins/viewport.ts:1"]],
])("traces a registered hook separately from setup: %s", async (call, expected) => {
  expect(
    await reported({
      "nuxt.config.ts": viewportRegistration,
      "app/plugins/viewport.ts":
        "export default defineNuxtPlugin({ hooks: { 'app:created'() { window.scrollTo(0, 0) } } })",
      "app/pages/index.vue": `<script setup>
import install from '../plugins/viewport'
${call}
</script>${call ? "" : "<template>{{ install.hooks['app:created']() }}</template>"}`,
    }),
  ).toEqual(expected);
});

test("does not assign plugin semantics to a shadowed wrapper", async () => {
  expect(
    await reported({
      "nuxt.config.ts": viewportRegistration,
      "app/plugins/viewport.ts": `const defineNuxtPlugin = (fn) => fn()
export default defineNuxtPlugin(() => window.innerWidth)`,
    }),
  ).toEqual(["app/plugins/viewport.ts:2"]);
});

test.each(["install()", "install.setup()"])("traces object plugin setup via %s", async (call) => {
  expect(
    await reported({
      "nuxt.config.ts": viewportRegistration,
      "app/plugins/viewport.ts":
        "export default defineNuxtPlugin({ setup: () => window.innerWidth })",
      "app/pages/index.vue": `<script setup>import install from '../plugins/viewport'; ${call}</script>`,
    }),
  ).toEqual(["app/plugins/viewport.ts:1"]);
});

test.each([false, true])(
  "traces shared plugin hooks only when called (SSR call: %s)",
  async (ssr) => {
    expect(
      await reported({
        "nuxt.config.ts": viewportRegistration,
        "app/plugins/viewport.ts": `const run = () => window.innerWidth
export default defineNuxtPlugin({ hooks: { 'app:created': run, 'app:beforeMount': run } })`,
        ...(ssr
          ? {
              "app/pages/index.vue": `<script setup>
import install from '../plugins/viewport'
install.hooks['app:beforeMount']()
</script>`,
            }
          : {}),
      }),
    ).toEqual(ssr ? ["app/plugins/viewport.ts:1"] : []);
  },
);

test("keeps independent SSR calls to a registered local callback", async () => {
  expect(
    await reported({
      "nuxt.config.ts": viewportRegistration,
      "app/plugins/viewport.ts": `export const setup = () => window.innerWidth
export default defineNuxtPlugin({ setup })`,
      "app/pages/index.vue": `<script setup>
import { setup } from '../plugins/viewport'
setup()
</script>`,
    }),
  ).toEqual(["app/plugins/viewport.ts:1"]);
});

test("warm cache follows plugin mode edits without changing plugin files", async () => {
  const fixture = createProjectFixture({
    framework: "nuxt",
    files: {
      "app/plugins/a.ts": "export default defineNuxtPlugin(() => window.innerWidth)",
      "app/plugins/b.ts": "export default defineNuxtPlugin(() => window.innerWidth)",
    },
  });
  try {
    const {
      project: { root },
    } = await fixture.run({});
    const options = { root, rules: noBrowserGlobalInUniversalCode.meta.id };
    const run = async (cache: boolean) =>
      (await runViteDoctor({ ...options, cache })).diagnostics
        .filter(({ code }) => code === "NUXT0029")
        .map(({ file }) => relative(root, file!));
    for (const mode of ["client", "all", "client"]) {
      writeFileSync(
        join(root, "nuxt.config.ts"),
        `export default defineNuxtConfig({ plugins: [
        { src: '~/plugins/a.ts', mode: 'client' },
        { src: '~/plugins/b.ts', mode: '${mode}' },
      ] })`,
      );
      const expected = mode === "all" ? ["app/plugins/b.ts"] : [];
      expect(await run(false)).toEqual(expected);
      expect(await run(true)).toEqual(expected);
    }
  } finally {
    await fixture.dispose();
  }
});

test.each(["defineComponent", "defineNuxtComponent"])(
  "recognizes source-only Nuxt auto-import %s",
  async (api) => {
    expect(
      await reported({
        "app/pages/index.vue": `<script>export default ${api}({ mounted() { window.scrollTo(0, 0) } })</script>`,
      }),
    ).toEqual([]);
  },
);

test.each([false, true])(
  "recognizes an explicit #imports component wrapper when auto-injection is disabled (manifest: %s)",
  async (manifest) => {
    expect(
      await reported({
        "nuxt.config.ts": "export default defineNuxtConfig({ imports: { autoImport: false } })",
        ...(manifest
          ? {
              ".nuxt/doctor.manifest.json": JSON.stringify({
                generatedAt: "2100-01-01T00:00:00.000Z",
                autoImportEnabled: false,
                autoImports: [{ name: "defineNuxtComponent", from: "#app/composables/component" }],
              }),
            }
          : {}),
        "app/pages/index.vue": `<script>
import { defineNuxtComponent as component } from '#imports'
export default component({ mounted() { window.scrollTo(0, 0) } })
</script>`,
        "app/pages/unbound.vue": `<script>export default defineNuxtComponent({ mounted() { window.scrollTo(0, 0) } })</script>`,
      }),
    ).toEqual(["app/pages/unbound.vue:1"]);
  },
);

test.each([
  { autoImport: "process.env.NODE_ENV !== 'test'", fallback: true },
  { autoImport: "false", fallback: false },
])(
  "preserves source-only diagnostic fallback for autoImport: $autoImport",
  async ({ autoImport, fallback }) => {
    const fixture = createProjectFixture({
      framework: "nuxt",
      files: {
        "nuxt.config.ts": `export default defineNuxtConfig({ imports: { autoImport: ${autoImport} } })`,
        "app/utils/read-width.ts": "export const readWidth = () => window.innerWidth",
        "app/pages/index.vue": `<script setup>
readWidth()
await navigateTo('https://example.test')
</script>`,
        "app/pages/options.vue": `<script>export default defineNuxtComponent({ mounted() { window.scrollTo(0, 0) } })</script>`,
      },
    });
    try {
      const { diagnostics, project } = await fixture.run({
        rules: [noBrowserGlobalInUniversalCode, navigateToExternal],
        run: {
          analyses: "graph",
          rules: `${noBrowserGlobalInUniversalCode.meta.id},${navigateToExternal.meta.id}`,
        },
      });
      expect(diagnostics.map(({ code }) => code).sort()).toEqual(
        fallback ? ["NUXT0029", "NUXT0029", "NUXT0101"] : ["NUXT0029"],
      );
      expect(
        project.evidenceGaps?.some(({ message }) =>
          message.includes("which names Nuxt auto-imports"),
        ) ?? false,
      ).toBe(fallback);
    } finally {
      await fixture.dispose();
    }
  },
);

test.each(["missing", "stale", "current"])(
  "keeps SSR diagnostics for custom wrappers with a %s registry",
  async (registry) => {
    const provider =
      "{ from: '~/compat/component', name: 'createPage', as: 'defineComponent', priority: 100 }";
    for (const explicit of [false, true]) {
      expect(
        await reported({
          "nuxt.config.ts": `export default defineNuxtConfig({ imports: { autoImport: ${!explicit}, imports: [${provider}] } })`,
          "app/compat/component.ts":
            "export const createPage = (options) => ({ setup() { options.mounted(); return () => null } })",
          ...(registry === "missing"
            ? {}
            : {
                ".nuxt/doctor.manifest.json": JSON.stringify({
                  generatedAt:
                    registry === "stale" ? "2000-01-01T00:00:00.000Z" : "2100-01-01T00:00:00.000Z",
                  autoImportEnabled: !explicit,
                  autoImports: [
                    registry === "stale"
                      ? { name: "defineComponent", from: "vue" }
                      : { name: "createPage", as: "defineComponent", from: "~/compat/component" },
                  ],
                }),
              }),
          "app/pages/index.vue": `<script>
${explicit ? "import { defineComponent as component } from '#imports'" : "const component = undefined"}
export default ${explicit ? "component" : "defineComponent"}({ mounted() { window.scrollTo(0, 0) } })
</script>`,
          "app/pages/direct.vue": `<script>import { defineComponent } from 'vue'; export default defineComponent({ mounted() { window.scrollTo(0, 0) } })</script>`,
        }),
      ).toEqual(["app/pages/index.vue:3"]);
    }
  },
);

test("keeps SSR diagnostics for an eagerly invoking auto-imported plugin wrapper", async () => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({
      plugins: [{ src: '~/plugins/viewport.ts', mode: 'client' }],
      imports: { imports: [{ from: '~/compat/plugin', name: 'run', as: 'defineNuxtPlugin', priority: 100 }] },
    })`,
      "app/compat/plugin.ts": "export const run = (callback) => callback()",
      "app/plugins/viewport.ts": "export default defineNuxtPlugin(() => window.innerWidth)",
      "app/pages/index.vue": `<script setup>import '../plugins/viewport'</script>`,
    }),
  ).toEqual(["app/plugins/viewport.ts:1"]);
});

test("plugins nuxt.config registers for both server and client are still reported", async () => {
  expect(
    await reported({
      "nuxt.config.ts": `export default defineNuxtConfig({
  plugins: [{ src: '~/plugins/youtube' }, { src: '~/plugins/crisp.js', mode: 'all', ssr: false }],
})
`,
      "app/plugins/crisp.js": crisp,
      "app/plugins/youtube.js": youtube,
    }),
  ).toEqual([
    "app/plugins/crisp.js:5",
    "app/plugins/crisp.js:6",
    "app/plugins/crisp.js:7",
    "app/plugins/crisp.js:8",
    "app/plugins/youtube.js:2",
    "app/plugins/youtube.js:3",
  ]);
});

const episodes = (
  extra: { template?: string; created?: string; watch?: string } = {},
) => `<template>
  <div>
    <button @click="backToLatest">Back</button>${extra.template ?? ""}
    <div ref="sentinel" />
  </div>
</template>

<script>
export default {
  watch: {${extra.watch ?? ""}},${extra.created ?? ""}
  mounted: function() {
    this.observer = new IntersectionObserver(entries => {
      if(entries.some(entry => entry.isIntersecting)) this.loadMore()
    }, { rootMargin: '200px' })
    this.onScroll = () => {
      if(this.scrollFrame) return
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = 0
        this.updateCurrentDay()
      })
    }
    window.addEventListener('scroll', this.onScroll, { passive: true })
    this.updateCurrentDay()
  },
  beforeUnmount: function() {
    if(this.observer) this.observer.disconnect()
    window.removeEventListener('scroll', this.onScroll)
  },
  methods: {
    backToLatest: function() {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    },
    stickyOffset: function() {
      const header = document.querySelector('header')
      return header ? header.getBoundingClientRect().height : 0
    },
    updateCurrentDay: function() {
      const offset = this.stickyOffset()
      for(const day of this.days) {
        const el = document.getElementById(\`day-\${day.key}\`)
        if(!el) continue
      }
    }
  }
}
</script>
`;

test("Options API mounted() and the methods only it reaches are not reported (noracast/podcastfreaks.com pages/episodes.vue:336)", async () => {
  expect(await reported({ "pages/episodes.vue": episodes() })).toEqual([]);
});

test("a method created() calls is still reported", async () => {
  expect(
    await reported({
      "pages/episodes.vue": episodes({
        created: `
  created: function() {
    this.updateCurrentDay()
  },`,
      }),
    }),
  ).toEqual(["pages/episodes.vue:37", "pages/episodes.vue:43"]);
});

test("a method the template renders is still reported", async () => {
  expect(
    await reported({
      "pages/episodes.vue": episodes({ template: `\n    <span>{{ stickyOffset() }}</span>` }),
    }),
  ).toEqual(["pages/episodes.vue:35"]);
});

test("a method an immediate watch option names is still reported", async () => {
  expect(
    await reported({
      "pages/episodes.vue": episodes({
        watch: `
    offset: { handler: 'stickyOffset', immediate: true },`,
      }),
    }),
  ).toEqual(["pages/episodes.vue:35"]);
});

test("computed method reads from created() and dynamic template arguments remain SSR evidence", async () => {
  expect(
    await reported({
      "pages/computed.vue": episodes({
        created: `
  created() { const read = this['updateCurrentDay']; read() },`,
      }),
      "pages/dynamic.vue": episodes({ template: `\n    <div :[stickyOffset()]="1" />` }),
    }),
  ).toEqual(["pages/computed.vue:35", "pages/computed.vue:41", "pages/dynamic.vue:35"]);
});

test("ordinary objects and shadowed component wrappers do not get Vue hook semantics", async () => {
  expect(
    await reported({
      "app/utils/viewport.ts": `export default { mounted: () => window.innerWidth }`,
      "app/pages/index.vue": `<script setup>
import viewport from '../utils/viewport'
viewport.mounted()
</script>`,
      "app/pages/shadowed.vue": `<script>
const defineComponent = options => options.mounted()
export default defineComponent({ mounted: () => window.innerWidth })
</script>`,
    }),
  ).toEqual(["app/pages/shadowed.vue:3", "app/utils/viewport.ts:1"]);
});

test("a verified Vue component wrapper gives its options lifecycle semantics", async () => {
  expect(
    await reported({
      "app/pages/index.vue": `<script>
import { defineComponent as component } from 'vue'
export default component({ mounted() { window.scrollTo(0, 0) } })
</script>`,
    }),
  ).toEqual([]);
});

test.each([
  "get mounted() { window.scrollTo(0, 0); return () => {} }",
  "watch: { get count() { window.scrollTo(0, 0); return () => {} } }",
  "watch: { count: { get handler() { window.scrollTo(0, 0); return () => {} } } }",
  "async setup() {}, watch: { count() { window.scrollTo(0, 0) } }",
])("keeps SSR evidence for option %s", async (options) => {
  expect(
    await reported({
      "app/pages/index.vue": `<script>
export default { ${options}, data: () => ({ count: 0 }), created() { this.count++ } }
</script>`,
    }),
  ).toEqual(["app/pages/index.vue:2"]);
});

const postMedia = (setup = "") => `<script setup lang="ts">
import { vIntersectionObserver } from '@vueuse/components'

let videoPlayerInitTimeout: number | null = null

function scheduleVideoPlayerInitialization(delay = 1200) {
  videoPlayerInitTimeout = window.setTimeout(() => {
    videoPlayerInitTimeout = null
  }, delay)
}

function onVideoIntersectionObserver(entries: IntersectionObserverEntry[]) {
  const entry = entries[0]
  if (entry?.isIntersecting) {
    scheduleVideoPlayerInitialization(1200)
    return
  }
  if (videoPlayerInitTimeout !== null) {
    window.clearTimeout(videoPlayerInitTimeout)
  }
}
${setup}</script>

<template>
  <video v-intersection-observer="[onVideoIntersectionObserver, { rootMargin: '100px' }]" />
</template>
`;

test("functions only a custom directive receives are not reported (Rule-34/App app/components/pages/posts/post/PostMedia.vue:690)", async () => {
  expect(await reported({ "app/components/PostMedia.vue": postMedia() })).toEqual([]);
});

test("functions a custom directive receives and setup also calls are still reported", async () => {
  expect(
    await reported({
      "app/components/PostMedia.vue": postMedia("scheduleVideoPlayerInitialization()\n"),
    }),
  ).toEqual(["app/components/PostMedia.vue:7"]);
});
