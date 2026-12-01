# Brand story: Vite Doctor

Based on: `product.md`, `features.md`, `pages/homepage/brief.md`, `research/icp.md`, `competitors.md`, `proof/proof.md`, and the founder's picks P1–P7 on the steps 4–6 review (2026-12-01). No customer quotes on what changed after using it, so the win comes from the founder and from the pain quotes.

## One-liner

> Coding agents solve things the generic way: `navigator.clipboard` instead of `useClipboard`, `$fetch` instead of `useFetch`, `<a>` instead of `<NuxtLink>`. Vite Doctor knows the Nuxt, Vue and Nitro APIs you have installed and points the agent to them, so you stop repeating yourself and merge what it ships.

## Character

- **Wants:** to leave the agent working alone and trust what it hands back (founder, P4; ICP: Trigger moments)
- **Motive:** to get more done in the same hours; saving review time only justifies it (founder, P4)
- **Who they become:** the developer whose agent ships code that looks like the team wrote it, in the team's stack (grew from "everything has to be checked manually", HN; confirm with the founder)
- **The win:**
  - They give the agent a task, go do something else, and come back to a change they can merge without reading every line (founder, P4)
  - Their `CLAUDE.md` stops growing with "use X, not Y" (grew from the HN quote under Internal)
  - Review goes to what the change does, not to which API it called (grew from "the AI generated code looks good and plausible", r/ExperiencedDevs)

## Problem

- **Villain:** the agent solves things with what it knows in general (`navigator.clipboard`, `$fetch`, `<a>`, `process.env`, `readBody`) instead of the Nuxt, VueUse, Nitro or H3 piece already installed, or uses that piece without the option the app needs (founder, P5; traced from ICP: Pain and proof.md: number 5, cases 3–4)
- **External:** code that runs but isn't the stack's way, and now and then a bug users see: a hydration mismatch, a page that fetches twice, a link that reloads the whole app (proof.md: cases 1–4; number 5: 10 of 19 VueUse apps)
- **Internal:** tired of repeating it: "Claude keeps wanting to use v3 semantics, and you have to keep repeating the known differences, even if you use CLAUDE.md." (developer, HN) Weak: one quote, and it is about versions, not the generic API
- **Philosophical:** you shouldn't have to tell your agent which API your stack uses on every change, or review it line by line (agreed with the founder, P5)

## Guide

- **Empathy:** "We let agents write most of our Nuxt code too, and got tired of fixing the same `<a>` and `$fetch` by hand." Weak: (founder) wording, confirm
- **Authority:**
  - Found bugs in real agent-written Nuxt 4 apps that Nuxt 4.7 and `@nuxt/eslint` miss (proof.md: claim 1)
  - One command, free, no config, 13 s median on a real project (proof.md: claim 3)
  - Each finding comes with a fix and a docs link (proof.md: claim 4)
  - 19,000 npm downloads a week (proof.md: claim 5)

## Plan

1. Copy the prompt into your agent
2. The agent runs Vite Doctor, fixes what it reports and runs it again
3. Keep it in the agent's loop or in CI, so every change gets the same check

**Promises:**

| Objection                              | Promise                                                        | Source                                        |
| -------------------------------------- | -------------------------------------------------------------- | --------------------------------------------- |
| "Doesn't Nuxt 4.7 do this already?"    | It finds bugs that Nuxt 4.7's diagnostics miss                 | proof.md: claim 1                             |
| "I already have ESLint"                | It runs next to ESLint and also finds what ESLint misses       | proof.md: claims 1, 6 (6 is weak: say "also") |
| "Claude and Codex handle it just fine" | Real cases from agent-written apps, with code before and after | proof.md: cases 3–4                           |
| "Another tool to set up"               | Free and MIT, one command, no install and no config            | product.md: Offer                             |
| "Will it touch my code?"               | It reads code and changes nothing unless you pass the fix flag | product.md: Offer                             |

## Calls to action

- **Direct:** "Copy prompt" → the prompt runs `npx vite-doctor .`, fixes what it reports and reruns (page brief)
- **Transitional:** none yet. "Get started" and the Terminal tab are the same step for people who install by hand. Suggestion: a link to one real finding's diagnostics page, for people not ready to run it

## Failure

- They keep repeating the same "use X, not Y" to the agent on every change (ICP: Pain, HN)
- They check every agent change by hand, and fix or roll back (ICP: Impact, HN)
- Plausible code passes review and reaches users as a hydration error or a double fetch (ICP: Impact, r/ExperiencedDevs; proof.md: cases 1–3)
- They stop leaving the agent alone, and the speed they wanted is gone (founder, P4)

## Success

- They hand the agent a task and do something else while it works (founder, P4)
- The change comes back in the stack's own APIs (founder, P5)
- They merge without reading every line (founder, P4)
- Their agent instructions stay short, because they stop listing APIs (grew from the HN quote)
- Review goes to logic and product, not to `<a>` versus `<NuxtLink>` (grew from r/ExperiencedDevs)
- They ship more in the same week (founder, P4: motive)

## Transformation

|                         | From                                        | To                                                                  |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------- |
| **Who they are**        | The reviewer of everything the agent writes | The developer who leaves the agent working and merges what it ships |
| **Have**                | A growing `CLAUDE.md` of "use X, not Y"     | Changes in the stack's own APIs                                     |
| **Feel**                | Tired of repeating themselves               | Calm about what the agent hands back                                |
| **Average day**         | Reading agent diffs line by line            | Giving tasks and reviewing what they do                             |
| **How others see them** | Slowed down by their own agent              | Ships a lot, and it reads like the team wrote it                    |

## Segments

| Segment                          | Trigger                                                      | Want                                          | Problem they feel most                    |
| -------------------------------- | ------------------------------------------------------------ | --------------------------------------------- | ----------------------------------------- |
| Agent-driven builders (homepage) | They hand more work to the agent and stop reading every line | Leave the agent alone and merge what it ships | Plausible code that isn't the stack's way |
| Upgraders (not the homepage)     | Nuxt 5, Nitro 3 or H3 2                                      | Upgrade without the agent mixing APIs         | Old and new APIs in the same change       |

## Messaging pillars

| Pillar                                | Feature                         | Serves                      | Proof                       | Answers                                                      |
| ------------------------------------- | ------------------------------- | --------------------------- | --------------------------- | ------------------------------------------------------------ |
| Your stack's way, not the generic way | Rule Packs, framework detection | Villain                     | proof.md: claim 1 (1b weak) | "Claude and Codex handle it just fine"                       |
| What Nuxt and ESLint don't see        | Rule Packs                      | External problem            | proof.md: claims 1, 6       | "Doesn't Nuxt 4.7 do this already?", "I already have ESLint" |
| One prompt, nothing to set up         | One-command run, agent report   | Want: leave the agent alone | proof.md: claim 3           | "Another tool to set up"                                     |
| The agent fixes it itself             | Agent report, safe fixes        | Want: merge what it ships   | proof.md: claim 4           | "Will it touch my code?"                                     |

## Voice

- **Tone:** direct, technical, calm
- **Words to use:** your stack (founder, P5), the agent (ICP), installed (competitors.md: The sentence), merge (founder, P4), repeat (HN quote), the real API names: `useClipboard`, `useFetch`, `<NuxtLink>` (founder, P5)
- **Words to avoid:** old or outdated APIs (no case in the benchmark; founder: "it's not that they're old"), few false positives (cut in proof.md), users for downloads (part is CI), AI-powered (says nothing), catches every bug (no proof)
- **Headline patterns:**
  1. Generic API instead of the stack's: "`navigator.clipboard` instead of `useClipboard`."
  2. Stop the repeated pain: "Stop telling your agent which API to use."
  3. The win in two beats: "Leave the agent working. Merge what it ships."

## Gaps

- Claim 1b is weak: there is no Doctor rule for the clipboard example yet. The precision thread adds it; until then the page shows the clipboard as the problem, not as a finding.
- The internal problem rests on one quote about versions. More quotes about the generic API (VueUse, `$fetch`) would make it stronger.
- Who they become and the empathy line come from the founder, not from customers. The founder approved the story on 2026-12-01 without changing them.
- No testimonials, by choice. Cases 1–4 carry the proof.
- The page launches after the false-positive fixes ship (proof.md: Missing), so a first run doesn't show dozens of wrong errors.
