# Homepage captures

Real output of `vite-doctor@0.3.1`, taken 2026-12-01 on Slimbook. Each `.png` is a plain terminal render of the `.txt` beside it; the design step restyles them from the `.txt`, it doesn't retype them.

Edits made to the output:

- The project path is `~/app` and the package name is `app`, so no capture names a repo.
- `npm warn` lines from the repo's `.npmrc` and the shared-lock (`heavy`) lines are removed.
- `agent-report` is a selected excerpt, not the full JSON schema; it omits fields such as `commandArgs` and each group’s `rule`. For focused verification, use `commandArgs.verify` from the full report and substitute the group’s `rule` for `<rule>`. For example, `npx vite-doctor . --since <ref> --rules nuxt/fetch/no-raw-fetch-in-setup --format agent`, using the same baseline as the original run.
- `agent-fix` and `agent-rerun` summarize Claude Code's stream: each tool call, the result's status and the agent's last message, word for word.

## Two kinds of capture

- **Real case** (`hero-nuxt0026`, `framework-detection`, `case-*`): the four bugs in `proof/proof.md`, on the repo at the benchmark commit. The hero run limits the scan to the rule (`--rules nuxt/fetch/no-raw-fetch-in-setup`) and its header says so. The `case-*` before lines are the repo's code; the after lines apply Doctor's fix by hand. `case-4` changes the logo's `alt` text, which named the app.
- **Demo** (`since-origin-main`, `agent-report`, `agent-fix`, `agent-rerun`, `ci-fail`, `ci-pass`, `clean-rerun`): the case 3 repo with one new page on a branch, `app/pages/[chain]/drops/featured.vue`, written for the demo with a top-level `$fetch` and an `<a href="/">`. Claude Code (Sonnet, headless, `claude -p`) got only the prompt in `agent-prompt.txt` and fixed both in 7 turns, 28 s. Not proof that an agent wrote those two lines; proof of what Doctor and the agent do with them.

## Which visual uses which capture

| Section                | Visual                                  | File                                          |
| ---------------------- | --------------------------------------- | --------------------------------------------- |
| 2 Hero                 | NUXT0026 CLI text + separate diff       | `hero-nuxt0026.png`                           |
| 5 Solution             | Agent fixing a NUXT0026 report          | `agent-fix.png`                               |
| 6 How it works, step 1 | Copy prompt / Terminal widget           | none: drawn at the design step                |
| 6 How it works, step 2 | Agent applying a fix and rerunning      | `agent-rerun.png`                             |
| 6 How it works, step 3 | Diff-scoped CI step passing             | `ci-pass.png`                                 |
| 8 Rule Packs           | Nuxt catalog (273 available rules)      | `rule-packs.png`                              |
| 8 Framework detection  | Installed Nuxt, Nitro and H3 versions   | `framework-detection.png`                     |
| 8 Agent report         | `--format agent` report                 | `agent-report.png`                            |
| 8 Changed lines only   | `--since` output                        | `since-origin-main.png`                       |
| 8 CI gate              | Diff-scoped CI failing on NUXT0026      | `ci-fail.png`                                 |
| 9 Showcase             | Cases 1–4                               | `case-1-nuxt0085.png` … `case-4-nuxt0050.png` |
| 15 Final CTA           | Clean diff-scoped summary after the fix | `clean-rerun.png`                             |

## Retake before launch

Retake them all on the release with the precision fixes, so the version and the output match what a visitor installs. The commands are in each `.txt` header. The CI and clean-rerun captures are diff-scoped demos against local `main`, not full-project results. For the hero and case 3, replace the draft diff with the [route-keyed example](../../../proof/benchmark/api-check.md#page-candidates) before reuse.
