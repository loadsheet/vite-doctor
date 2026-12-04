# Doctor

Doctor, published as `vite-doctor`, gives framework-aware diagnostics for Vue, Vite, Nitro, Nuxt, and H3 projects: what a generic linter can't see, reported in a form an agent can fix. Rule Packs live in `src/rule-packs/`, the shared engine in `src/core/`, and the docs site in `docs/`. Read `CONTEXT.md` for the vocabulary before you touch architecture, diagnosis, surface design, issue generation, or broad refactors.

Doctor is pre-1.0. Breaking changes are fine when they improve the developer experience; remove legacy paths and compatibility code instead of carrying them forward.

Most of Doctor's output is read by agents, not people. Here _developers_ are our users, who run Doctor in their projects, and _agents_ are the agents developers use to read Doctor reports and fix their code. That does not mean you.

## Rules

These are defaults. If you think one should be ignored, say so and get approval first.

- Know the framework better than the linter. Doctor's value is framework diagnosis, such as a Vite env variable that reaches the client bundle or a Nuxt auto-import that shadows another. Parse SFCs or collect Runtime Evidence from inside the developer's Vite or Nuxt process when that is what the real evidence needs. Doctor always needs the repository and never takes a URL; checking a running server is is-mcp-ok's job.
- Build primitives, not features: Rule Packs and Presets, Doctor Extensions, Project Inventory, Runtime Evidence, CLI and Plugin Surfaces, Diagnostic Codes and their docs, and structured reports. No dashboards; an agent can read the JSON.
- Shape the output, never the evidence. Format, order, and group reports for agents, but severity, location, confidence, and fix safety must be true. A false positive costs more than a missing Diagnostic, and partial evidence has to show in the report.
- Make the obvious surface work: if an agent would expect a report field, flag, or config option to behave a certain way, make that true. Plugin Surfaces are first-class and feed the same Doctor Run as the CLI Surface. Developers never need to know about internal packages, the Nuxt bridge, or extension plumbing.
- Keep the domain language of `CONTEXT.md`, and keep framework details behind it unless the framework boundary is the work. If a task contradicts `CONTEXT.md` or these rules, say so before you change the model.
- Executable config is a trust boundary. The CLI loads `doctor.config.*` only when asked; host configs are already trusted and pass Doctor config in memory.
- Treat a downstream workaround as a possible Doctor gap unless it is clearly app-specific.
- Prefer existing libraries, and inspectable artifacts (code, tests, reports, CLI output, manifests) over dashboards and hidden state.

## Easy to break

- New AST code imports node types and helpers from `src/core/ast.ts`: `Node`, `NodeOf`, `parentOf`, `setParent`, `unwrapExpression`, `staticString`, `patternNames`. Read and set the parent link through `parentOf` and `setParent`, never `__doctorParent`.
- `AnyNode` is declared once, in `src/core/rule-authoring.ts`, and is being removed directory by directory. A finished directory is listed in the typed-AST lint override in `vite.config.ts` and must stay clean. Don't declare another `type X = any`.
- `unwrapExpression(node, set)` strips only the wrappers in `set` (`TYPE_WRAPPERS`, `PARENS`, `CHAIN`, `AWAIT`, and their unions). Local variants that strip other sets still exist, and switching a Rule to another set changes what it reports.
- Before you write `unwrap*`, `memberName`, `propertyName`, `isRecord`, or `escapeRegExp`, check `src/core/ast.ts` and run `rg -n "export function <name>" src`. Shared Rule helpers are in `src/core/rule-authoring.ts`, value helpers (`isRecord`, `escapeRegExp`, `sha256`) in `src/core/internal/utils.ts`, and pack helpers in a pack's `rules/shared.ts` or beside the Rules that use them, such as Nitro's `nitro-handlers.ts`. Same-named AST helpers can see different wrappers.
- The `escapeRegExp` in `src/rule-packs/nuxt/module/nitro.ts` also escapes `-`. It is not the shared one.
- Other agents may work in parallel. Don't overwrite changes you didn't make.

## Quick checks

| Change                             | Command                                                   |
| ---------------------------------- | --------------------------------------------------------- |
| One Rule                           | `pnpm test <its test file>` and `vp lint <changed files>` |
| `src/core/`                        | `pnpm build`, `vp lint`, then `pnpm test`                 |
| Rule page sources in `docs/rules/` | `pnpm test docs/rules`                                    |
| Docs site content                  | `pnpm docs:build`                                         |
| Doctor on its own docs app         | `pnpm check:doctor`                                       |
| Packed CLI                         | `pnpm build && pnpm test:pack`                            |
| Everything before a PR             | `pnpm ready`                                              |

## Conventions

- Use `gh` for issues, PRs, releases, and workflow runs. Issues and PRDs live in this repository's GitHub Issues, with the triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`.
- Never comment on an issue or PR without explicit consent.
- The docs deploy through Cloudflare CI on push; `pnpm deploy` runs `wrangler` from the docs app. Never use `npx nuxthub`, which is deprecated.
- Prefer the Browser skill over agent-browser, Chromium, or Playwright for local web targets.
- Comments are rare and say why, never what.
- If a change contradicts a statement in `AGENTS.md` or `CONTEXT.md`, fix that statement in the same commit. Docs describe the current state.
