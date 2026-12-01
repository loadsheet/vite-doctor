# Prototype: homepage

Based on: `pages/homepage/brief.md`, `product.md`, `features.md`, `story.md`, `research/icp.md`, `proof/proof.md`, `competitors.md`, `pages/homepage/openings/story.md`. Missing: `seo-brief.md` (homepage has no primary keyword), customer testimonials (none by choice), the Copy prompt widget (design step). Captures: `captures/README.md`.

- **Title tag:** Vite Doctor: Check AI agent code for Vite, Vue and Nuxt
- **Meta description:** Coding agents write $fetch and <a> instead of your stack's APIs. Paste one prompt to check your Vite, Vue, Nuxt, Nitro and H3 code with Vite Doctor. Free, MIT.
- **URL:** /

## Page strategy

- **For:** developers who work with AI agents (Claude Code, Cursor, Codex) and let them write most of the code, in Vite, Vue or Nuxt projects
- **Want:** to leave the agent working alone and merge what it ships
- **Main action:** copy a prompt and paste it into the coding agent, button "Copy prompt" → runs `npx vite-doctor .`, fixes what it reports and reruns; Terminal tab shows `pnpm dlx vite-doctor .`
- **Visitors know:** problem-aware. They have seen an agent write `navigator.clipboard`, `$fetch` or `<a>` where their stack already has `useClipboard`, `useFetch` or `<NuxtLink>`.
- **Primary keyword:** none
- **Lead:** story-led

## Page plan

- **Hero headline options:**
  1. (Picked 2026-12-01) "Stop telling your agent which API your stack uses." Shortest and clearest for cold, problem-aware readers from X or Nuxt threads; names the daily friction directly without tying the headline to one agent config file.
  2. "Leave the agent working. Merge code that uses your stack's APIs." Sells the founder's core outcome right away, though slightly softer as a first-screen hook for readers who have not heard of Vite Doctor yet.
  3. "Even with CLAUDE.md, your agent keeps skipping the APIs you installed." Draws from a real developer complaint and hits the exact trigger moment, though narrower for Cursor and Codex readers who do not use `CLAUDE.md`.
- **Pains → features:**
  - The agent ignores the APIs already installed (`navigator.clipboard` instead of `useClipboard`, `$fetch` instead of `useAsyncData`/`useFetch`, `<a>` instead of `<NuxtLink>`) → Rule Packs, Framework detection
  - Rules in `CLAUDE.md` / `AGENTS.md` don't stick and you keep repeating them → Agent report
  - Plausible code passes review and users hit a hydration mismatch, double fetch or full-app reload → Rule Packs
  - Checking every agent change by hand, fixing or rolling back → Changed lines only, CI gate
- **Promises:**
  - Free and MIT (`product.md`: Offer)
  - No install, no config (`product.md`: Offer, `features.md`: One-command run)
  - Read-only unless you pass the fix flag (`product.md`: Offer, `features.md`: Safe fixes)
  - Works inside Claude Code, Cursor and Codex (`brief.md`: For, `features.md`: Agent report)
  - Runs next to ESLint and also finds what ESLint misses (`proof.md`: claims 1, 6)
- **Left out:** Testimonials: none exist, by choice (no customer quotes collected).
- **Added:** none

---

## 1. Nav

**Body:** "Vite Doctor | How it works | Pricing | FAQ"

**CTA Primary:** `Copy prompt` → copies a prompt for your coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns

---

## 2. Hero

<!-- Layout: split -->

**Headline:** "Stop telling your agent which API your stack uses."
**Subhead:** "Paste one prompt into Claude Code, Cursor or Codex and leave it working. Your agent runs Vite Doctor on your Vite, Vue or Nuxt repo, looks up remediation and docs to update the code, and reruns."

**CTA Primary:** `Copy prompt` → copies a prompt for your coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns; a 'Terminal' tab in the same box shows `pnpm dlx vite-doctor .` for pnpm, npm, bun and yarn
**Next to the button:** "Free and MIT. The Terminal command doesn't edit source; the copied prompt asks your agent to make changes."
**CTA Secondary:** `Get started` → Get started page for manual install

> **Visual:** NUXT0026 CLI text report with a separate before/after diff (draft capture: `captures/hero-nuxt0026.png`; use the [route-keyed example](../../proof/benchmark/api-check.md#page-candidates) for the final diff)

---

## 3. Trust line

<!-- Layout: strip -->

**Body:** "19,000 npm downloads a week, Nov 23 to 29, 2026."

---

## 4. Problem

<!-- Layout: cards -->

**Headline:** "You left the agent alone, and now you're back in the diff."

### Your agent ignores the APIs you already installed

VueUse is right there in `package.json`, and the agent still writes `navigator.clipboard` by hand instead of `useClipboard`. On SSR pages it calls `$fetch` instead of `useAsyncData` or `useFetch`, and drops an `<a>` four lines above a `<NuxtLink>` in the same component.

> **Visual:** Diff writing `navigator.clipboard` in an app with VueUse (NUXT0070 requires the VueUse Strict Preset)

### Rules in CLAUDE.md don't stick

You catch a bad diff and add another "use X, not Y" rule to `CLAUDE.md` or `AGENTS.md`. A few prompts later the agent goes right back to the generic API, and you're in chat repeating yourself.

> **Visual:** Growing `CLAUDE.md` list of repeated API rules

### Diffs that look right, then break for users

The code compiles and looks plausible in review, even when `useLocalStorage` is missing `{ initOnMounted: true }` or `new Date()` freezes at build time. You merge it, and users hit a hydration mismatch, a page that fetches twice, or a logo link that reloads the whole app.

> **Visual:** Anonymous diff missing `initOnMounted` on a `useLocalStorage` panel

### Checking every agent change by hand

Once a few stack bugs slip past review, you go back to checking every change by hand, fixing it yourself, or rolling it back to try again. You stop leaving the agent alone, and the speed you wanted is gone.

> **Visual:** Revert and manual fix commits after an agent PR

---

## 5. Solution

<!-- Layout: statement -->

**Headline:** "Vite Doctor points your agent to the APIs you already installed."
**Body:** "It checks your code against the Nuxt, Vue, Vite, Nitro and H3 versions in your repo, then gives your agent a report with remediation and docs for visible groups. You can review what the change does instead of hunting down wrong API calls."

> **Visual:** Wide view of an agent fixing a NUXT0026 report (file: captures/agent-fix.png)

---

## 6. How it works

<!-- Layout: cards -->

**Headline:** "One prompt, then your agent checks its own code"

### Copy the prompt for your agent

Paste it into Claude Code, Cursor or Codex with no install and no config file. If you'd rather use the terminal, switch to the 'Terminal' tab and run `pnpm dlx vite-doctor .`.

**Prompt:** Run `npx vite-doctor . --format agent`. If the report hides finding details, follow its `more` or `full` instructions before editing. Review the remediation and docs, fix the applicable findings, and rerun the original command to verify the changes.

> **Visual:** Prompt box with 'Copy prompt' and 'Terminal' tabs

### Let the agent fix and rerun

In the benchmark, the median run took 13 s across 38 sampled Nuxt 4 projects, including six incomplete runs. The compact report includes remediation and docs links for visible groups. Your agent edits the code and runs Vite Doctor again to check its work.

> **Visual:** Agent terminal applying a fix and rerunning Vite Doctor (file: captures/agent-rerun.png)

### Keep it in the loop or CI

Run it in your agent loop, or add `vite-doctor . --max-warnings 0` to CI so every PR gets the same stack check before merge.

> **Visual:** Diff-scoped CI demo passing on `vite-doctor . --since main --max-warnings 0` (file: captures/ci-pass.png)

<!-- TODO: needs the Copy prompt/Terminal widget, drawn at the design step (it does not exist yet) -->

---

## 7. Promise strip

<!-- Layout: strip -->

### Free and MIT

### No install, no config

### Read-only unless you pass the fix flag

### Works inside Claude Code, Cursor and Codex

### Runs next to ESLint and also finds what ESLint misses

> **Visual:** Five short promises with monochrome icons in one row

---

## 8. Features

<!-- Layout: bento -->

**Headline:** "What Vite Doctor checks after your agent finishes"

### Rule Packs

Covers Nuxt, Vue, Vite, Nitro, H3, Pinia, TypeScript, MCP source rules, packages and design systems. The v0.3.1 Nuxt catalog lists 273 available rules; defaults depend on the project and applicable Presets. Each finding has a framework code like `NUXT0026`, `NUXT0085` or `VITE0005` and links to a docs page showing why it broke and how to fix it.

> **Visual:** Rule Pack list showing Nuxt, Vue, Vite, Nitro, H3 (file: captures/rule-packs.png)

### Framework detection

Reads your dependencies and resolves the runtime graph Nuxt loads across `nuxt`, `nitropack` and `h3`. The checks match the versions installed in your repo, so you don't have a config file to maintain when you upgrade.

> **Visual:** CLI output resolving installed Nuxt, Nitro and H3 versions (file: captures/framework-detection.png)

### Agent report

Inside Claude Code, Cursor or Codex, Vite Doctor switches to `--format agent` and prints a compact report with remediation and docs URLs for visible groups, plus a shared verification template. Follow its `more` or `full` instructions to get hidden details. Your agent works straight from that output instead of a growing `CLAUDE.md`.

> **Visual:** Excerpt from `--format agent` showing remediation and docs (see the [capture notes](captures/README.md) for focused verification) (file: captures/agent-report.png)

### Findings tied to the diff

Pass `--changed` or `--since origin/main` to report findings tied to the diff. A finding can be anchored to unchanged code if its supporting evidence, such as a lockfile resolution, changed.

> **Visual:** Filtered output from `vite-doctor . --since main` (local ref) (file: captures/since-origin-main.png)

### CI gate

Add `vite-doctor . --max-warnings 0` as a package script so CI exits 1 on errors or warnings, or output JSON and SARIF for code scanning. Use `nuxt doctor` to run diagnostics explicitly with the `vite-doctor/nuxt` module, which supplies inventory. The `doctor()` Vite plugin can run diagnostics during dev and build.

> **Visual:** Diff-scoped CI demo failing on a NUXT0026 warning (`vite-doctor . --since main --max-warnings 0`) (file: captures/ci-fail.png)

**CTA Primary:** `Copy prompt` → copies a prompt for your coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns
**Next to the button:** "Runs in one command. No config file."

---

## 9. Showcase

<!-- Layout: before-after -->

**Headline:** "Four real bugs from agent-written Nuxt 4 apps"
**Subhead:** "Found in public Nuxt 4 repos written with agents. Repo names are left out on purpose."

### Hydration mismatch on a saved filter panel

Before: `useLocalStorage("graph-filters-expanded", false)` read browser state during setup on an SSR page. For anyone who left the filter panel open, the server rendered it closed and the client hydrated it open. Every visit to `/graph` hit a hydration mismatch.

After: `useLocalStorage("graph-filters-expanded", false, { initOnMounted: true })` waits until mount to read storage so server and client HTML match.

Rule NUXT0085.

> **Visual:** Before/after code card for NUXT0085 adding `initOnMounted: true` (file: captures/case-1-nuxt0085.png)

### Stale date frozen at build time

Before: `const date = new Date().toDateString()` ran during prerendering on a static site. From the day after each deploy, visitors hit a hydration mismatch and saw the date jump from the deploy day to today.

After: render `new Date().toDateString()` inside `<ClientOnly>` so the static HTML does not freeze the build date.

Rule NUXT0032.

> **Visual:** Before/after code card for NUXT0032 wrapping date in `<ClientOnly>` (file: captures/case-2-nuxt0032.png)

### Double fetch on every SSR page load

Before: top-level `await $fetch(...)` on an SSR page ran on the server and again in the browser because nothing passed through the Nuxt payload. Hydration had to wait for the second request.

After: wrap the request in `await useAsyncData(...)` so the server result travels in the payload and the browser does not fetch twice.

Rule NUXT0026.

> **Visual:** Before/after code card for NUXT0026, using the [route-keyed example](../../proof/benchmark/api-check.md#page-candidates). `captures/case-3-nuxt0026.png` is an earlier layout reference, not the replacement code.

### Header logo reloading the whole SPA

Before: `<a href="/">` on the logo reloaded the whole SPA on every click, even though the same component used `<NuxtLink>` four lines lower.

After: `<NuxtLink to="/">` turns the logo click into a client-side route change.

Rule NUXT0050.

> **Visual:** Before/after code card for NUXT0050 replacing `<a>` with `<NuxtLink>` (file: captures/case-4-nuxt0050.png)

---

## 10. Numbers

<!-- Layout: stat-row -->

**Headline:** "Measured on npm and 38 real Nuxt 4 projects"

### 19,000

npm downloads per week, Nov 23 to 29, 2026

### 72,000

npm downloads per month, Oct 31 to Nov 29, 2026

### 273

rules available in the Nuxt catalog, v0.3.1, Dec 1, 2026

### 13 s

median run across 38 sampled Nuxt 4 projects, including six incomplete runs, Dec 1, 2026

---

## 11. Comparison

<!-- Layout: table -->

**Headline:** "Vite Doctor vs. CLAUDE.md and generic linters"

**Row:** Stack API rules
**With Vite Doctor:** Checks the code your agent wrote against your installed Nuxt, Vue, Vite, Nitro and H3 versions.
**Without:** Writing "use X, not Y" into `CLAUDE.md` or `AGENTS.md` and repeating it when the agent drifts.

**Row:** Framework and runtime bugs
**With Vite Doctor:** Resolves the `nuxt`, `nitropack` and `h3` runtime graph across app code, build config and server handlers.
**Without:** Generic linters check one file at a time and miss SSR hydration bugs, top-level `$fetch` double fetches and SPA reload links.

**Row:** Fixing findings
**With Vite Doctor:** Prints an agent report with remediation, docs and instructions for focused verification so your agent can edit the code and rerun.
**Without:** Generic linter output leaves you pasting errors into chat, editing diffs by hand or rolling back.

**Row:** Reviewing agent diffs
**With Vite Doctor:** `--changed` for findings tied to a diff, and `--max-warnings 0` for CI.
**Without:** Reading every agent diff line by line to catch wrong APIs before users hit them.

**Row:** Cost and setup
**With Vite Doctor:** Free and MIT. One command, no install, no config.
**Without:** Paid AI code reviewers billed per user per month, or maintaining custom lint rules yourself.

---

## 13. Pricing

<!-- Layout: single-card -->

**Headline:** "Free and MIT, with no paid tier"
**Subhead:** "Everything ships in one package. You don't need an account and there are no usage caps."

### Everything in Vite Doctor

**Price:** Free, MIT license

- Run `npx vite-doctor .` or `pnpm dlx vite-doctor .` with no install and no config
- Every Rule Pack: Nuxt, Vue, Vite, Nitro, H3, Pinia, TypeScript, MCP source, package and design-system checks
- Agent, text, JSON and SARIF output, plus `--changed` and `--max-warnings 0` CI gates
- Nuxt module `vite-doctor/nuxt`, Vite plugin `doctor()`, migration checks via `vite-doctor migrate` and custom extensions

**CTA Primary:** `Copy prompt` → copies a prompt for your coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns
**Next to the button:** "Nothing to buy. The prompt asks your agent to edit source."
**CTA Secondary:** `Get started` → Get started page for manual install

---

## 14. FAQ

<!-- Layout: accordion -->

**Headline:** "Questions developers ask before running it"

### Doesn't Nuxt 4.7 do this already?

Only part of it. Keep Nuxt 4.7's built-in checks on, since they are official and come with Nuxt, but they focus on templates and miss bugs across composables, SSR hydration, server routes and SPA links. Nuxt 4.7 missed all four real cases above.

### I already have ESLint. Why run this too?

Keep ESLint. Vite Doctor runs next to it and also finds what ESLint misses. Standard lint rules inspect one file at a time, while Vite Doctor resolves the `nuxt`, `nitropack` and `h3` versions you installed and checks app code, config and server handlers together. There's some overlap on basic Vue rules, but run both anyway.

### Claude and Codex handle Vue and Nuxt fine for me. Do I need this?

Most agent diffs compile and look right at a glance, which is why stack bugs pass review. All four bugs above came from public Nuxt 4 apps written with agents: hydration mismatches, double fetches on SSR pages and logo links that reload the entire SPA. You won't hit a bug on every PR, so the fastest test is to run one scan on your repo and judge the findings yourself.

### Will it change my code?

No, not on its own. Running `vite-doctor .` reads source and config files, never runs an install, and changes nothing unless you pass the fix flag. It only loads `doctor.config.ts` if you pass `--config`. With the fix flag, it applies safe fixes atomically and reports what's left to fix by hand. If you paste the prompt, your coding agent edits your working tree just like any other task.

### What doesn't Vite Doctor cover?

There are no Rule Packs for React, Svelte or Angular; Vite Doctor covers Vite, Vue, Nuxt, Nitro, H3, Pinia and TypeScript. It also reads source and config files only. It never connects to a running server, never executes your app and never replaces tests or a human reviewing product logic.

---

## 15. Final CTA

<!-- Layout: banner -->

**Headline:** "Leave the agent working. Merge what it ships."
**Body:** "Paste one prompt into Claude Code, Cursor or Codex. Your agent runs Vite Doctor, fixes what it reports and hands back a diff that uses the APIs you already installed."

**CTA Primary:** `Copy prompt` → copies a prompt for your coding agent that runs `npx vite-doctor .`, fixes what it reports and reruns
**Next to the button:** "Free, MIT, no install."
**CTA Secondary:** `Get started` → Get started page for manual install

> **Visual:** Clean diff-scoped summary after fixes (`vite-doctor . --since main`); not a clean bill for the full project (file: captures/clean-rerun.png)

---

## 16. Footer

**Body:** "Vite Doctor | Get started | Rule Packs | Diagnostics | CLI | GitHub | npm | MIT License"
