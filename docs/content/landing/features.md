# Features: Vite Doctor

Based on: `README.md`, `package.json` (v0.3.1 exports and bins), `docs/content/*.md`, the live home at https://vite-doctor.onmax.me (read 2026-12-01). Exact rule counts per pack not checked yet (lp-proof counts them from the rule catalog).

| Feature                   | What it does                                                                                                                                                                     | Plan            | Status | Source                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------ | ------------------------------------------------------------ |
| One-command run           | `pnpm dlx vite-doctor .` in the project root reads app code, build config, project metadata and server handlers; no config file, no install of its own.                          | all (free, MIT) | live   | README "Usage"                                               |
| Framework detection       | Activates Rule Packs from the project's dependencies and resolves the runtime graph Nuxt actually loads (nuxt → nitropack → h3), so diagnostics match installed versions.        | all             | live   | README "Usage", home hero                                    |
| Rule Packs                | Nuxt, Vue, Vite, Nitro, H3, Pinia, TypeScript, MCP source rules, package and design-system checks; each Diagnostic Code carries its framework prefix (NUXT0029, VUE…, VITE0005). | all             | live   | `package.json` exports, home "Rule Packs"                    |
| Rule and diagnostic pages | Every rule and every Diagnostic Code has a docs page with why, fix and source.                                                                                                   | all             | live   | `docs/app/pages/diagnostics/[code].vue`, `[framework]/rules` |
| Agent report              | Non-interactive runs inside a coding agent return a compact report with remediation, docs URLs and verify commands (`--format agent`); detected via Vercel's agent catalog.      | all             | live   | README "Usage"                                               |
| Output formats            | text, agent, JSON and SARIF.                                                                                                                                                     | all             | live   | README "Usage"                                               |
| Changed lines only        | `--changed` / `--since origin/main` report only diagnostics on changed lines, same as a full run filtered.                                                                       | all             | live   | README "Usage"                                               |
| Safe fixes                | Applies safe fixes atomically, reruns, reports what's left to fix by hand.                                                                                                       | all             | live   | home "Quick start"                                           |
| CI gate                   | `vite-doctor . --max-warnings 0` as a package script; exits 1 on errors or any warning.                                                                                          | all             | live   | README "Usage", home "Quick start"                           |
| Nuxt module               | `vite-doctor/nuxt` + `nuxt doctor`, runs with the Project Inventory the module writes.                                                                                           | all             | live   | README, home "Surfaces"                                      |
| Vite plugin               | `doctor()` in vite.config runs on build, dev or both and can fail the build. Covers Vite, Vue and Nitro.                                                                         | all             | live   | README "Configuration"                                       |
| Migration check           | `vite-doctor migrate . --to nuxt@5 / nitro@3 / h3@2` stages what to fix now vs. what lands with the upgrade; never rewrites code.                                                | all             | live   | README "Usage"                                               |
| Strict mode               | `--strict` runs each pack's strict preset (noisier, opinionated, migration-oriented rules).                                                                                      | all             | live   | README "Strict mode"                                         |
| Config                    | Optional `doctor.config.json`, a literal `doctor` key in vite.config, or `doctor.config.ts` via `--config`; rules, per-path overrides, suppressions, globs, presets.             | all             | live   | README "Configuration"                                       |
| Extensions                | Vite plugins and Nuxt modules ship their own Rules (`vite-doctor/extension`, `api.doctor`, `doctor:extendExtensions`); `vite-doctor/testkit` for rule tests.                     | all             | live   | README "Doctor extensions"                                   |

## Integrations

- Vite+ (`vp run check:doctor` task) (README)
- comark-linter: a published Doctor extension for Comark Markdown (README)
- loadsheet: took over running MCP servers (`npx loadsheet mcp <url>`) (README "Running MCP servers moved to loadsheet")

## Removed (decided 2026-12-01)

- Agent skill (`docs/skills/doctor`) and the Nuxt Skill Hub cross-sell. A copyable prompt replaces the skill.

## Limits

- Reads source and config only; never connects to a running server and never runs an install (README, home Quick start).
- Executable config (`doctor.config.ts`) loads only with `--config`, because loading it runs project code (README).
- React, Svelte, Angular: no Rule Packs (package exports).
