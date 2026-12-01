# Vite Doctor on 38 agent-written Nuxt 4 apps

Run on 2026-12-01 with `vite-doctor@0.3.1`. Dependencies were installed with each repo's package manager and scripts disabled, trying the lockfile first and falling back to an unfrozen install when needed. Each repo was scanned with `npx -y vite-doctor@0.3.1 . --format json`.

## Headline numbers

|                                                                                 |                                                          |
| ------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Repos selected / scanned / failed                                               | 38 / 38 / 0                                              |
| Repos with at least one finding (any severity)                                  | 38 / 38 (100%)                                           |
| Repos with at least one warn-or-higher finding                                  | 38 / 38 (100%)                                           |
| Repos with at least one error-level finding                                     | 23 / 38 (60.5%), but see the false-positive sample below |
| Median findings per repo (all severities)                                       | 132                                                      |
| Median warn-or-higher findings per repo                                         | 107                                                      |
| Median error-level findings per repo                                            | 1                                                        |
| Findings by severity (all 38 repos)                                             | blocker 0, error 135, warn 8,584, info 1,266             |
| Share of warn-or-higher findings from `design-system/*` rules                   | 70.9%                                                    |
| Framework view (warn+error, without `design-system/*`): total / median per repo | 2,534 / 34.5                                             |

Top 10 rules by number of repos hit, across all severities. The original error-by-rule ranking is omitted from the saved summary (`null`): the retained totals mix severities, and the raw reports needed to rebuild it are not tracked. A rerun generates the ranking using only error and blocker diagnostics.

| Rule                                                 | Code     | Repos | Findings |
| ---------------------------------------------------- | -------- | ----- | -------- |
| vue/template/html-button-has-type                    | VUE0022  | 28    | 646      |
| design-system/no-raw-colors                          | DS0002   | 23    | 3,008    |
| design-system/no-inline-styles                       | DS0004   | 23    | 589      |
| typescript/boundaries/no-unvalidated-deserialization | TS0005   | 23    | 103      |
| design-system/no-arbitrary-values                    | DS0003   | 22    | 2,588    |
| nuxt/hydration/no-browser-global-in-universal-code   | NUXT0029 | 21    | 149      |
| vue/lifecycle/require-cleanup                        | VUE0004  | 20    | 65       |
| typescript/evidence/no-chained-type-assertions       | TS0001   | 18    | 113      |
| design-system/prefer-project-component               | DS0007   | 17    | 734      |
| vue/security/restrict-v-html                         | VUE0009  | 17    | 38       |

Hand-checked sample of 50 findings (method below):

| Sample                                       | n   | TP  | FP  | Unsure | FP rate (95% Wilson interval) |
| -------------------------------------------- | --- | --- | --- | ------ | ----------------------------- |
| A: uniform draw from all warn+error findings | 30  | 24  | 5   | 1      | 16.7% (7.3–33.6%)             |
| B: uniform draw from error-level findings    | 20  | 3   | 16  | 1      | 80.0% (58.4–91.9%)            |

**What the data supports, plainly:**

- The warn-level volume is mostly real, and mostly style. In sample A, 22 of the 24 true positives are design or convention rules (raw Tailwind colors, arbitrary values, inline styles, buttons without `type`). None of the 30 points at a runtime bug that hurts users today.
- The error level is not trustworthy yet: 16 of 20 sampled errors are false positives. "60.5% of repos have an error" should not go on the homepage. Two rules cause most of the noise:
  - `NUXT0108` makes up 74 of the 135 errors. None of the 74 imported files uses a Vue or Nuxt composable, a `vue`/`#app` import or a browser global (direct-file regex check, `scripts/nuxt0108_scan.py`).
  - The hydration rules fire in apps that turn SSR off (`ssr: false`). Removing those two classes alone still leaves 20 of 38 repos (52.6%) with an error, and most of those 49 errors were not checked.
- Real, user-visible bugs exist, but they are rare and have to be picked by hand. The three below are the best of them, and none of them is error severity.

## The three findings

### 1. `useLocalStorage` state rendered during SSR → hydration mismatch

- Rule: `vueuse/ssr/require-init-on-mounted-storage` (NUXT0085), warn, heuristic-high
- Repo: alexanderop/second-brain-nuxt, SSR on, Nuxt 4.2.2. Permalinks: [app/pages/graph.vue#L27](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/graph.vue#L27), where it renders: [graph.vue#L232-L255](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/graph.vue#L232-L255) (outside the page's `<ClientOnly>`)

Before:

```vue
// Collapsible filter panel state (persisted in localStorage) const filtersExpanded =
useLocalStorage("graph-filters-expanded", false); …
<button :aria-expanded="filtersExpanded" @click="filtersExpanded = !filtersExpanded">
  <UIcon :name="filtersExpanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" />
</button>
<div v-show="filtersExpanded">…</div>
```

After (Doctor's remediation):

```ts
const filtersExpanded = useLocalStorage("graph-filters-expanded", false, { initOnMounted: true });
```

- Consequence: for anyone who left the filters open, the server renders the panel closed and the client hydrates it open, so every visit to `/graph` hits a hydration mismatch on the toggle's `aria-expanded`, its icon and the panel.
- Would Nuxt 4.7 catch it? No. The 4.7 build-time diagnostics (`packages/kit/src/diagnostics/*`, `packages/nuxt/src/app/diagnostics/*`, `packages/nitro-server/src/diagnostics.ts` at v4.7.0, copied to `work/nuxt47-diag/`) have no check for browser storage read during setup. Vue reports the mismatch only at runtime, in the browser, and only for a visitor whose stored value differs.
- Would `@nuxt/eslint` catch it? No. `@nuxt/eslint-config` 1.17.0 (`createConfigForNuxt`, TypeScript on) reports nothing about it (`work/eslint-probe.out`). vue-tsc: not run, and nothing here is a type error.

### 2. `new Date()` rendered on a prerendered page

- Rule: `nuxt/hydration/no-time-dependent-render-without-nuxttime-or-clientonly` (NUXT0032), warn, heuristic-medium
- Repo: alexdeploy/developer-portfolio-v2 (270 stars, CLAUDE.md), Nuxt 4.6.2, deployed with `pnpm generate` ([netlify.toml](https://github.com/alexdeploy/developer-portfolio-v2/blob/e546ed719b3988e6264d7ddc3497e35a869d3f0e/netlify.toml)). Permalinks: [app/components/FormContentCode.vue#L8](https://github.com/alexdeploy/developer-portfolio-v2/blob/e546ed719b3988e6264d7ddc3497e35a869d3f0e/app/components/FormContentCode.vue#L8), rendered at [#L128-L131](https://github.com/alexdeploy/developer-portfolio-v2/blob/e546ed719b3988e6264d7ddc3497e35a869d3f0e/app/components/FormContentCode.vue#L128-L131) on `/contact-me`

Before:

```vue
<script setup lang="ts">
const date = new Date().toDateString();
</script>
… date:
<span class="text-codeline-link">"{{ date }}"</span>
```

After (Doctor's remediation offers `<NuxtTime>`, `useState()` or `<ClientOnly>`; for "today" on a static site only `<ClientOnly>` is right, because the other two keep the build date):

```vue
date:
<span class="text-codeline-link">"<ClientOnly>{{ new Date().toDateString() }}</ClientOnly>"</span>
```

- Consequence: the static HTML holds the build date. From the day after each deploy, every visitor gets a hydration mismatch and sees the date jump to today, and crawlers and no-JS readers see the stale date.
- Would Nuxt 4.7 catch it? No. There is no time-dependent-render diagnostic in the 4.7 catalog. The closest one, `NUXT_B3015`, is about `new Date()` passed as a prop to a server component.
- Would `@nuxt/eslint` catch it? No: no report on this file (`work/eslint-probe.out`). vue-tsc: not run, and it is not a type error.

### 3. A `// TODO: implement this` file shipped as a live API route

- Rule: `nitro/routes/require-default-handler` (NITRO0019), error, proven
- Repo: MindCollaps/swindler, Nuxt 4.4.2, Nitro 2.13.2, h3 1.15.9. Permalinks: [server/api/v1/auth/reset.post.ts#L1](https://github.com/MindCollaps/swindler/blob/e18a4564cd6ca84cc13b14f29709bd6b860afcd2/server/api/v1/auth/reset.post.ts#L1), [server/api/v1/auth/email/verify.post.ts#L1](https://github.com/MindCollaps/swindler/blob/e18a4564cd6ca84cc13b14f29709bd6b860afcd2/server/api/v1/auth/email/verify.post.ts#L1)

Before (the whole file):

```ts
// TODO: implement this
```

After (Doctor: "Default-export a defineEventHandler() if this file should serve /api/v1/auth/reset; otherwise move it out of api/"):

```ts
export default defineEventHandler(() => {
  throw createError({ statusCode: 501, statusMessage: "Password reset is not implemented yet" });
});
```

- Consequence: Nitro still registers `POST /api/v1/auth/reset` and `/api/v1/auth/email/verify`. A request reaches h3's lazy loader, which throws `Invalid lazy handler result. It should be a function` (h3 1.15.x `dist/index.mjs`, checked in a packed copy), so the route answers 500 instead of 404 or 501. This is the weakest of the three: nothing in the app calls these routes yet.
- Would Nuxt 4.7 catch it? No. 4.7 warns about a missing default export only for plugins (`packages/kit/src/diagnostics/plugins.ts`: "Plugin … has no default export and will be ignored"). Server routes get no such check.
- Would `@nuxt/eslint` catch it? No: a comment-only file lints clean (`work/eslint-probe.out`). vue-tsc: an empty module is valid TypeScript.

### Rejected candidates worth knowing about

- **chaotic-art/app, cart emptied on every page load.** This is the most damaging bug in the set, but Doctor's fix is wrong for it, so it can't be a homepage example. [app/stores/shoppingCart.ts#L6](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/stores/shoppingCart.ts#L6) puts `useLocalStorage('shoppingCart', [])` inside a Pinia setup store, and `<NavbarShoppingCart>` creates that store during SSR.
  - On hydration, Pinia assigns the server's `[]` to the ref, and VueUse writes it back to localStorage.
  - Reproduced with the repo's locked vue 3.5.34, pinia 3.0.4 and @vueuse/core 14.3.0 in `work/pinia-probe/`, with output in `work/pinia-probe.out`:
    - as written: cart count 0, storage `[]`
    - with Doctor's `initOnMounted: true`: still 0 and `[]`
    - with `skipHydrate()`: count 1, storage kept
  - Not checked on the live site. Doctor reports it as NUXT0085, a hydration mismatch, which understates it.
- **meiliweb, `v-model` on a prop's array element** (VUE0027, error): a true positive, but `vue/no-mutating-props` in `@nuxt/eslint` already reports it.
- **ngi-firn, `navigateTo()` in a `watch` inside route middleware** (NUXT0052): the pattern is broken (Nuxt 4.7's `navigateTo` returns without navigating while middleware runs). But the middleware is not used by any page.

## Method

**Selection (step 1).** Candidates came from GitHub code search for Nuxt apps with agent instruction files: 348 candidates, then a pool of 142 after metadata filters. A repo was kept if it met all of these:

- not a fork, pushed in 2026, `nuxt` ^4 declared
- an agent instruction file at the root (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.cursorrules`, `.cursor/rules`, `.github/copilot-instructions.md`)
- at least 7 of its last 100 commits agent-attributed: a `Co-Authored-By:` line naming Claude, Anthropic, Codex, OpenAI, Copilot, Cursor, Gemini, Devin or Jules; "Generated with Claude Code", "🤖 Generated" or "codex" in the message; or an author name matching copilot, claude, codex or cursor

That gave 38 repos:

- Agent files: CLAUDE.md 21, AGENTS.md 13, `.claude/` 10, copilot-instructions 10, `.cursorrules` 4, `.cursor/rules` 1.
- Agent-attributed commits per 100: median 22, range 7–100.
- Stars: median 14, range 0–485. 16 repos under 10 stars, 16 with 10–99, 6 with 100–485.
- Installed Nuxt: 4.2.2 to 4.7.1.
- Package managers: pnpm 22, bun 8, npm 6, yarn 2.

The list, with SHA, stars, agent files, agent-commit count and versions, is in `results/repos.tsv` and `results/summary.json`.

**Install or not (step 2).** I scanned two repos both ways (`work/*.noinstall.json` vs `*.install.json`):

- bpolaszek/meiliweb: identical apart from `DOC0022` (runtime versions unresolved) and status `incomplete` without install.
- taovc/pr-cockpit: with install, Doctor resolved nuxt 4.7.0 / nitro 2.14.0 / h3 1.15.11 and turned on version-gated rules, which added 14 `NITRO0008` findings. Without install it reported `incomplete`.

Doctor's value depends on installed versions, so every repo was installed: `pnpm|yarn|bun install --frozen-lockfile --ignore-scripts` or `npm ci --ignore-scripts`, with a non-frozen fallback. Bun repos were installed with `npx bun@1.3`. No `postinstall` and no `nuxt prepare` ran. `node_modules` was removed after each scan. One scan at a time. Doctor took a median of 13 s per repo (max 65 s). Script: `scripts/scan.sh`; per-repo exit codes and timings: `results/_scanlog.jsonl`.

**Aggregation (step 3).** `scripts/aggregate.py` writes `results/summary.json`. `doctor/*` diagnostics (Doctor reporting on its own inputs, such as DOC0022) are excluded from every count.

**Verification (step 4).** `scripts/sample.py` (seed 20261201) drew two samples, and I read the code around every item:

- A: 30 findings uniformly from all 8,719 warn/error findings (`poolWarnOrError` in `results/sample.json`).
- B: 20 more uniformly from the error-level findings not already in A.

The verdict rules:

- TP means Doctor's claim about the code is correct. "Kind" separates style/convention rules from claims of a runtime, type, security or portability problem.
- FP means the claim is wrong for this code.
- Unsure means the claim is technically right but has no effect, or depends on intent.

Verdicts: `scripts/verdicts.py` → `results/sample-verdicts.tsv`.

## Limits

- **Style rules dominate volume.** 70.9% of warn-or-higher findings come from `design-system/*`. A median of 107 warnings per repo says more about Tailwind habits than about bugs. The framework view (median 34.5) is the fairer number, and VUE0022 (button without `type`) still dominates it.
- **Small samples.** 30 + 20 findings give wide intervals (above). Per-rule precision is known only where I checked a whole rule: NUXT0108, 0 of 74 imported files use app-only APIs; hydration rules, 89 of 227 findings are in SSR-off apps.
- **6 of 38 runs ended `incomplete`.**
  - debbie.codes and double-slash: a spread in `nuxt.config` hides the Nitro and compatibility versions, so version-gated rules were skipped.
  - feedlog, dewdew_v5 and Rule-34: no `.nuxt/doctor.manifest.json`, because no `nuxt prepare` ran.
  - drink-counter: a Pinia store spread Doctor can't follow.
  - Their findings are included. Their counts may be low.
- **No build, no `nuxt prepare`, no runtime.** Every consequence above comes from reading the code, the library source, or the Node harness for the Pinia case, not from running the apps.
- **"Agent-written" is a heuristic.** An instruction file plus at least 7% attributed commits shows agents are used, not that they wrote the flagged lines. I did not run `git blame` per finding.
- **Selection bias.** Code search finds repos that commit agent files. The sample skews toward small personal projects (median 14 stars). No company monorepos.

## Hand-checked sample

Stratum A = uniform over warn+error, B = uniform over errors. Permalinks are pinned to the scanned SHA.

| #   | Stratum | Repo                                    | Rule      | Sev   | Location                                                                                                                                                                                                                                 | Verdict | Kind  | Why                                                                                                                       |
| --- | ------- | --------------------------------------- | --------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- | ------------------------------------------------------------------------------------------------------------------------- |
| S1  | A       | Ojansen/co-driver                       | DS0003    | warn  | [app/pages/upgrade/[slug].vue:107](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/upgrade/%5Bslug%5D.vue#L107)                                                                             | TP      | style | `text-[10px]` is off the type scale, as claimed.                                                                          |
| S2  | A       | bpolaszek/meiliweb                      | DS0002    | warn  | [app/components/layout/TopNavigation.vue:125](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/layout/TopNavigation.vue#L125)                                                          | TP      | style | Raw palette `text-gray-900`, as claimed.                                                                                  |
| S3  | A       | Ojansen/co-driver                       | DS0004    | warn  | [app/pages/manual/replay.vue:56](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/manual/replay.vue#L56)                                                                                     | TP      | style | Inline color, as claimed.                                                                                                 |
| S4  | A       | alexanderop/second-brain-nuxt           | NUXT0085  | warn  | [app/composables/usePreferences.ts:9](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/composables/usePreferences.ts#L9)                                                               | unsure  | code  | `useLocalStorage` without `initOnMounted`, but nothing calls this composable (dead code), so no effect today.             |
| S5  | A       | alexanderop/excalidrawNuxt              | DS0003    | warn  | [app/features/dev-inspector/tabs/LayersTab.vue:409](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/app/features/dev-inspector/tabs/LayersTab.vue#L409)                                      | TP      | style | `mt-[3px]` is off-scale.                                                                                                  |
| S6  | A       | Rule-34/App                             | VUE0022   | warn  | [app/pages/__ad-debug/push.vue:344](https://github.com/Rule-34/App/blob/096f004dd8e337c5ce030226a77aeb2d281e4545/app/pages/__ad-debug/push.vue#L344)                                                                                     | TP      | style | Button has no `type`; it is not inside a form, so no behaviour change.                                                    |
| S7  | A       | Ojansen/co-driver                       | DS0002    | warn  | [app/pages/cars/[ordinal]/builds/[buildId].vue:317](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/cars/%5Bordinal%5D/builds/%5BbuildId%5D.vue#L317)                                       | TP      | style | Raw `zinc` palette.                                                                                                       |
| S8  | A       | Ojansen/co-driver                       | DS0002    | warn  | [app/pages/manual/compare.vue:79](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/manual/compare.vue#L79)                                                                                   | TP      | style | Raw `zinc` palette.                                                                                                       |
| S9  | A       | alexanderop/second-brain-nuxt           | DS0003    | warn  | [app/pages/stats.vue:507](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/stats.vue#L507)                                                                                       | FP      | style | `text-[var(--ui-text-muted)]` references a Nuxt UI theme token; it is not off-theme.                                      |
| S10 | A       | Ojansen/co-driver                       | DS0003    | warn  | [app/pages/tune/diagnose.vue:70](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/tune/diagnose.vue#L70)                                                                                     | TP      | style | `tracking-[0.2em]` is an arbitrary value.                                                                                 |
| S11 | A       | chaotic-art/app                         | VUE0022   | warn  | [app/components/settings/SettingsPage.vue:113](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/components/settings/SettingsPage.vue#L113)                                                           | TP      | style | Button has no `type`; not in a form.                                                                                      |
| S12 | A       | Ojansen/co-driver                       | DS0002    | warn  | [app/components/cluster/Dial.vue:110](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/components/cluster/Dial.vue#L110)                                                                           | TP      | style | Hard-coded `fill="#18181b"`.                                                                                              |
| S13 | A       | linkcraftstudio/feedlog                 | VUE0004   | warn  | [app/components/onboarding/OnboardingDemoWidget.vue:137](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/onboarding/OnboardingDemoWidget.vue#L137)                               | FP      | code  | The interval is cleared: `stopWatching()` runs in `onBeforeUnmount` (line 191-194).                                       |
| S14 | A       | aksharahegde/ink                        | DS0004    | warn  | [app/components/FeaturedStory.vue:34](https://github.com/aksharahegde/ink/blob/ed21c503fd2b41457d576c245adca003c26876e8/app/components/FeaturedStory.vue#L34)                                                                            | FP      | style | `color: var(--ink-muted)` is a theme variable, so it does follow the theme.                                               |
| S15 | A       | Ojansen/co-driver                       | DS0002    | warn  | [app/pages/manual/live.vue:329](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/manual/live.vue#L329)                                                                                       | TP      | style | Raw `zinc` palette.                                                                                                       |
| S16 | A       | chaotic-art/app                         | DS0002    | warn  | [app/components/wallet/connect/stage/account/WalletAccountListItem.vue:110](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/components/wallet/connect/stage/account/WalletAccountListItem.vue#L110) | TP      | style | Raw palette; the message's "stays the same in dark mode" is wrong because a `dark:` variant is set.                       |
| S17 | A       | Rule-34/App                             | DS0004    | warn  | [app/pages/premium/saved-posts/[domain].vue:793](https://github.com/Rule-34/App/blob/096f004dd8e337c5ce030226a77aeb2d281e4545/app/pages/premium/saved-posts/%5Bdomain%5D.vue#L793)                                                       | FP      | style | Positioning style of a virtual list (`left: 0` beside a computed transform), not a themable value.                        |
| S18 | A       | chronosis/kanji-map                     | DS0003    | warn  | [app/components/KanjiStrokeOrder.vue:147](https://github.com/chronosis/kanji-map/blob/3aabcc8ae10144e610129e4ab3305aa5d856ca1a/app/components/KanjiStrokeOrder.vue#L147)                                                                 | TP      | style | `text-[0.65rem]` is off-scale.                                                                                            |
| S19 | A       | bpolaszek/meiliweb                      | DS0002    | warn  | [app/components/settings/ServerStats.vue:7](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/settings/ServerStats.vue#L7)                                                              | TP      | style | Raw palette `text-gray-600`.                                                                                              |
| S20 | A       | linkcraftstudio/feedlog                 | TS0001    | warn  | [server/api/admin/posts/[id]/notify-status.post.ts:11](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/api/admin/posts/%5Bid%5D/notify-status.post.ts#L11)                               | TP      | code  | `as unknown as [string, ...string[]]` double cast, as claimed (common zod enum workaround, no runtime bug).               |
| S21 | A       | linkcraftstudio/feedlog                 | NUXT0096  | warn  | [server/lib/agent/help-search.ts:10](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/server/lib/agent/help-search.ts#L10)                                                                       | TP      | style | `../../` import where an alias exists.                                                                                    |
| S22 | A       | Ojansen/co-driver                       | DS0002    | warn  | [app/pages/tune/[slug].vue:234](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/app/pages/tune/%5Bslug%5D.vue#L234)                                                                                   | TP      | style | Raw `zinc` palette.                                                                                                       |
| S23 | A       | taovc/pr-cockpit                        | VUE0022   | warn  | [app/pages/projects/[id].vue:318](https://github.com/taovc/pr-cockpit/blob/c635b53dfb501d1e497f9e78a435d760c19bd5fb/app/pages/projects/%5Bid%5D.vue#L318)                                                                                | TP      | style | Button has no `type`; not in a form.                                                                                      |
| S24 | A       | double-slash-podcast/website            | DS0004    | warn  | [app/components/Newsletter.island.vue:249](https://github.com/double-slash-podcast/website/blob/301b8e72465c7d9e8514b4768250e3ad0891bff6/app/components/Newsletter.island.vue#L249)                                                      | TP      | style | Inline styles, pasted from a Brevo form embed.                                                                            |
| S25 | A       | linkcraftstudio/feedlog                 | DS0004    | warn  | [app/components/board/BoardStatusPicker.vue:37](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/board/BoardStatusPicker.vue#L37)                                                 | FP      | style | `backgroundColor: var(--status-…)` is a theme variable.                                                                   |
| S26 | A       | NationalGenomicsInfrastructure/ngi-firn | NITRO0026 | warn  | [server/search/config.ts:23](https://github.com/NationalGenomicsInfrastructure/ngi-firn/blob/7917c9ed45444981edd284ba32b926e5b1d64235/server/search/config.ts#L23)                                                                       | TP      | code  | `process.env` read in Nitro code instead of runtime config; works on Node, not portable. No bug today.                    |
| S27 | A       | cgwire/website                          | VUE0022   | warn  | [app/components/SearchForm.vue:2](https://github.com/cgwire/website/blob/523c4d3d8c8ad6736ba4487a5bebce46fdd20841/app/components/SearchForm.vue#L2)                                                                                      | TP      | style | Button has no `type`; not in a form.                                                                                      |
| S28 | A       | chaotic-art/app                         | DS0003    | warn  | [app/components/collection/analytics/AnalyticsSaleFloorTrend.vue:704](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/components/collection/analytics/AnalyticsSaleFloorTrend.vue#L704)             | TP      | style | `h-[320px]` arbitrary value.                                                                                              |
| S29 | A       | alexanderop/excalidrawNuxt              | DS0002    | warn  | [app/features/dev-inspector/DevInspector.vue:207](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/app/features/dev-inspector/DevInspector.vue#L207)                                          | TP      | style | Raw `green-400`.                                                                                                          |
| S30 | A       | linkcraftstudio/feedlog                 | DS0003    | warn  | [app/components/ui/dialog/DialogContent.vue:37](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/ui/dialog/DialogContent.vue#L37)                                                 | TP      | style | `left-[50%]` in a vendored shadcn-vue component.                                                                          |
| S31 | B       | Ark-Aak/cp-oauth                        | NUXT0108  | error | [server/api/admin/users.ts:5](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/api/admin/users.ts#L5)                                                                                            | FP      | code  | Imported `utils/admin-validation.ts` is pure zod; nothing app-only, it works in Nitro.                                    |
| S32 | B       | double-slash-podcast/website            | NUXT0108  | error | [server/routes/podcast-rss-feed.xml.ts:5](https://github.com/double-slash-podcast/website/blob/301b8e72465c7d9e8514b4768250e3ad0891bff6/server/routes/podcast-rss-feed.xml.ts#L5)                                                        | FP      | code  | Imported `app/utils/mediaMeta.ts` is a pure function.                                                                     |
| S33 | B       | chaotic-art/app                         | NUXT0029  | error | [app/utils/environment.ts:2](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/utils/environment.ts#L2)                                                                                               | FP      | code  | `navigator` is read only inside `import.meta.browser ? … : false`.                                                        |
| S34 | B       | Ark-Aak/cp-oauth                        | NUXT0108  | error | [server/utils/username.ts:2](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/utils/username.ts#L2)                                                                                              | FP      | code  | Imported `utils/username.ts` holds constants and a pure function.                                                         |
| S35 | B       | alexanderop/excalidrawNuxt              | NUXT0029  | error | [app/**test-utils**/setup-browser.ts:161](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/app/__test-utils__/setup-browser.ts#L161)                                                          | FP      | code  | Vitest browser setup file, never part of the app bundle (and the app sets `ssr: false`).                                  |
| S36 | B       | taovc/pr-cockpit                        | VUE0027   | error | [app/components/RunPromptCards.vue:52](https://github.com/taovc/pr-cockpit/blob/c635b53dfb501d1e497f9e78a435d760c19bd5fb/app/components/RunPromptCards.vue#L52)                                                                          | unsure  | code  | `host` is a state handle from `useRunHost()` passed as a prop on purpose; writing through it is the design.               |
| S37 | B       | Ark-Aak/cp-oauth                        | NUXT0108  | error | [server/utils/auth-completion.ts:5](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/utils/auth-completion.ts#L5)                                                                                | FP      | code  | Imported `utils/auth-redirect.ts` is pure string logic.                                                                   |
| S38 | B       | Ark-Aak/cp-oauth                        | NUXT0108  | error | [server/utils/platform-registration.ts:4](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/utils/platform-registration.ts#L4)                                                                    | FP      | code  | Same pure `utils/auth-redirect.ts`.                                                                                       |
| S39 | B       | ventic/ventic                           | NUXT0030  | error | [app/utils/ground.ts:48](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/app/utils/ground.ts#L48)                                                                                                         | FP      | code  | The app sets `ssr: false` (nuxt.config.ts:80); this code never runs on a server.                                          |
| S40 | B       | directus/docs                           | VUE0009   | error | [app/components/DocsBanner.vue:39](https://github.com/directus/docs/blob/e6b4315fc6d34136282d99f5c2c5da1ec76370f4/app/components/DocsBanner.vue#L39)                                                                                     | FP      | code  | Banner HTML comes from the Directus CMS through the app's own cached `/api/banner`; editors control it, not visitors.     |
| S41 | B       | bpolaszek/meiliweb                      | VUE0027   | error | [app/components/settings/SynonymEntry.vue:20](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/components/settings/SynonymEntry.vue#L20)                                                          | TP      | code  | `v-model="synonym[1]"` writes into the parent's array through a prop. ESLint `vue/no-mutating-props` flags it too.        |
| S42 | B       | double-slash-podcast/website            | NUXT0108  | error | [server/plugins/robotsContentSignals.ts:4](https://github.com/double-slash-podcast/website/blob/301b8e72465c7d9e8514b4768250e3ad0891bff6/server/plugins/robotsContentSignals.ts#L4)                                                      | FP      | code  | Imported `app/utils/contentSignals.ts` has no imports and no app-only API.                                                |
| S43 | B       | MindCollaps/swindler                    | NITRO0019 | error | [server/api/v1/auth/email/verify.post.ts:1](https://github.com/MindCollaps/swindler/blob/e18a4564cd6ca84cc13b14f29709bd6b860afcd2/server/api/v1/auth/email/verify.post.ts#L1)                                                            | TP      | code  | File is only `// TODO: implement this`; the route exists and answers 500 (h3 "Invalid lazy handler result").              |
| S44 | B       | Nagell/portfolio-nuxt                   | NUXT0108  | error | [server/api/assets/index.get.ts:1](https://github.com/Nagell/portfolio-nuxt/blob/a1fb4c3374476a1ef760035730d99b5e61705704/server/api/assets/index.get.ts#L1)                                                                             | FP      | code  | Imported module holds constants; the server uses only `ASSETS_BUCKET`.                                                    |
| S45 | B       | ventic/ventic                           | NUXT0029  | error | [app/app.vue:105](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/app/app.vue#L105)                                                                                                                       | FP      | code  | The app sets `ssr: false`.                                                                                                |
| S46 | B       | Ark-Aak/cp-oauth                        | NUXT0108  | error | [server/utils/thirdparty-auth.ts:9](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/utils/thirdparty-auth.ts#L9)                                                                                | FP      | code  | Imported `utils/validation.ts` is pure zod.                                                                               |
| S47 | B       | Ojansen/co-driver                       | NUXT0108  | error | [server/api/tune-data.get.ts:14](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/server/api/tune-data.get.ts#L14)                                                                                     | FP      | code  | Imported module says "Pure module" and imports only sibling pure utils and a type.                                        |
| S48 | B       | double-slash-podcast/website            | NUXT0108  | error | [server/utils/renderSitemapXml.ts:3](https://github.com/double-slash-podcast/website/blob/301b8e72465c7d9e8514b4768250e3ad0891bff6/server/utils/renderSitemapXml.ts#L3)                                                                  | FP      | code  | Imported `app/utils/sitemap.ts` imports only two pure sibling utils.                                                      |
| S49 | B       | incubrain/foundry                       | NUXT0059  | error | [layer/shared/utils/meta.ts:2](https://github.com/incubrain/foundry/blob/52218062c3290546101f6b790efc8888443ee554/layer/shared/utils/meta.ts#L2)                                                                                         | TP      | code  | `shared/` file imports `node:fs`/`node:path`. Today only server code and a module import it, so it is latent, not broken. |
| S50 | B       | NationalGenomicsInfrastructure/ngi-firn | NUXT0029  | error | [app/components/barcode/ZxingReader.vue:626](https://github.com/NationalGenomicsInfrastructure/ngi-firn/blob/7917c9ed45444981edd284ba32b926e5b1d64235/app/components/barcode/ZxingReader.vue#L626)                                       | FP      | code  | Runs in `watchEffect` after `if (!vid                                                                                     |     | !cvs) return`; template refs are null during SSR. |

## Doctor bugs found

No crashes: all 38 runs exited normally. These are false-positive and wrong-advice bugs in 0.3.1. To reproduce any of them, check out the repo at the SHA, install with `--ignore-scripts`, and run `npx -y vite-doctor@0.3.1 . --format json`.

1. **Hydration rules ignore `ssr: false`.** NUXT0029, NUXT0030, NUXT0031, NUXT0032 and NUXT0033 say "this file can run during SSR" in apps whose `nuxt.config` sets `ssr: false` globally. 89 of the 227 hydration-family findings (39%) are in the 8 SSR-off apps (`work/ssr_false.txt`). NUXT0085 does not have this problem: 0 of 27.
   - Repro: [excalidrawNuxt nuxt.config.ts#L5](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/nuxt.config.ts#L5) has `ssr: false`, and Doctor still reports NUXT0030 at error severity at [app/features/persistence/sceneStorage.ts#L258](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/app/features/persistence/sceneStorage.ts#L258), plus 22 NUXT0029.
   - Same in ventic ([nuxt.config.ts#L80](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/nuxt.config.ts#L80) vs NUXT0030 at [app/utils/ground.ts#L48](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/app/utils/ground.ts#L48)).
2. **NUXT0108 (error) flags any import of app code from server code, even pure modules.** 74 findings in 10 repos, 55% of all errors. None of the 74 imported files uses a Vue or Nuxt composable, a `vue`/`#app`/`pinia` import or a browser global (`scripts/nuxt0108_scan.py`). The message says the code ends up "where the app's auto-imports, plugins and browser APIs are not available", but none of those files uses them.
   - Repro: [cp-oauth server/api/admin/users.ts#L5](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/server/api/admin/users.ts#L5) imports [utils/admin-validation.ts](https://github.com/Ark-Aak/cp-oauth/blob/c3fd153de5dbf32311659f62f3c3f292afde5536/utils/admin-validation.ts), which imports only `zod`. That one repo gets 43 errors from this rule.
3. **NUXT0029 ignores guards and client-only contexts:**
   - an `import.meta.browser ? navigator.userAgent : false` ternary ([chaotic-art app/utils/environment.ts#L2](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/utils/environment.ts#L2), reported as error)
   - a `watchEffect` that returns early while template refs are null ([ngi-firn ZxingReader.vue#L626](https://github.com/NationalGenomicsInfrastructure/ngi-firn/blob/7917c9ed45444981edd284ba32b926e5b1d64235/app/components/barcode/ZxingReader.vue#L626))
   - callbacks passed to `defineShortcuts` ([second-brain app/pages/[...slug].vue#L180](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/%5B...slug%5D.vue#L180))
   - a Vitest browser setup file outside the app bundle ([excalidrawNuxt app/**test-utils**/setup-browser.ts#L161](https://github.com/alexanderop/excalidrawNuxt/blob/f156edfceeb6060bfe2908e79bf04e56d2380c5e/app/__test-utils__/setup-browser.ts#L161))
4. **NITRO0009 (error) matches a class field named `window`:** `private window: WindowFrame<F>[] = []` at [co-driver server/utils/rolling-window.ts#L52](https://github.com/Ojansen/co-driver/blob/d26332a0a491455c62ed3eb8c6cd385a8c5fbf25/server/utils/rolling-window.ts#L52) is reported as "window is not available in Nitro server runtime".
5. **NUXT0085's fix is wrong inside Pinia setup stores.** For `useLocalStorage` in a store created during SSR, `{ initOnMounted: true }` does not stop Pinia hydration from overwriting the stored value. `skipHydrate()` does. The message also understates the effect: the stored data is erased, which is worse than a mismatch.
   - Repro: `cd work/pinia-probe && npm i vue@3.5.34 pinia@3.0.4 @vueuse/core@14.3.0 && for m in asis iom fixed; do node client.mjs $m "$(node server.mjs $m)"; done` (expected output in `work/pinia-probe.out`). Real case: [chaotic-art app/stores/shoppingCart.ts#L6](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/stores/shoppingCart.ts#L6).
6. **NUXT0020 (error) blames an `await` that isn't there.** It says "called after await" for a composable that comes before any `await`:
   - [meiliweb app/stores/credentials.ts#L81](https://github.com/bpolaszek/meiliweb/blob/7b20cf13f40a14389e214d26aa8215f59c57f3ef/app/stores/credentials.ts#L81): `await navigateTo()` is the first await.
   - [chaotic-art app/utils/download.ts#L6](https://github.com/chaotic-art/app/blob/48a48207f67c69d6ec06254f139e2eb4d5471d9f/app/utils/download.ts#L6): `useFetch` in a plain util called from click handlers. The real problem is `useFetch` outside setup, not an `await`.
7. **NUXT0028 says "relies on a generated location key" when an explicit key getter is passed:** `useAsyncData(() => \`detail-${toValue(type)}-${toValue(id)}\`, …)` at [ventic app/utils/tmdb.ts#L597](https://github.com/ventic/ventic/blob/5cc214a72c4e1a07c71a2cc3f0729c3607154701/app/utils/tmdb.ts#L597), and 5 more in that file.
8. **VUE0004 misses cleanup done through a helper.** `setInterval` at [feedlog OnboardingDemoWidget.vue#L137](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/onboarding/OnboardingDemoWidget.vue#L137) is cleared by `stopWatching()` in `onBeforeUnmount` (#L191-L194).
9. **VITE0009 (error) contradicts NUXT0054 in the same run.** It calls `import.meta.env.VITE_FIREBASE_API_KEY` a leaked secret at [kinda.fun firebaseConfig.public.js#L5](https://github.com/AhoyLemon/kinda.fun/blob/f600d4ae576834880c9401de4e71fbd3af924e78/firebaseConfig.public.js#L5), while NUXT0054 says Firebase browser keys are fine to expose. Firebase web API keys are public by design.
10. **design-system rules treat CSS variables as off-theme:**
    - DS0003 on `text-[var(--ui-text-muted)]` ([second-brain app/pages/stats.vue#L507](https://github.com/alexanderop/second-brain-nuxt/blob/eb6050cabc2d25f88ba603eecafe4069fa830e80/app/pages/stats.vue#L507))
    - DS0004 on `style="color: var(--ink-muted)"` ([ink FeaturedStory.vue#L34](https://github.com/aksharahegde/ink/blob/ed21c503fd2b41457d576c245adca003c26876e8/app/components/FeaturedStory.vue#L34))
    - DS0004 on `backgroundColor: var(...)` ([feedlog BoardStatusPicker.vue#L37](https://github.com/linkcraftstudio/feedlog/blob/77d4e8c89f70e7c8d11733ea63cd1ed51b6cf8bc/app/components/board/BoardStatusPicker.vue#L37))
11. Smaller ones:
    - NUXT0037 on the OAuth login handler itself, which has to be public ([bmad-viewer server/routes/auth/github.get.ts](https://github.com/abeldotam/bmad-viewer/blob/60b01b2e33db521cb6c26d78e02cdc85b0a939d6/server/routes/auth/github.get.ts)).
    - VUE0009 says the `v-html` source "comes from useFetch(), which a visitor can control", but it is the app's own CMS endpoint ([directus/docs DocsBanner.vue#L39](https://github.com/directus/docs/blob/e6b4315fc6d34136282d99f5c2c5da1ec76370f4/app/components/DocsBanner.vue#L39)).
    - NUXT0057 asks for `useSeoMeta` on a static `useHead({ title: 'About me' })` ([developer-portfolio-v2 app/pages/about-me.vue#L6](https://github.com/alexdeploy/developer-portfolio-v2/blob/e546ed719b3988e6264d7ddc3497e35a869d3f0e/app/pages/about-me.vue#L6)).

## Files

All paths are relative to this file's directory. The repository keeps `results/summary.json`, `results/repos.tsv`, the two samples with their verdicts, and `scripts/`. The 38 raw reports (10 MB), logs, cloned repos, and original research notes in `work/` were left out.

### Rerun the scans and aggregation

From this directory, use Bash, Git, Python 3, Node 24 with npm/npx, and the versions of pnpm and Yarn required by the pinned repositories on `PATH`. Bun is fetched by `npx`. Use disposable checkouts: the script installs dependencies with scripts disabled, may update a lockfile on fallback, and removes `node_modules` afterward. Registry changes and unfrozen installs can affect the results; run times also depend on the machine.

For modern Yarn, the first attempt uses `--immutable --mode=skip-build`; the fallback uses `--no-immutable --mode=skip-build` to permit lockfile updates even in CI. Yarn Classic uses `--ignore-scripts` for both attempts and `--frozen-lockfile` only on the first.

```bash
set -e
bench=$(mktemp -d)
mkdir -p "$bench/repos" "$bench/results"
cp results/repos.tsv "$bench/results/"

tail -n +2 results/repos.tsv | cut -f 1,2 | while IFS=$'\t' read -r repo sha; do
  checkout="$bench/repos/${repo/\//__}"
  git clone --no-checkout "https://github.com/$repo.git" "$checkout"
  git -C "$checkout" checkout --detach "$sha"
  BENCH_DIR="$bench" bash scripts/scan.sh "$repo"
done

python3 -I scripts/aggregate.py "$bench"
printf 'Reports and summary: %s/results\n' "$bench"
```

Check `_scanlog.jsonl` for install and Doctor exit codes, and `reposFailed` and per-repo status in `summary.json` for missing or incomplete analyses. A Doctor exit indicating findings can still yield a parseable report. The saved verdicts apply to the committed samples, not to a rerun's diagnostics.

- `results/<owner>__<repo>.json`: the 38 raw Doctor reports
- `results/summary.json`: every number on this page, plus each repo's SHA, versions and counts
- `results/repos.tsv`: the original per-repo table and rerun manifest (repo identity, pinned SHA and selection metadata)
- `results/sample.json`: the sampled findings
- `results/sample-verdicts.tsv`: the verdicts, with permalinks
- `results/_scanlog.jsonl`, `results/_logs/`: install and Doctor exit codes and logs
- `scripts/`: `scan.sh`, `aggregate.py`, `sample.py`, `verdicts.py`, `nuxt0108_scan.py`, `show.py`
- `work/`: candidate lists, agent signals, the install comparison, the Nuxt 4.7 diagnostics catalog, the ESLint probe, the h3/nuxt source checks, the Pinia repro
