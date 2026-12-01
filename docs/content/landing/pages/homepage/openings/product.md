# Opening: homepage, product-led

## 2. Hero

<!-- Layout: split -->

**Headline:** "Framework diagnostics for coding agents. Catch the wrong API before review."
**Subhead:** "For Vite, Vue, Nuxt, Nitro, and H3 projects. Vite Doctor matches Rule Packs to your installed dependencies and finds framework bugs Nuxt 4.7 misses."
**Checklist:**

- ✓ Flags `$fetch` on SSR pages, plain `<a>` links, and hydration mismatches
- ✓ Shows remediation and docs links for visible groups in the Agent report
- ✓ Reports findings tied to the diff with `--changed`, or fails CI on errors or warnings

**CTA Primary:** `Copy prompt` → copies a prompt for the coding agent that runs `npx vite-doctor .`, fixes what it reports, and reruns; same box has a Terminal tab with `pnpm dlx vite-doctor .` for pnpm, npm, bun, and yarn
**Next to the button:** "Paste into Claude Code, Cursor, or Codex. No install, no config, MIT license."
**CTA Secondary:** `Get started` → Get started page for manual install

> **Visual:** Agent report with NUXT0026, NUXT0050, fixes, and docs links

<!-- TODO: needs screenshot of the Agent report output from anonymous Nuxt 4 apps written with agents showing NUXT0026 for $fetch instead of useAsyncData and NUXT0050 for <a href="/"> instead of <NuxtLink>, with remediation and docs links -->

> **Badge:** 19,000 npm downloads a week, Nov 2026

---

## 6. How it works

<!-- Layout: timeline -->

**Headline:** "What happens after you paste the prompt"

### Step 1: Run one command through your agent

Drop the copied prompt into Claude Code, Cursor, or Codex, or run `pnpm dlx vite-doctor .` from the Terminal tab. Framework detection reads your dependencies, including the Nuxt, Nitro, and H3 runtime graph, and activates the Rule Packs for your stack: Nuxt, Vue, Vite, Nitro, H3, Pinia, and TypeScript.

> **Visual:** Coding agent running npx vite-doctor . with detected packs

<!-- TODO: needs screenshot of the copied prompt pasted into a coding agent running npx vite-doctor . with framework detection output -->

### Step 2: Get an Agent report with fixes and docs

Median run time across 38 sampled Nuxt 4 projects was 13 seconds, including six incomplete runs. The compact Agent report shows remediation and docs for visible groups and a shared `commandArgs.verify` template for focused checks. Follow the report's `more` or `full` instructions before editing a finding whose details were omitted.

> **Visual:** Agent report with NUXT0026, fix, docs link, verify command

<!-- TODO: needs screenshot of --format agent output from a public Nuxt 4 app written with agents showing NUXT0026 for $fetch instead of useAsyncData and NUXT0085 for useLocalStorage hydration mismatch, with remediation, docs URL, and verify command -->

### Step 3: Apply fixes and rerun the check

With the fix flag, Vite Doctor applies Safe fixes atomically and reports what is left. Your agent reads each finding's docs page to replace `$fetch` with `useAsyncData` or `<a href="/">` with `<NuxtLink>`, then reruns `npx vite-doctor .` to confirm the findings are gone.

> **Visual:** Diff swapping $fetch for useAsyncData and clean rerun

<!-- TODO: needs before/after code diff from a public Nuxt 4 app written with agents showing NUXT0026 with $fetch replaced by useAsyncData on an SSR page, or NUXT0050 with <a href="/"> replaced by <NuxtLink>, followed by a clean npx vite-doctor . rerun -->

### Step 4: Run it on changed lines or in CI

Pass `--changed` to report diagnostics tied to the diff, or add `vite-doctor . --max-warnings 0` as a CI gate that exits 1 on errors or any warning. You can also run `nuxt doctor` through the Nuxt module, or check on dev and build with the Vite plugin.

> **Visual:** Terminal showing --changed findings and CI gate exit 1

<!-- TODO: needs screenshot of vite-doctor . --changed or vite-doctor . --max-warnings 0 running as a CI gate and exiting 1 on a warning -->

---
