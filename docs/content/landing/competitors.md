# Competitor brief: Vite Doctor

Based on: homepages, docs and pricing pages of the tools below and the public posts in `research/icp.md`, read 2026-12-01 by two research agents. No review sites; few public reviews exist for this category.

## The alternatives

| Alternative                                 | Type                                                    | What customers say about it                                                          |
| ------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| @nuxt/eslint + eslint-plugin-vue            | Tool, free                                              | Already in most projects, warnings in the editor                                     |
| Oxlint                                      | Tool, free                                              | Fast; in Vue it only reads `<script>`                                                |
| Nuxt 4.7 template diagnostics + @nuxt/hints | Built in, free                                          | Official, sees the running app                                                       |
| CodeRabbit                                  | AI reviewer, 24–72 USD per user per month               | Reviews any logic in the PR                                                          |
| React Doctor                                | Tool, free, React only                                  | 15.2k GitHub stars, testimonials, a benchmark; sets what people expect from "Doctor" |
| Doing it themselves                         | Rules in AGENTS.md or CLAUDE.md, lints the agent writes | "even if you use CLAUDE.md" the agent repeats old APIs (HN)                          |
| Doing nothing                               | —                                                       | "Claude and Codex handle it just fine" (HN)                                          |

## Nuxt 4.7 template diagnostics

- **Promise:** official diagnostics for templates, shipped in [Nuxt 4.7.0](https://github.com/nuxt/nuxt/releases/tag/v4.7.0) on 2026-11-23
- **Their real strength:** built in, nothing to install

## React Doctor

- **Proof:** stars, testimonials and a benchmark
- **Their real strength:** owns the "Doctor for agent code" category in React

## CodeRabbit

- **Offer:** 24–72 USD per user per month ([pricing page](https://www.coderabbit.ai/pricing), recorded 2026-12-01)
- **Their real strength:** reviews any logic, not only framework rules

## Doing it themselves

- **What they do:** write framework rules into AGENTS.md or CLAUDE.md and repeat them to the agent
- **What it costs:** review time on every agent change (public quotes)
- **Why they stick with it:** it's free and already there

## Doing nothing

- **What it costs:** wrong-version code that looks plausible reaches review or production (public quotes)
- **Why they don't change:** some say the agent handles Vue fine (HN)

## What everyone already claims

- "Catch it before production" and "AI slop" (CodeRabbit, React Doctor, the current Vite Doctor headline)

## Gaps

| Gap                                                                   | Evidence                                        | Does the product close it?                                      |
| --------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------- |
| Checking agent code against the framework versions actually installed | none of the alternatives promise it (homepages) | yes: resolves nuxt → nitropack → h3 from the project            |
| A fix and a focused rerun for each finding                            | thin                                            | yes: agent report with remediation, docs URL and verify command |

## The sentence

> Better than writing Nuxt rules in AGENTS.md or CLAUDE.md, because Vite Doctor checks the code your agent actually wrote against the Nuxt, Nitro and H3 versions you have installed.

Sameness test: passed; no alternative makes this claim. Chosen by the founder on 2026-12-01.

Proof needed: real findings Nuxt 4.7 does not catch, from agent-written public projects, with before and after; a benchmark on public Nuxt repositories. No testimonials.
