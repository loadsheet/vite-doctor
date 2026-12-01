import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.ts";
import { noBrokenInternalToLink } from "../../../src/rule-packs/nuxt/rules/docus.ts";

const project = createProjectFixture({
  framework: "nuxt",
  files: {
    "content/guide/speedrun-strats.md": "# Speedrun strats\n\n## On Call strats\n",
    "content/miscellaneous/archive/creating-builds.md": "# Creating builds\n",
    "content/miscellaneous/bugs.md": "# Bugs\n",
    "public/files/cheatsheet.pdf": "",
    "app/pages/about.vue": "<template><main>About</main></template>",
    "server/routes/feed.ts": "export default defineEventHandler(() => '')",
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
  return result.diagnostics.map((d) => d.message.match(/"([^"]+)"/)?.[1]);
}

test("KalaayPT/Profit-Taker-Guide content/guide/pogris.md:22 reports a markdown link to a page served without .html", async () => {
  const markdown =
    "Kuva Ogris cannot deal enough damage to Profit-Taker’s shields with a Pogris build, however, this isn’t a major problem when using the On Call strats mentioned **[later](/guide/speedrun-strats.html#on-call-strats)**, as they can cover all of Zenith’s elements.\n";
  expect(await brokenLinks(markdown)).toEqual(["/guide/speedrun-strats.html#on-call-strats"]);
});

test("reports a markdown link to a missing content page", async () => {
  expect(await brokenLinks("See [the guide](/guide/missing-page).\n")).toEqual([
    "/guide/missing-page",
  ]);
});

test.each([
  ["content page with a hash", "[bugs](/miscellaneous/bugs#animation-bug)"],
  ["redirected route", "[old builds](/codex/creating-builds.html)"],
  ["public file", "[cheatsheet](/files/cheatsheet.pdf)"],
  ["image", "![chart](/images/missing.png)"],
  ["app page", "[about](/about)"],
  ["server route", "[feed](/feed)"],
  ["external link", "[nuxt](https://nuxt.com/docs)"],
  ["link in a code span", "`[later](/guide/missing.html)`"],
  ["link in a fenced code block", "```md\n[later](/guide/missing.html)\n```"],
])("skips a markdown link to a %s", async (_name, markdown) => {
  expect(await brokenLinks(`${markdown}\n`)).toEqual([]);
});
