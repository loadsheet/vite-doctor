import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { noThirdPartyUseHeadScript } from "../../../src/rule-packs/nuxt/rules/nuxt-scripts.ts";

const nuxtProject = createProjectFixture({ framework: "nuxt", files: { "app/.gitkeep": "" } });
afterAll(() => nuxtProject.dispose());

async function codes(source: string) {
  const result = await nuxtProject.run({
    rule: noThirdPartyUseHeadScript,
    files: { "app/composables/useHeadPodcast.ts": source },
  });
  return result.diagnostics.map((d) => d.code);
}

test("double-slash-podcast/website app/composables/useHeadPodcast.ts:71 skips inline JSON-LD that mentions schema.org", async () => {
  const source = `export const useHeadPodcast = (episode, ogImage) => {
  useHead({
    script: [
      {
        type: 'application/ld+json',
        innerHTML: \`{ "@context": "http://schema.org/", "@type": "PodcastEpisode",
        "image": { "@type": "ImageObject", "url": "\${ogImage}" }, "name": \${JSON.stringify(episode.value?.title)} }\`,
      },
    ],
  })
}`;
  expect(await codes(source)).toEqual([]);
});

test.each([
  ["remote src", `useHead({ script: [{ src: "https://widget.example.com/embed.js" }] })`],
  ["protocol-relative src", `useHead({ script: [{ src: "//widget.example.com/embed.js" }] })`],
  [
    "template src",
    "useHead({ script: [{ src: `https://widget.example.com/${id}.js`, async: true }] })",
  ],
  ["getter", `useHead(() => ({ script: [{ src: "https://widget.example.com/embed.js" }] }))`],
  [
    "block-bodied getter and map callback",
    `useHead(() => { return { script: ids.map(function (id) {
      return { src: "https://widget.example.com/" + id };
    }) }; })`,
  ],
  [
    "computed src",
    `useHead({ script: [{ src: computed(() => { return "https://widget.example.com/embed.js" }) }] })`,
  ],
  ["ref src", `useHead({ script: [{ src: ref("https://widget.example.com/embed.js") }] })`],
  [
    "reactive type that can be executable",
    `useHead({ script: [{ type: computed(() => isData.value ? 'application/ld+json' : 'module'), innerHTML: 'load("https://cdn.example.com/widget.js")' }] })`,
  ],
  [
    "computed type that can return undefined explicitly",
    `useHead({ script: [{ type: computed(() => { if (!isData.value) return; return 'application/ld+json' }), innerHTML: 'load("https://cdn.example.com/widget.js")' }] })`,
  ],
  [
    "computed type that can fall through",
    `useHead({ script: [{ type: computed(() => { if (isData.value) return 'application/ld+json' }), innerHTML: 'load("https://cdn.example.com/widget.js")' }] })`,
  ],
  [
    "asserted src",
    `useHead({ script: [{ src: "https://widget.example.com/embed.js" as const }] })`,
  ],
  [
    "mapped entries",
    `useHead({ script: ids.map((id) => ({ src: "https://widget.example.com/" + id })) })`,
  ],
  [
    "spread-supplied script array",
    `useHead({ ...{ script: [{ src: 'https://cdn.example.com/widget.js' }] }, ...{ title: 'Widget' } })`,
  ],
  [
    "spread-supplied src in a mapped entry",
    `useHead({ script: ids.map(id => ({ src: '/local.js', ...({ ...{ src: 'https://cdn.example.com/' + id } } as const) })) })`,
  ],
  [
    "explicit fields after unresolved spreads",
    `useHead({ ...head, script: [{ ...attrs, type: 'module', src: 'https://cdn.example.com/widget.js' }] })`,
  ],
  [
    "spread-supplied inline content",
    `useHead({ script: [{ ...{ innerHTML: 'load("https://cdn.example.com/widget.js")' } }] })`,
  ],
  [
    "loader snippet",
    `useHead({ script: [{ innerHTML: "(function(w,d){var j=d.createElement('script');j.src='https://www.googletagmanager.com/gtm.js';d.head.appendChild(j)})(window,document)" }] })`,
  ],
])("reports a third-party script with a %s", async (_name, call) => {
  expect(await codes(`export const useWidget = () => { ${call} }`)).toEqual(["NUXT0012"]);
});

test.each([
  ["local src", `useHead({ script: [{ src: "/js/local.js" }] })`],
  [
    "nested src inside JSON-LD content",
    `useHead({ script: [{ type: 'application/ld+json', innerHTML: JSON.stringify({ video: { src: 'https://cdn.example.com/video.mp4' } }) }] })`,
  ],
  [
    "script object not returned by the head getter",
    `useHead(() => { const unused = () => { return { script: [{ src: 'https://cdn.example.com/widget.js' }] } }; return { title: 'Widget' }; })`,
  ],
  [
    "script entry not returned by the map callback",
    `useHead({ script: ids.map(id => { const unused = { src: 'https://cdn.example.com/widget.js' }; return { src: '/local/' + id }; }) })`,
  ],
  [
    "concatenated JSON-LD type",
    `useHead({ script: [{ type: 'application/' + 'ld+json', innerHTML: '{"@context":"https://schema.org/"}' }] })`,
  ],
  [
    "computed JSON-LD type",
    `useHead({ script: [{ type: computed(() => { return 'application/ld+json' }), innerHTML: '{"@context":"https://schema.org/"}' }] })`,
  ],
  [
    "ref-wrapped JSON-LD type",
    `useHead({ script: [{ type: ref('application/ld+json'), innerHTML: '{"@context":"https://schema.org/"}' }] })`,
  ],
  [
    "conditional type with only data alternatives",
    `useHead({ script: [{ type: useJsonLd ? 'application/ld+json' : 'application/json', innerHTML: '{"@context":"https://schema.org/"}' }] })`,
  ],
  [
    "JSON script with a URL",
    `useHead({ script: [{ type: "application/json", innerHTML: '{"api":"https://api.example.com"}' }] })`,
  ],
  [
    "script array overwritten by a spread",
    `useHead({ script: [{ src: 'https://cdn.example.com/widget.js' }], ...{ script: [] } })`,
  ],
  [
    "remote src overwritten by a local spread src",
    `useHead({ script: [{ src: 'https://cdn.example.com/widget.js', ...{ src: '/widget.js' } }] })`,
  ],
  [
    "JSON-LD type supplied by a spread",
    `useHead({ script: [{ type: 'module', innerHTML: '{"@context":"https://schema.org/"}', ...{ type: 'application/ld+json' } }] })`,
  ],
  [
    "potential script array override in a nested spread",
    `useHead({ script: [{ src: 'https://cdn.example.com/widget.js' }], ...{ ...head } })`,
  ],
  [
    "potential src override",
    `useHead({ script: [{ src: 'https://cdn.example.com/widget.js', ...attrs, type: 'module' }] })`,
  ],
  [
    "potential data-script type supplied by a spread",
    `useHead({ script: [{ ...attrs, src: 'https://cdn.example.com/widget.js' }] })`,
  ],
  [
    "inline content overwritten by a spread",
    `useHead({ script: [{ innerHTML: 'load("https://cdn.example.com/widget.js")', ...{ innerHTML: 'ready()' } }] })`,
  ],
  [
    "link href",
    `useHead({ link: [{ rel: "preconnect", href: "https://fonts.example.com" }], script: [{ innerHTML: "ready()" }] })`,
  ],
])("skips a %s", async (_name, call) => {
  expect(await codes(`export const useWidget = () => { ${call} }`)).toEqual([]);
});
