# Proof library: Vite Doctor

Based on: a benchmark of `vite-doctor@0.3.1` on 38 public Nuxt 4 apps written largely with agents (`benchmark/benchmark.md`), a review of the "use your stack's API" rules on the same apps (`benchmark/api-check.md`), npm and GitHub APIs, Search Console and DataForSEO, all read 2026-12-01. No testimonials: the founder decided not to ask users for quotes (2026-12-01).

## Claims

| #   | Claim                                                                  | Proof                                                                                                                  | Status                                                                                                            |
| --- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Finds bugs in agent-written apps that Nuxt 4.7 and `@nuxt/eslint` miss | Cases 1–4; Nuxt 4.7.0 diagnostics and `@nuxt/eslint-config` 1.17 checked on each file                                  | found                                                                                                             |
| 1b  | Agents don't use the API your stack already has installed              | Number 5; 16 of 25 "use your stack's API" findings correct                                                             | weak: a repo that uses agents doesn't prove an agent wrote that line, and 13 of the 16 behave the same either way |
| 2   | Reads the Nuxt, Nitro and H3 versions you have installed               | Two repos scanned with and without `node_modules`: one gets 14 more findings with it (`benchmark/benchmark.md` Method) | weak: no real case of an agent using an old API                                                                   |
| 3   | One command, free, no config                                           | `npx vite-doctor .` (product.md: Offer); number 4                                                                      | found                                                                                                             |
| 4   | Each finding comes with a fix and a docs link                          | Every finding in the JSON reports carries `remediation` and `docs` (`benchmark/results/sample.json`)                   | found                                                                                                             |
| 5   | Many developers use it                                                 | Numbers 1 and 2                                                                                                        | found                                                                                                             |
| 6   | Finds what ESLint misses                                               | Cases 1–4                                                                                                              | weak: VUE0027 repeats `vue/no-mutating-props`                                                                     |

Toned down: "it catches your agent's old APIs" → "it reads the versions you have installed" (no real old-API case in 38 apps).
Toned down: "finds what ESLint can't, with no overlap" → "also finds what ESLint misses" (VUE0027 overlaps).
Toned down: "each finding has the right fix" → "each finding comes with a fix" (NUXT0085's fix fails inside a Pinia store; NUXT0032 offers three fixes and only one fits a static site).
Cut: "X% of agent-written apps have errors" (60.5% have an error, but 16 of 20 sampled errors are false positives).
Cut: "few false positives" (the benchmark shows the opposite for error level; don't say it until the precision fixes ship and the benchmark reruns).

## Real cases

All four are `warn` findings. On the homepage they stay anonymous ("a public Nuxt 4 app written with agents"), with code before and after and no link (founder, 2026-12-01). The links stay here for anyone who asks.

| #   | What breaks                                                                                                                                                                                  | Rule     | Source                                                                                                                                                             | Claim    |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| 1   | Filter panel renders closed on the server and hydrates open: a hydration mismatch on every visit to `/graph` for anyone who left it open. Fix: `useLocalStorage(…, { initOnMounted: true })` | NUXT0085 | [graph.vue#L27](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/graph.vue#L27)                            | 1, 6     |
| 2   | "Today's" date frozen at build time on a static site: from the day after each deploy, a hydration mismatch and a jumping date. Fix: `<ClientOnly>`                                           | NUXT0032 | [FormContentCode.vue#L8](https://github.com/alexdeploy/developer-portfolio-v2/blob/e546ed719b3988e6264d7ddc3497e35a869d3f0e/app/components/FormContentCode.vue#L8) | 1, 6     |
| 3   | A list request in SSR setup repeats during hydration. Route-keyed `useAsyncData` reuses the list payload without changing the page's other requests.                                         | NUXT0026 | [[slug].vue#L12-L15](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/pages/%5Bchain%5D/drops/%5Bslug%5D.vue#L12-L15)          | 1, 1b, 6 |
| 4   | `<a href="/">` instead of `<NuxtLink>` in an SPA: the logo reloads the whole app; the same component uses `<NuxtLink>` four lines lower                                                      | NUXT0050 | [TopNavigation.vue#L13-L17](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/layout/TopNavigation.vue#L13-L17)   | 1, 1b, 6 |

Not for the page: the shopping cart emptied on every load ([shoppingCart.ts#L6](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/stores/shoppingCart.ts#L6)) is the worst bug in the set, but Doctor's fix doesn't work for it. The `// TODO` API route (NITRO0019) is real but nothing calls it yet.

## Testimonials

None. The founder decided not to ask users for quotes (2026-12-01).

## Numbers

| Number   | What it counts                                                                                              | Source                                                   | Date                     |
| -------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------ |
| 19,000   | npm downloads of `vite-doctor` per week (part is CI: say "downloads", not "users")                          | api.npmjs.org                                            | 2026-11-23 to 2026-11-29 |
| 72,000   | npm downloads per month                                                                                     | api.npmjs.org                                            | 2026-10-31 to 2026-11-29 |
| 273      | rules a Nuxt project turns on (v0.3.1)                                                                      | `vite-doctor rules --framework nuxt`                     | 2026-12-01               |
| 13 s     | median full scan of a real project, 38 projects                                                             | `doctorSec` per repo in `benchmark/results/summary.json` | 2026-12-01               |
| 10 of 19 | apps with VueUse that call `navigator.clipboard` by hand (23 files); 5 of them use `useClipboard` elsewhere | `benchmark/api-check.md`                                 | 2026-12-01               |

Not on the page: 36 GitHub stars (founder, 2026-12-01: next to 19,000 downloads it takes away more than it adds). Benchmark rates (60.5% with an error, 71% style) stay internal.

## Founder story

Not collected. The page doesn't need one yet.

## Numbers about the problem

- "Claude keeps wanting to use v3 semantics, and you have to keep repeating the known differences, even if you use CLAUDE.md." (developer, HN; `research/icp.md`)
- No public numbers on how often agents pick the generic API over the stack's. Number 5 is the only count, and it is ours.

## Risk reversal

Everything is free and MIT. One command runs it with no install and no config. It reads code and never changes it unless you pass the fix flag (product.md: Offer).

## Logos

None.

## Screenshots

None yet. Cases 1–4 show as code before and after.

## Missing

- The cut "few false positives" claim: needs the precision fixes (NUXT0108, hydration rules under `ssr: false`, NUXT0029 guards) and a rerun of the benchmark into `benchmark/results-after/`.
- Claim 1b: needs a `navigator.clipboard` → `useClipboard` rule, so the villain's own example is a Doctor finding.
- Claim 2: a real case of an agent writing an API the installed version doesn't have. Watch the Nuxt 5 and Nitro 3 upgrades.
- Baseline conversion: prompt copies and command copies, measured before the new page ships (page brief).
