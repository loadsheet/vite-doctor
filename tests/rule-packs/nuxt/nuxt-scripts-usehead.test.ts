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
    "asserted src",
    `useHead({ script: [{ src: "https://widget.example.com/embed.js" as const }] })`,
  ],
  [
    "mapped entries",
    `useHead({ script: ids.map((id) => ({ src: "https://widget.example.com/" + id })) })`,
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
    "JSON script with a URL",
    `useHead({ script: [{ type: "application/json", innerHTML: '{"api":"https://api.example.com"}' }] })`,
  ],
  [
    "link href",
    `useHead({ link: [{ rel: "preconnect", href: "https://fonts.example.com" }], script: [{ innerHTML: "ready()" }] })`,
  ],
])("skips a %s", async (_name, call) => {
  expect(await codes(`export const useWidget = () => { ${call} }`)).toEqual([]);
});
