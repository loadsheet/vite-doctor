# Current page: homepage

- **URL:** https://vite-doctor.onmax.me
- **Captured:** 2026-12-01
- **Title tag:** Catch the AI slop your agents ship.
- **Meta description:** Doctor scans your project before review and flags framework bugs agents often miss.

## Nav

Doctor, CLI, Nuxt, Vue, Vite, Nitro

## 1. Hero

Catch the AI slop your agents ship.

Doctor scans your project before review and flags framework bugs agents often miss. For Nuxt, Vue, Vite, and Nitro, in the terminal, in CI, and in your agent's loop.

- **CTA:** "Get started" → /cli
- **Secondary:** "View on GitHub" → https://github.com/words-with-agents/vite-doctor
- **Visual:** a terminal with four tabs (CLI, Agents, Vite plugin, Nuxt 5). CLI: `pnpm dlx vite-doctor .` detects "Nuxt 4.5.2 + Vue 3.5.35", "Runtime: nuxt@4.5.2 → nitropack@2.13.4 → h3@1.15.11", and shows NUXT0029 ("window is browser-only and this file can run during SSR.") and NUXT0054 ("runtimeConfig.public.apiSecret looks sensitive and will be exposed to the client.") with fixes, then "✖ 19 errors ⚠ 22 warnings 2 safe fixes · 23 files". Agents: `--format agent` JSON excerpt, with the note "Coding agents get this report automatically. The sample is a shortened visual excerpt, not a complete report contract." Vite plugin: `doctor({ run: "build", mode: "error", maxWarnings: 0 })` stopping `vite build` on VITE0005. Nuxt 5: `migrate . --to nuxt@5` split into "Fix now on the installed runtime" and "Land with the upgrade".

## 2. Surfaces

// Surfaces //

One Doctor Run, every place you work

The CLI, the Nuxt module, the Vite plugin, and your agent share one Doctor Run, so they report the same Diagnostics.

### CLI

`vite-doctor .` reports each finding with its file, range, Diagnostic Code, and fix. Text, agent, JSON, and SARIF output.

### Nuxt module

`nuxt doctor` runs with the Project Inventory the module writes, following Nuxt to the Nitro and H3 it actually loads.

### Vite plugin

`doctor()` in vite.config.ts runs on build, dev, or both, and can fail the build on errors.

### Agents

Coding agents get a compact report with remediation, docs links, and verify commands. The skill tells them when to run it.

### Migrations

`migrate --to nuxt@5` separates what you can fix today from what has to land with the upgrade.

### Extensions

Vite plugins and Nuxt modules ship their own Rules through api.doctor. Project Rules go in extensions.

## 3. Rule Packs

// Rule Packs //

Rules that read like the framework wrote them

Every Diagnostic Code starts with its framework prefix. Open the framework page, then the rule page for the code you are fixing.

- **CTA:** "NUXT0032 Open a diagnostic page"
- Items: Nuxt NUXT, Vue VUE, Vite VITE, Nitro NITRO, Pinia PINIA, TypeScript TS, Comark UI "Comark Markdown and Comark UI blocks, through the comark-linter extension" COMARK

## 4. Quick start

// Quick start //

No config to start

Run Doctor in the root of a project. It finds the frameworks from your dependencies and turns on their Rule Packs. Read the CLI guide.

Tabs: For humans, For agents

1. Run it in the project root. Doctor reads your dependencies, picks the Rule Packs, and resolves the runtime your framework loads.
2. Apply the safe fixes. Doctor applies safe fixes atomically, runs again, and reports what is left to fix by hand.
3. Fail CI on new findings. Check only the lines a pull request changed, and exit with 1 on errors or any warning.

Package manager tabs: pnpm, npm, bun, yarn. `pnpm dlx vite-doctor .`

→ Install dependencies first; Doctor never runs an install.
→ Nuxt projects can also run nuxt doctor through the module.

## 5. Nuxt Skill Hub (cross-sell)

Nuxt Skill Hub

Teach your agent the Nuxt way before it writes code

Nuxt Skill Hub gives your agent Nuxt best practices, module APIs, and guidance generated from your stack. Doctor checks what it ships. Install the skill, or add the module to keep it in sync with your modules.

- Nuxt Skill: `npx skills add https://nuxt-skill.onmax.me/`
- Nuxt Skill Hub module: `npx nuxi module add nuxt-skill-hub`
- **CTA:** "Open Nuxt Skill Hub" → https://nuxt-skill.onmax.me

## Footer

nuxt-skill-hub, "Doctor diagnostics for framework code.", X, GitHub, Nuxt Skill Hub
