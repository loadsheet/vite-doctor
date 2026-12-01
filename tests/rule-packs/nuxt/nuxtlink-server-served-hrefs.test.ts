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
      "server/api/users/[id].get.ts": `export default defineEventHandler(() => ({}))\n`,
      "app/components/Footer.vue": `<template>
  <a href="/feedback">Feedback</a>
  <a href="/blog/v1.2?page=2#top">Release</a>
  <a href="/users/1">User</a>
  <a href="/api/users/1?full=true#top">API user</a>
</template>
`,
    });
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "NUXT0050",
      "NUXT0050",
      "NUXT0050",
    ]);
    expect(result.diagnostics.every((diagnostic) => diagnostic.fix?.kind !== "safe")).toBe(true);
  });

  test("finds handlers in a configured server directory", async () => {
    const result = await run({
      "nuxt.config.ts": `export default defineNuxtConfig({ serverDir: "backend" })`,
      "backend/routes/feed.get.ts": `export default defineEventHandler(() => "feed")`,
      "app/pages/index.vue": `<template><a href="/feed">Feed</a></template>`,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("preserves relative and extensionless public asset links", async () => {
    const result = await run({
      "public/sitemap.xml": `<sitemap />`,
      "public/LICENSE": `License`,
      "app/pages/index.vue": `<template>
  <a href="./sitemap.xml">Sitemap</a>
  <a href="/LICENSE#terms">License</a>
</template>`,
    });
    expect(result.diagnostics).toEqual([]);
  });

  test("does not offer a safe rewrite for a relative href in a shared component", async () => {
    const result = await run({
      "public/LICENSE": `License`,
      "app/components/Footer.vue": `<template><a href="./LICENSE">License</a></template>`,
    });
    expect(result.diagnostics[0]?.fix).toBeNull();
  });

  test("reports dotted pages and pages with ineligible same-path handlers", async () => {
    const result = await run({
      "app/pages/guide.html.vue": `<template><a href="/guide.html">Guide</a></template>`,
      "app/pages/save.vue": `<template><a href="/save">Save</a></template>`,
      "server/routes/save.post.ts": `export default defineEventHandler(() => "saved")`,
      "app/pages/draft.vue": `<template><a href="/draft">Draft</a></template>`,
      "server/routes/draft.get.dev.ts": `export default defineEventHandler(() => "dev")`,
    });
    expect(result.diagnostics.map(({ code }) => code)).toEqual([
      "NUXT0050",
      "NUXT0050",
      "NUXT0050",
    ]);
    expect(
      result.diagnostics
        .filter(({ fix }) => fix?.kind === "safe")
        .map(({ file }) => file?.split("/").at(-1))
        .sort((left, right) => (left ?? "").localeCompare(right ?? "")),
    ).toEqual(["guide.html.vue", "save.vue"]);
  });

  test("uses current Nitro evidence for module routes and environment-specific handlers", async () => {
    const result = await run({
      ".nuxt/doctor.manifest.json": JSON.stringify({
        generatedAt: "2100-01-01T00:00:00.000Z",
        resolvedServerHandlers: [
          { file: "server/handlers/feed.ts", route: "/feed", method: "get" },
        ],
      }),
      "server/handlers/feed.ts": `export default defineEventHandler(() => "feed")`,
      "server/routes/draft.get.dev.ts": `export default defineEventHandler(() => "dev")`,
      "app/pages/draft.vue": `<template>
  <a href="/draft">Draft</a>
  <a href="/feed">Feed</a>
</template>`,
    });
    expect(result.diagnostics.map(({ fix }) => fix?.edits[0]?.text)).toEqual([
      `<NuxtLink to="/draft">Draft</NuxtLink>`,
    ]);
  });
});
