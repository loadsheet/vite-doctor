# Ideal Customer Profile: Vite Doctor

Based on: public posts on Hacker News, Reddit (r/Nuxt, r/vuejs, r/ExperiencedDevs) and GitHub issues (nuxt/nuxt, nuxt/ui), read 2026-12-01 by two research agents. No survey and no analytics yet. About 27 public repositories use vite-doctor, about 6 of them not the author's (GitHub code search). Decisions confirmed by the founder on 2026-12-01.

## Primary ICP

|                     |                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Who**             | A developer who works with AI agents (Claude Code, Cursor, Codex) and lets them write most of the code, in a Vite, Vue or Nuxt project                                 |
| **Situation**       | Alone or in a small team; the agent opens changes faster than anyone can review them (public quotes)                                                                   |
| **Main pains**      | The agent uses APIs from an older framework version; it ignores what AGENTS.md or CLAUDE.md says; the wrong code looks plausible in review (public quotes)             |
| **Trigger moments** | Moving to agent-driven development and leaving the agent to work alone; then a major upgrade (Nuxt 5, Nitro 3, H3 2) or setting up quality gates (founder, 2026-12-01) |
| **How they decide** | Fast and alone: run it once, see a real finding, keep it if the findings are right. Free, no config, few false positives, works next to ESLint (assumption)            |

## Segments

### Agent-driven builders

- **Who:** developers who let the agent work alone on a Vue or Nuxt app (founder: the main group)
- **Trigger:** they hand more work to the agent and stop reading every line
- **Main pain:** they can't tell which plausible-looking code is wrong for their installed versions
- **Where they come from:** posts on X and the Nuxt community, the README (assumption)

### Upgraders

- **Who:** teams moving to Nuxt 5, Nitro 3 or H3 2 with agent help (assumption on size)
- **Trigger:** the upgrade
- **Main pain:** the agent mixes old and new APIs during the migration
- **Where they come from:** search and migration guides (assumption)

## SPICED

### Situation

- Nuxt 4 or Vue project where the agent writes most of the code (public quotes)

### Pain

- The agent writes the old API: "Claude keeps wanting to use v3 semantics, and you have to keep repeating the known differences, even if you use CLAUDE.md." (HN)
- It invents options: "it constantly hallucinates options that do not exist." (r/Nuxt)
- Review misses it: "the AI generated code looks good and plausible" (r/ExperiencedDevs)

### Impact

- Every agent change gets checked by hand, fixed or rolled back (HN)
- Wrong code passes review because it looks right (r/ExperiencedDevs)

### Critical Event

- Moving to agent-driven development and leaving the agent alone (founder)
- A major upgrade: Nuxt 5, Nitro 3, H3 2 (public quotes, assumption on weight)
- Setting up a starter or quality gates (two public starters use it)

### Decision

- **How they decide:** run one command or paste one prompt, read the findings, add it to the agent loop or CI if they are right (assumption)
- **What they decide on:** free, no config, few false positives, does not fight ESLint (assumption)

## Objections

| Objection                                                          | What answers it                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| "we use Vue at work and Claude and Codex handle it just fine" (HN) | A real finding from a real agent-written project, with before and after      |
| "Doesn't Nuxt 4.7 do this already?" (assumption)                   | Findings Nuxt's template diagnostics don't catch                             |
| "I already have ESLint" (assumption)                               | Doctor reads the installed runtime versions across the project, not one file |

## Fit signals

| Good fit                             | Poor fit                                       |
| ------------------------------------ | ---------------------------------------------- |
| Vite, Vue, Nuxt, Nitro or H3 project | React, Svelte or Angular (no Rule Packs)       |
| Agent writes most of the code        | Hand-written code with strict review           |
| Upgrading a major version            | Wants a general AI code reviewer for any logic |

## In their words

### Pain

> "Claude keeps wanting to use v3 semantics, and you have to keep repeating the known differences, even if you use CLAUDE.md." (developer, [Hacker News](https://news.ycombinator.com/item?id=44881469))

> "The outdated training data is extremely annoying when working with Nuxt 4+." (developer, HN)

> "it constantly hallucinates options that do not exist." (developer, r/Nuxt)

> "AI coding tools frequently provide outdated or incorrect usage for Nuxt UI components, props, slots, tokens, and composables." (issue author, [nuxt/ui#4841](https://github.com/nuxt/ui/issues/4841))

> "AI agents are pretty bad about setting up nuxt content from scratch in an existing project." (issue author, nuxt/nuxt)

> "claude keeps defaulting to withDefaults even after i explicitly tell it to use the 3.5 destructure syntax." (developer, r/vuejs)

> "everything has to be checked manually and often fixed or rolled back to try again." (developer, HN)

> "I find it very easy for me to miss issues during such PR reviews, because the AI generated code looks good and plausible" (developer, r/ExperiencedDevs)

### Trigger moments

No customer quotes yet.

### What changed

No customer quotes yet.

### Why they chose us

No customer quotes yet. The founder decided not to ask users for quotes (2026-12-01); proof comes from a benchmark and real findings.
