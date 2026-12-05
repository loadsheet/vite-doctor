# Doctor Perf Lab

A repeatable place to measure Doctor Runs before and after a change, and to prove a change keeps
Diagnostics identical.

The lab runs a built `dist/cli.mjs` against pinned public corpora:

| Corpus     | Project                                                             | Why                                      |
| ---------- | ------------------------------------------------------------------- | ---------------------------------------- |
| `small`    | [vitesse-lite](https://github.com/antfu-collective/vitesse-lite)    | Vite + Vue starter                       |
| `tailwind` | [nuxt-ui-templates/saas](https://github.com/nuxt-ui-templates/saas) | Nuxt + Tailwind, design-system Rule Pack |
| `medium`   | [npmx.dev](https://github.com/npmx-dev/npmx.dev)                    | Real Nuxt app, ~800 source files         |
| `large`    | [vitehub](https://github.com/vite-hub/vitehub)                      | Monorepo, ~1,500 source files            |

Corpora are cloned without `node_modules`, so Runtime Evidence that depends on installed packages
reports as unknown. That keeps runs deterministic; use `--corpus-path` to measure an installed local
project.

## Usage

```sh
pnpm build
pnpm perf prepare                     # clone corpora into .perf-lab/corpora
pnpm perf run --label base            # measure this build
# ...change code, pnpm build...
pnpm perf run --label head
pnpm perf compare base head           # markdown table, exits 1 if Diagnostics differ
pnpm perf report head                 # phases, Rule Pack totals, slowest 20 Rules
pnpm perf trace --corpus medium       # parse count and time per parser
```

To measure another checkout without copying the lab, pass its package root:
`node perf/lab.mjs run --doctor ../other-worktree --label other`.

Options:

- `--corpus small,medium` limits corpora.
- `--corpus-path name=/abs/path[:path/to/changed-file.ts]` measures a local project; when used
  without `--corpus`, local projects are selected instead of the pinned corpora.
- `--runs 3` sets samples per scenario. Results report the median.
- `--scenarios nocache,cold,warm,changed,profile,startup` limits scenarios.
- `PERF_LAB_DIR` moves corpora and results out of the repository, for sharing between worktrees.

## Precision gate

Every new Diagnostic Code passes `pnpm perf precision --code <CODE>` before it merges. The command
runs the built CLI on pinned corpora, checks the findings against labels you wrote, and exits 1 when
a labeled positive is missed or a labeled control is reported.

```sh
pnpm build
heavy pnpm perf precision --code VUE0036   # fetches the corpora on first use
```

The precision corpora are the entries marked `"precision": true` in `corpora.json`. Each is pinned
by SHA, shallow-fetched into `.perf-lab/corpora` (git-ignored) and never installed:

| Corpus           | Project                                                                           | SHA        |
| ---------------- | --------------------------------------------------------------------------------- | ---------- |
| `vitehub-before` | [vite-hub/vitehub](https://github.com/vite-hub/vitehub)                           | `6c91e3d3` |
| `vitehub`        | [vite-hub/vitehub](https://github.com/vite-hub/vitehub)                           | `777e8d7e` |
| `doctor`         | [words-with-agents/vite-doctor](https://github.com/words-with-agents/vite-doctor) | `418a57d3` |
| `loadsheet`      | [words-with-agents/loadsheet](https://github.com/words-with-agents/loadsheet)     | `56346571` |
| `glosslint`      | [words-with-agents/glosslint](https://github.com/words-with-agents/glosslint)     | `177156bd` |
| `calories`       | [vite-hub/calories](https://github.com/vite-hub/calories)                         | `a7db4e47` |
| `strata`         | [vite-hub/strata](https://github.com/vite-hub/strata)                             | `ad980b1c` |

The default gate skips opt-in corpora. `strata` requires Git credentials with access to
`vite-hub/strata`; run `pnpm perf precision --code <CODE> --corpus strata` to check it separately.
Only labels for selected corpora are checked, so put the default gate's labels in default corpora.

The invocation per corpus is `node dist/cli.mjs <corpus> --format json --no-cache --config
.perf-lab/precision/<CODE>.config.json --rules <rule>`. The command writes that config: `extends:
"strict"` plus the labeled Rule set to `warn`, so an opt-in Rule runs and the corpus's own
`doctor.config.json` stays out. Without `node_modules`, Runtime Evidence reports as unknown; label
only what the Rule can see without it.

It prints, per code:

- the observed finding count and coverage status for each corpus, with any reported evidence gaps;
- each labeled positive as `ok` or `MISSED`, and each labeled control as `ok` or `REPORTED`;
- every finding when there are fewer than 20, otherwise a seeded sample of 20 (`--seed` changes it,
  `--corpus a,b` limits the corpora).

Unknown or empty corpus selectors fail instead of silently narrowing the gate. If coverage is
incomplete, the label verdict only reflects the available evidence: a label pass still exits 0,
but zero observed findings do not establish that the corpus is clean.

### Add labels for a new code

Write `perf/labels/<CODE>.json` in the same PR as the Rule:

```json
{
  "code": "VUE0036",
  "rule": "vue/component/max-props",
  "positives": [
    {
      "corpus": "vitehub",
      "file": "packages/x/App.vue",
      "line": 12,
      "note": "why this is a real hit"
    }
  ],
  "controls": [
    { "corpus": "doctor", "file": "docs/app/components/Y.vue", "note": "why this is not a hit" }
  ]
}
```

- `rule` is the Rule id from the Rule Pack's `diagnostics.ts`.
- A positive needs `corpus`, `file` and `line`, where `line` is the line of the finding's range. The
  lab reports a positive as missed unless a finding of the code sits on that file and line.
- A control needs `corpus` and `file`. Add `line` to guard one spot; leave it out to say the whole
  file must stay clean. A control is code that looks like the bug but is correct: the near misses
  you built the Rule's guards for.
- Find candidates by running the command with an empty label list: it prints every finding (or 20),
  and you read each one in its corpus at the pinned SHA. Label by reading the source, never by
  copying the output. A finding you cannot classify is a reason to tighten the Rule.
- Aim for at least two positives and three controls from different corpora. A code with no hit on
  any corpus has nothing to label; report the zero count in the PR instead.
- One reported control, or one finding you read and judge wrong, means fix the Rule or demote the
  code before merge. Paste the command's output in the PR body.

Labels hold lines, so they only stay true because the corpora are pinned. Moving a pin means
relabeling.

## Scenarios

- `nocache`: full Doctor Run with `--no-cache`.
- `cold`: cache cleared, then a cached run.
- `warm`: a second cached run after a priming run.
- `changed`: appends one line to the corpus `changeFile` and runs `--changed`.
- `profile`: `--profile`, recording phases and per-Rule time (`ruleTimings`).
- `startup`: `vite-doctor --version` and importing `vite-doctor/plugin`.

Each sample records wall time, CPU time, and peak RSS (via `probe.mjs`), plus a digest of the
normalized Diagnostics: code, Rule, file, range, fingerprint, severity, and suppression state.
`compare` treats a digest change as a failure and prints the added and removed Diagnostics.

Runs take a lock in the lab directory, so concurrent agents queue instead of skewing each other's
timings or editing the same corpus files.
