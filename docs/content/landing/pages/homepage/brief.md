# Page brief: homepage

- **Status:** live
- **Live URL:** https://vite-doctor.onmax.me
- **Baseline conversion rate:** unknown, record before the new version ships

## Offer

- **What they get:** the whole tool: the CLI, every Rule Pack, the Nuxt module, the Vite plugin, agent and SARIF output. Open source (MIT).
- **Price:** free
- **Trial / free tier:** everything is free; one command runs it with no install and no config
- **Guarantee / risk reversal:** nothing to buy; it reads code and never changes it unless you pass the fix flag

## Goal

- **Main action:** copy a prompt and paste it into the coding agent, button "Copy prompt" → the prompt runs `npx vite-doctor .`, fixes what it reports and reruns. A "Terminal" tab in the same box shows `pnpm dlx vite-doctor .` with pnpm, npm, bun and yarn.
- **Secondary link:** Get started, the page for people who install it by hand
- **Lead:** story-led (picked 2026-12-01 from the two openings)
- **Added sections:** none (checked 2026-12-01: React Doctor, Oxlint, CodeRabbit, Knip, Biome; only sponsors or contributors recur, and Vite Doctor has neither)
- **Primary keyword:** none. SEO skipped for the homepage: almost no searches, 0 Search Console impressions (decided 2026-12-01)
- **Traffic source:** social or content (posts on X, the Nuxt community, the GitHub README and npm). Second flow: `/diagnostics/<CODE>` pages that agent reports link to. (assumption: no analytics yet)
  - **Visitors know:** problem-aware. They have seen an agent write `navigator.clipboard`, `$fetch` or `<a>` where their stack already has `useClipboard`, `useFetch` or `<NuxtLink>`.
- **For:** developers who work with AI agents (Claude Code, Cursor, Codex) and let them write most of the code, in Vite, Vue or Nuxt projects

### What this means for the page

- The main action is a prompt, so the first screen speaks to someone who works through an agent, not someone who types install commands.
- People who install by hand get a Terminal tab and the Get started link; they never have to read `/cli` reference first.
- Problem-aware visitors: name the problem first (the agent solves things the generic way, such as `navigator.clipboard` or `$fetch`, instead of the API the stack already has, and AGENTS.md or CLAUDE.md doesn't stop it), then show one real finding. (Changed 2026-12-01 with the story: the problem is the wrong API for the stack, not an old version.)
- Vite, Vue and Nuxt say where it works, under the headline; the headline is about the agent.
- Nuxt 4.7 ships its own template diagnostics: the page answers "doesn't Nuxt do this already?".
- Measure prompt copies and command copies before the new page ships, so there is a baseline.
