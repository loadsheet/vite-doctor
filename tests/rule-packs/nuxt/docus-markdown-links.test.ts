import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture, runNuxtManifestRuleFixture } from "../../../src/core/testkit.ts";
import { noBrokenInternalToLink } from "../../../src/rule-packs/nuxt/rules/docus.ts";

const project = createProjectFixture({
  framework: "nuxt",
  files: {
    "content/guide/speedrun-strats.md": "# Speedrun strats\n\n## On Call strats\n",
    "content/guide/topic(v2).md": "# Topic",
    "content/miscellaneous/archive/creating-builds.md": "# Creating builds\n",
    "content/miscellaneous/bugs.md": "# Bugs\n",
    "public/files/cheatsheet.pdf": "",
    "app/pages/about.vue": "<template><main>About</main></template>",
    "server/routes/news/feed.get.ts": "export default defineEventHandler(() => '')",
    "nuxt.config.ts": `export default defineNuxtConfig({
  extends: ["docus"],
  routeRules: {
    "/codex/creating-builds.html": { redirect: "/miscellaneous/archive/creating-builds" },
  },
})`,
  },
});
afterAll(() => project.dispose());

async function brokenLinks(markdown: string) {
  const result = await project.run({
    rule: noBrokenInternalToLink,
    files: { "content/guide/pogris.md": markdown },
  });
  return result.diagnostics.map((diagnostic) => diagnostic.message.match(/"([^"]+)"/)?.[1]);
}

test("KalaayPT/Profit-Taker-Guide content/guide/pogris.md:22 reports a markdown link to a page served without .html", async () => {
  const markdown =
    "Kuva Ogris cannot deal enough damage to Profit-Taker’s shields with a Pogris build, however, this isn’t a major problem when using the On Call strats mentioned **[later](/guide/speedrun-strats.html#on-call-strats)**, as they can cover all of Zenith’s elements.\n";
  const result = await project.run({
    rule: noBrokenInternalToLink,
    files: { "content/guide/pogris.md": markdown },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
    'Internal content link "/guide/speedrun-strats.html#on-call-strats" does not resolve to a content route.',
  ]);
  expect(result.diagnostics[0]?.suggestion).toContain('"/guide/speedrun-strats#on-call-strats"');
});

test("reports a markdown link to a missing content page", async () => {
  expect(await brokenLinks("See [the guide](/guide/missing-page).\n")).toEqual([
    "/guide/missing-page",
  ]);
});

test.each(["\n", "\r\n"])("skips frontmatter and preserves body link ranges (%j)", async (eol) => {
  const bodyLink = "[body](/guide/body-missing)";
  const markdown = [
    "---",
    'description: "Read [guide](/not-a-page)"',
    "example: 'to=\"/not-a-component\"'",
    "---",
    "",
    bodyLink,
  ].join(eol);
  const result = await project.run({
    rule: noBrokenInternalToLink,
    files: { "content/guide/pogris.md": markdown },
  });
  expect(result.diagnostics).toHaveLength(1);
  const range = result.diagnostics[0]?.range;
  expect(markdown.slice(range?.start, range?.end)).toBe(bodyLink);
});

test.each([
  ["content page with a hash", "[bugs](/miscellaneous/bugs#animation-bug)"],
  ["redirected route", "[old builds](/codex/creating-builds.html)"],
  ["public file", "[cheatsheet](/files/cheatsheet.pdf)"],
  ["image", "![chart](/images/missing.png)"],
  ["app page", "[about](/about)"],
  ["server GET route", "[feed](/news/feed)"],
  ["parenthesized destination", "[topic](/guide/topic(v2))"],
  ["external link", "[nuxt](https://nuxt.com/docs)"],
  ["link in a code span", "`[later](/guide/missing.html)`"],
  ["link in a fenced code block", "```md\n[later](/guide/missing.html)\n```"],
  ["link in an indented fence", "  ~~~md\n  [later](/guide/missing.html)\n  ~~~"],
  ["link in a blockquoted fence", "> ```md\n> [later](/guide/missing.html)\n> ```"],
  ["link in a code span with backticks", "`` `[later](/guide/missing.html)` ``"],
])("skips a markdown link to a %s", async (_name, markdown) => {
  expect(await brokenLinks(`${markdown}\n`)).toEqual([]);
});

test("matches actual page paths and Nitro GET handlers, not whole subtrees", async () => {
  const result = await runNuxtManifestRuleFixture(noBrokenInternalToLink, {
    "app/pages/guide/index.vue": "<template><main>Guide</main></template>",
    "app/pages/guide/[[chapter]].vue": "<template><main>Chapter</main></template>",
    "app/pages/[slug].vue": "<template><main>Dynamic</main></template>",
    "app/pages/[...slug].vue": "<template><main>Content</main></template>",
    "server/routes/news/feed.get.ts": "export default defineEventHandler(() => '')",
    "server/routes/news/write.post.ts": "export default defineEventHandler(() => '')",
    "content/index.md": `
[chapter](/guide/intro)
[typo](/guide/intro/typo.html)
[write](/news/write)
[feed](/news/feed)
`,
  });
  expect(
    result.diagnostics.map((diagnostic) => diagnostic.message.match(/"([^"]+)"/)?.[1]),
  ).toEqual(["/guide/intro/typo.html", "/news/write"]);
});

test("a malformed escape does not abort scanning other links", async () => {
  expect(
    await brokenLinks("[progress](/files/100%) and [missing](/guide/path/typo.html)"),
  ).toContain("/guide/path/typo.html");
});

test.each([
  `// No routeRules are needed.\nexport default defineNuxtConfig({})`,
  `export default defineNuxtConfig({ routeRules: { '/legacy/*': { redirect: '/new' } } })`,
  `export default defineNuxtConfig({ nitro: { routeRules: { '/legacy/:slug': { proxy: 'https://example.com' } } } })`,
])("matches only known covering redirect and proxy rules: %s", async (config) => {
  const result = await runNuxtManifestRuleFixture(noBrokenInternalToLink, {
    "nuxt.config.ts": config,
    "content/guide/pogris.md":
      ':u-button{to="/guide/path/missing"}\n\n[old](/legacy/page)\n\n[typo](/elsewhere/typo.html)',
  });
  expect(
    result.diagnostics.map((diagnostic) => diagnostic.message.match(/"([^"]+)"/)?.[1]),
  ).toEqual(
    config.startsWith("//")
      ? ["/guide/path/missing", "/legacy/page", "/elsewhere/typo.html"]
      : ["/guide/path/missing", "/elsewhere/typo.html"],
  );
});

test("uses the current manifest's merged route rules and resolved pages and handlers", async () => {
  const result = await runNuxtManifestRuleFixture(noBrokenInternalToLink, {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: "2100-01-01T00:00:00.000Z",
      routeRules: {},
      resolvedRouteRules: { "/legacy/**": { redirect: { to: "/new" } } },
      routes: [{ path: "/info/:tab?", alias: "/about" }, { path: "/:slug(.*)*" }],
      resolvedServerHandlers: [{ route: "/feed", file: "server/local-feed.ts", method: "get" }],
    }),
    "server/local-feed.ts": "export default defineEventHandler(() => '')",
    "content/index.md":
      "[old](/legacy/path) [info](/info/tab) [about](/about) [feed](/feed) [typo](/elsewhere/typo.html)",
  });
  expect(
    result.diagnostics.map((diagnostic) => diagnostic.message.match(/"([^"]+)"/)?.[1]),
  ).toEqual(["/elsewhere/typo.html"]);
});

test("matches Nuxt's empty parameter regex in resolved paths and aliases", async () => {
  const result = await runNuxtManifestRuleFixture(noBrokenInternalToLink, {
    ".nuxt/doctor.manifest.json": JSON.stringify({
      generatedAt: "2100-01-01T00:00:00.000Z",
      routes: [{ path: "/team/:id()", alias: "/staff/:id()?" }],
    }),
    "content/index.md":
      "[member](/team/42) [alias](/staff/42) [optional](/staff) [typo](/team/42/typo)",
  });
  expect(
    result.diagnostics.map((diagnostic) => diagnostic.message.match(/"([^"]+)"/)?.[1]),
  ).toEqual(["/team/42/typo"]);
});

test("preserves query and fragment in the suggestion for a titled link", async () => {
  const markdown = "See [strats](/guide/speedrun-strats.html?lang=en#setup 'Later') for details.";
  const result = await project.run({
    rule: noBrokenInternalToLink,
    files: { "content/guide/pogris.md": markdown },
  });
  expect(result.diagnostics[0]?.suggestion).toContain('"/guide/speedrun-strats?lang=en#setup"');
  const range = result.diagnostics[0]?.range;
  expect(markdown.slice(range?.start, range?.end)).toBe(
    "[strats](/guide/speedrun-strats.html?lang=en#setup 'Later')",
  );
});
