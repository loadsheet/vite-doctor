import { describe, expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { preferNuxtLink } from "../../../src/rule-packs/nuxt/rules/nuxt/prefer-nuxt-link.ts";

function run(files: Record<string, string>) {
  return runRuleFixture({ rule: preferNuxtLink, framework: "nuxt", files });
}

describe("NUXT0050 links that the server answers", () => {
  test("Nagell/portfolio-nuxt app/components/layout/AdminHeader.vue:20 links to a module-served sitemap", async () => {
    const result = await run({
      "nuxt.config.ts": `export default defineNuxtConfig({ modules: ["@nuxtjs/sitemap"] })\n`,
      "app/components/layout/AdminHeader.vue": `<template>
  <header>
    <NuxtLink to="/admin">Admin</NuxtLink>
    <a
      href="/sitemap.xml"
      class="text-sm text-foreground"
    >
      Sitemap
    </a>
  </header>
</template>
`,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("nurRiyad/nuxt-blog app/components/main/footer.vue:22 links to a server route", async () => {
    const result = await run({
      "server/routes/rss.xml.ts": `export default defineEventHandler(() => "<rss />")\n`,
      "app/components/main/footer.vue": `<template>
  <div>
    <a href="/rss.xml" aria-label="Website RSS Feed">
      <span class="px-3">RSS</span
    ></a>
  </div>
</template>
`,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("an extensionless server route or API handler is not a page", async () => {
    const result = await run({
      "server/routes/feed.get.ts": `export default defineEventHandler(() => "<rss />")\n`,
      "server/api/export/index.ts": `export default defineEventHandler(() => "csv")\n`,
      "app/components/Footer.vue": `<template>
  <a href="/feed">Feed</a>
  <a href="/api/export?format=csv">Export</a>
</template>
`,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("page links next to a server route still report", async () => {
    const result = await run({
      "server/routes/feed.get.ts": `export default defineEventHandler(() => "<rss />")\n`,
      "server/api/users/[id].ts": `export default defineEventHandler(() => ({}))\n`,
      "app/components/Footer.vue": `<template>
  <a href="/feedback">Feedback</a>
  <a href="/blog/v1.2?page=2#top">Release</a>
  <a href="/users/1">User</a>
</template>
`,
    });
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "NUXT0050",
      "NUXT0050",
      "NUXT0050",
    ]);
    expect(result.diagnostics.every((diagnostic) => diagnostic.fix?.kind === "safe")).toBe(true);
  });
});
