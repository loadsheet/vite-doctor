# Do agents skip their stack's API? Checking Vite Doctor's "use the stack's API" findings

Vite Doctor 0.3.1 reports on the 38 repos from `benchmark.md`, same verdict style as "Hand-checked sample". Code read at the scanned SHA through raw.githubusercontent; nothing installed or run.

## Answer

- **The pattern is real, mostly as idiom.** 16 of 25 sampled findings are right (TP). 13 of those 16 work the same as the stack's API would ("idiom"); 3 change what a user or client gets ("behavior").
- **Behavior cases sit in the small rules.** The high-volume rules (`process.env` in Nitro, raw `<img>`, `useHead` for SEO, `<NuxtPicture>`) were idiom or wrong. Weighted by each rule's volume, about 59% of findings are TP and about 4% are TP with a behavior change.
- **The clipboard example exists.** 23 files in 10 of the 19 repos that depend on VueUse call `navigator.clipboard` directly, and 5 of those 10 also use `useClipboard` elsewhere.

## Sample

Pool: 555 findings in 31 repos for the 14 rules in scope (the brief said 570 in 34; this is the count from `results/*.json`). Stratified by rule, seed 20261202 (`scripts/sample_api.py` → `results/sample-api.json`). Each rule with ≥2 findings got 1 slot, and the other 12 slots went by volume. NUXT0053 has 1 finding, so it got no slot. Verdicts: `scripts/verdicts_api.py` → `results/sample-api-verdicts.tsv`.

|                         | Count | Rate (95% Wilson) |
| ----------------------- | ----- | ----------------- |
| TP                      | 16    | 64% (45–80%)      |
| FP                      | 6     | 24% (11–43%)      |
| Unsure                  | 3     | 12% (4–30%)       |
| TP, excluding unsure    | 16/22 | 73% (52–87%)      |
| TP with behavior impact | 3     | 12% (4–30%)       |
| TP with idiom impact    | 13    | 52%               |

The sample over-weights small rules, so the raw rates above are not the pool's rates. Weighted by rule volume: TP ≈ 59%, TP+behavior ≈ 4%.

Verdict rules: TP means the claim is right and the stack's API would be better here (for example, the module is installed). FP means the claim is wrong for this code. Unsure means the claim is right but the change has no effect. Impact: behavior means a runtime or user difference, idiom means it works the same, none means nothing changes.

| #   | Rule      | Repo                                    | Location                                                                                                                                                                                             | Verdict | Impact   | Why                                                                                                                                                                                   |
| --- | --------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | NUXT0006  | Rule-34/App                             | [app/components/pages/premium/PremiumOfferLanding.vue:578](https://github.com/Rule-34/App/blob/096f004dd8e337c5ce030226a77aeb2d281e4545/app/components/pages/premium/PremiumOfferLanding.vue#L578)   | FP      | none     | `src` is a Google s2 favicon URL (`useFaviconUrl`), a 24 px third-party icon, not an app image.                                                                                       |
| A2  | NUXT0006  | debs-obrien/debbie.codes                | [components/FeaturedVideoSection.vue:20](https://github.com/debs-obrien/debbie.codes/blob/692981cd7a09485cb9142ceb1e450d5bde28979e/components/FeaturedVideoSection.vue#L20)                          | FP      | none     | YouTube thumbnail with a hand-written `srcset` over YouTube's own sizes; the host is not in the image config.                                                                         |
| A3  | NUXT0006  | cgwire/website                          | [app/components/CarbonReport.vue:236](https://github.com/cgwire/website/blob/523c4d3d8c8ad6736ba4487a5bebce46fdd20841/app/components/CarbonReport.vue#L236)                                          | TP      | idiom    | `@nuxt/image` is set up with ipx, `dir: 'assets/'` and webp, yet this `<img>` ships the raw 40 KB PNG. Fewer bytes with `<NuxtImg>`, nothing breaks.                                  |
| A4  | NUXT0006  | Nagell/portfolio-nuxt                   | [app/components/front/Hero.vue:17](https://github.com/Nagell/portfolio-nuxt/blob/a1fb4c3374476a1ef760035730d99b5e61705704/app/components/front/Hero.vue#L17)                                         | TP      | idiom    | `@nuxt/image` (ipx, webp) installed; hero is already a 121 KB `.webp`. `<NuxtImg sizes>` would only add responsive widths.                                                            |
| A5  | NUXT0007  | cgwire/website                          | [app/components/kitsu/KitsuTwoD.vue:21](https://github.com/cgwire/website/blob/523c4d3d8c8ad6736ba4487a5bebce46fdd20841/app/components/kitsu/KitsuTwoD.vue#L21)                                      | unsure  | none     | `<NuxtImg format="webp">` already serves WebP; `<NuxtPicture>` only adds a fallback for browsers without WebP.                                                                        |
| A6  | NUXT0007  | debs-obrien/debbie.codes                | [components/tags/NotFound.vue:14](https://github.com/debs-obrien/debbie.codes/blob/692981cd7a09485cb9142ceb1e450d5bde28979e/components/tags/NotFound.vue#L14)                                        | unsure  | none     | Same: one WebP format, nothing to negotiate.                                                                                                                                          |
| A7  | NUXT0007  | cgwire/website                          | [app/components/UserLogos.vue:11](https://github.com/cgwire/website/blob/523c4d3d8c8ad6736ba4487a5bebce46fdd20841/app/components/UserLogos.vue#L11)                                                  | unsure  | none     | Same: one WebP format, nothing to negotiate.                                                                                                                                          |
| A8  | NUXT0050  | bpolaszek/meiliweb                      | [app/components/layout/TopNavigation.vue:13](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/layout/TopNavigation.vue#L13)                        | TP      | behavior | `ssr: false` SPA. `<a href="/">` on the logo reloads the whole app (JS, plugins, credential store); the same component uses `<NuxtLink>` 4 lines further down the nav.                |
| A9  | NUXT0026  | chaotic-art/app                         | [app/pages/[chain]/drops/[slug].vue:14](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/pages/%5Bchain%5D/drops/%5Bslug%5D.vue#L14)                             | TP      | behavior | Top-level `await $fetch` plus an external ODA API call in an SSR page: both run on the server, then again in the browser during hydration (no payload), and hydration waits for them. |
| A10 | NUXT0027  | linkcraftstudio/feedlog                 | [app/composables/useDashboardNav.ts:19](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/composables/useDashboardNav.ts#L19)                             | TP      | idiom    | `useFetch` with an explicit key inside an exported composable; `createUseFetch` (Nuxt 4.4+, app has 4.5.2) is the factory form. Same requests.                                        |
| A11 | NUXT0047  | ventic/ventic                           | [app/components/MpvPlayer.vue:1931](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/app/components/MpvPlayer.vue#L1931)                                               | FP      | none     | `router.replace` runs inside a `useIntervalFn` countdown callback, not during setup; the app is also `ssr: false`.                                                                    |
| A12 | NUXT0057  | cgwire/website                          | [app/composables/useSEO.js:11](https://github.com/cgwire/website/blob/523c4d3d8c8ad6736ba4487a5bebce46fdd20841/app/composables/useSEO.js#L11)                                                        | TP      | idiom    | `useHead({ meta: [...] })` with og/description tags; `useSeoMeta` is the typed form. Same HTML.                                                                                       |
| A13 | NUXT0057  | Ark-Aak/cp-oauth                        | [pages/admin/index.vue:136](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/pages/admin/index.vue#L136)                                                            | FP      | none     | Title-only `useHead` on an admin page. `useSeoMeta({ title })` adds nothing.                                                                                                          |
| A14 | NUXT0057  | bpolaszek/meiliweb                      | [app/pages/chat/[workspace]/index.vue:95](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/pages/chat/%5Bworkspace%5D/index.vue#L95)                          | FP      | none     | Title-only `useHead` in an `ssr: false` app.                                                                                                                                          |
| A15 | NUXT0012  | double-slash-podcast/website            | [app/components/Newsletter.island.vue:2](https://github.com/double-slash-podcast/website/blob/301b8e72465c7d9e8514b4768250e3ad0891bff6/app/components/Newsletter.island.vue#L2)                      | TP      | idiom    | `@nuxt/scripts` is installed and configured, but the Brevo form script goes through `useHead` (`defer`). `useScript` would add a trigger; today it loads on every page with the form. |
| A16 | NUXT0064  | NationalGenomicsInfrastructure/ngi-firn | [app/components/project/ProjectDetails.vue:2](https://github.com/NationalGenomicsInfrastructure/ngi-firn/blob/7917c9ed45444981edd284ba32b926e5b1d64235/app/components/project/ProjectDetails.vue#L2) | FP      | none     | `useStorage` is imported explicitly from `@vueuse/core`, `@vueuse/nuxt` is not installed, and Nuxt's `useStorage` is Nitro-only. No collision.                                        |
| A17 | NITRO0012 | Ark-Aak/cp-oauth                        | [server/api/admin/config.ts:13](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/api/admin/config.ts#L13)                                                    | TP      | idiom    | GET and PATCH in one file with a hand-written 405. `config.get.ts`/`config.patch.ts` behave the same.                                                                                 |
| A18 | NITRO0026 | linkcraftstudio/feedlog                 | [server/lib/web-source/prepare.ts:62](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/lib/web-source/prepare.ts#L62)                                 | TP      | idiom    | Reads `process.env.OPENAI_*` at request time; the app runs on Node or on Workers with native `node:process` (config `unenv.external`). Works, not `useRuntimeConfig`.                 |
| A19 | NITRO0026 | NationalGenomicsInfrastructure/ngi-firn | [server/crud/projects.server.ts:34](https://github.com/NationalGenomicsInfrastructure/ngi-firn/blob/7917c9ed45444981edd284ba32b926e5b1d64235/server/crud/projects.server.ts#L34)                     | TP      | idiom    | Module-level `process.env.CLOUDANT_PROJECTS_DATABASE` on a `node-server` preset: read at runtime, works.                                                                              |
| A20 | NITRO0026 | linkcraftstudio/feedlog                 | [server/lib/agent/chat.ts:29](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/lib/agent/chat.ts#L29)                                                 | TP      | idiom    | Same as A18.                                                                                                                                                                          |
| A21 | NITRO0026 | linkcraftstudio/feedlog                 | [server/lib/agent/agent.ts:68](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/lib/agent/agent.ts#L68)                                               | TP      | idiom    | Same as A18.                                                                                                                                                                          |
| A22 | NITRO0026 | linkcraftstudio/feedlog                 | [server/lib/agent/handoff-protocol.ts:36](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/lib/agent/handoff-protocol.ts#L36)                         | TP      | idiom    | Same as A18.                                                                                                                                                                          |
| A23 | H30007    | taovc/pr-cockpit                        | [server/api/projects/[id]/skills.post.ts:18](https://github.com/taovc/pr-cockpit/blob/c635b53dfb501d1e497f9e78a435d760c19bd5fb/server/api/projects/%5Bid%5D/skills.post.ts#L18)                      | TP      | behavior | `Body.parse(await readBody(event))`: a bad body throws a ZodError that h3 turns into **500**. `readValidatedBody(event, Body.parse)` answers **400 Validation Error**.                |
| A24 | H30007    | taovc/pr-cockpit                        | [server/api/projects/[id]/automation.put.ts:21](https://github.com/taovc/pr-cockpit/blob/c635b53dfb501d1e497f9e78a435d760c19bd5fb/server/api/projects/%5Bid%5D/automation.put.ts#L21)                | TP      | idiom    | `safeParse` + its own 400; `readValidatedBody` gives the same status.                                                                                                                 |
| A25 | H30008    | chaotic-art/app                         | [server/utils/endpoint.ts:31](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/server/utils/endpoint.ts#L31)                                                         | TP      | idiom    | Helper wraps `getQuery` + valibot `parse` and throws its own 400. `getValidatedQuery` is the same.                                                                                    |

By rule: NITRO0026 5/5 TP idiom. NUXT0006 2 TP idiom, 2 FP (third-party favicon, YouTube thumbnail). NUXT0007 3 unsure. NUXT0057 1 TP idiom, 2 FP (title-only `useHead`). NUXT0047 and NUXT0064 FP. NUXT0026, NUXT0050 and one H30007 are the behavior cases.

Outside the sample, the same 500-instead-of-400 pattern (`Schema.parse(await readBody|getQuery(event))`) appears 3 more times in taovc/pr-cockpit (`skills/[id].patch.ts`, `agent/commands.get.ts`, `runs/index.get.ts`). The other NUXT0026 finding (directus/docs `VideoEmbed.vue:18`) was not checked.

## `navigator.clipboard` in VueUse projects (no Doctor rule)

19 of 38 repos have `@vueuse/core` or `@vueuse/nuxt` in `package.json` at the scanned SHA. GitHub code search (default branch) over those 19 found 27 files. Each was re-read at the scanned SHA. After dropping 2 non-app files (a playground HTML and a browser test script) and 1 test file, 24 app files remain. directus/docs `CopyDocButton.vue` uses `navigator.clipboard` only as a fallback after `useClipboard().copy` fails, so it is excluded. That leaves **23 files in 10 repos**: feedlog 8, directus/docs 4, Rule-34 3, ventic 2, chaotic-art 2, and one each in dewdew_v5, Reaparr/Docs, second-brain-nuxt and rssr.

5 of those 10 repos also call `useClipboard` in other files (Rule-34, feedlog, directus/docs, second-brain-nuxt, chaotic-art; default-branch search). Several hand-write the `copied` flag and timer that `useClipboard({ copiedDuring })` already provides:

- linkcraftstudio/feedlog [WidgetInstallationSection.vue#L9-L17](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/settings/WidgetInstallationSection.vue#L9-L17): `navigator.clipboard.writeText` plus a `copiedKey` ref and a `setTimeout`, while `mcp/McpConnect.vue` in the same app uses `useClipboard()`.
- directus/docs [DocCliSnippet.vue#L19-L24](https://github.com/directus/docs/blob/e6b4315fc6d34136282d99f5c2c5da1ec76370f4/app/components/content/DocCliSnippet.vue#L19-L24): `navigator.clipboard.writeText` plus an `isCopied` flag cleared after 2 s.

This is idiom: same result in a secure context. `useClipboard` adds `isSupported`, the `copied` state, and an optional `legacy` fallback.

## Page candidates

**1. chaotic-art/app: `$fetch` in setup on an SSR page fetches twice** (NUXT0026, A9). [app/pages/[chain]/drops/[slug].vue#L12-L15](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/pages/%5Bchain%5D/drops/%5Bslug%5D.vue#L12-L15)

```ts
// before
const { params } = useRoute();
const dropData = await $fetch("/api/genart/list", {
  query: { alias: params.slug?.toString() ?? "" },
});
const [ok, err, collectionDataResult] = await t(
  fetchOdaCollection(
    params.chain?.toString() as AssetHubChain,
    dropData?.data[0]?.collection ?? "",
  ),
);
```

```ts
// after
const { params } = useRoute();
const chain = params.chain?.toString() ?? "";
const slug = params.slug?.toString() ?? "";
const { data, error } = await useAsyncData(`drop:${JSON.stringify([chain, slug])}`, () =>
  $fetch("/api/genart/list", { query: { alias: slug } }),
);
if (error.value) throw error.value;
const dropData = data.value;
const [ok, err, collectionDataResult] = await t(
  fetchOdaCollection(chain as AssetHubChain, dropData?.data[0]?.collection ?? ""),
);
```

On initial SSR hydration, Nuxt can reuse the drop list from the payload rather than blocking on a second list request in the browser. The key distinguishes chain and slug. The example leaves the existing nonfatal ODA collection lookup and its SEO/OG consumers intact; it does not deduplicate that lookup or the separate `useDrop()` fetch.

**2. bpolaszek/meiliweb: `<a href="/">` in an SPA reloads the app** (NUXT0050, A8). [app/components/layout/TopNavigation.vue#L13-L17](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/layout/TopNavigation.vue#L13-L17)

```vue
<!-- before -->
<a href="/">
  <img class="size-16 shrink-0 grow-0" src="~/assets/images/logo.svg" alt="Meiliweb" />
</a>
<a href="/" class="text-lg font-semibold">Meiliweb</a>
```

```vue
<!-- after -->
<NuxtLink to="/">
  <img class="size-16 shrink-0 grow-0" src="~/assets/images/logo.svg" alt="Meiliweb" />
</NuxtLink>
<NuxtLink to="/" class="text-lg font-semibold">Meiliweb</NuxtLink>
```

Consequence: clicking the logo or the name in this `ssr: false` app reloads the whole page and boots the SPA again, instead of a client-side route change. The same component's nav uses `<NuxtLink>` a few lines down.

Runner-up: taovc/pr-cockpit [skills.post.ts#L18](https://github.com/taovc/pr-cockpit/blob/c635b53dfb501d1e497f9e78a435d760c19bd5fb/server/api/projects/%5Bid%5D/skills.post.ts#L18) (A23). `Body.parse(await readBody(event))` answers 500 to a malformed body, where `readValidatedBody(event, Body.parse)` answers 400 (h3 1.15.11 `validateData`). It is weaker as a page example because the app is a local Electron tool whose own UI sends the body.

**Would `@nuxt/eslint-config` catch these?** No. All three files, plus CarbonReport.vue (A3), were linted with `@nuxt/eslint-config` 1.17.0 (`createConfigForNuxt`, TypeScript on) in `work/eslint-probe/cases-api/`. The output in `work/eslint-probe-api.out` shows only `vue/html-self-closing`, `vue/attributes-order`, `no-explicit-any` and `no-unused-vars`, and no report for the `$fetch`, the `<a>` or the `readBody`. The drop page was renamed `DropSlug.vue` to avoid the multi-word-name rule.

## Limits

- 25 findings across 13 rules means 1–5 per rule, so a per-rule rate is anecdotal except NITRO0026 (5/5 idiom).
- "Behavior" comes from reading the code and the h3 and Nuxt semantics. Nothing was run.
- The clipboard search uses GitHub's default-branch index and may miss files GitHub doesn't index. Each hit was re-checked at the scanned SHA.
