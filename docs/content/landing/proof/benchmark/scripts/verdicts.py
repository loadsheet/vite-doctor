"""Hand verdicts for the 50 sampled findings (results/sample.json), written 2026-12-01 after reading the code.
python3 -I scripts/verdicts.py <benchmark dir> -> results/sample-verdicts.tsv, prints the markdown table and the rates.
kind: style = design/convention rule, no runtime effect claimed; code = claims a runtime, type, security or portability problem."""
import hashlib, json, os, sys, math
from pathlib import Path
B = sys.argv[1]
V = {
 1: ('TP', 'style', '`text-[10px]` is off the type scale, as claimed.'),
 2: ('TP', 'style', 'Raw palette `text-gray-900`, as claimed.'),
 3: ('TP', 'style', 'Inline color, as claimed.'),
 4: ('unsure', 'code', '`useLocalStorage` without `initOnMounted`, but nothing calls this composable (dead code), so no effect today.'),
 5: ('TP', 'style', '`mt-[3px]` is off-scale.'),
 6: ('TP', 'style', 'Button has no `type`; it is not inside a form, so no behaviour change.'),
 7: ('TP', 'style', 'Raw `zinc` palette.'),
 8: ('TP', 'style', 'Raw `zinc` palette.'),
 9: ('FP', 'style', '`text-[var(--ui-text-muted)]` references a Nuxt UI theme token; it is not off-theme.'),
 10: ('TP', 'style', '`tracking-[0.2em]` is an arbitrary value.'),
 11: ('TP', 'style', 'Button has no `type`; not in a form.'),
 12: ('TP', 'style', 'Hard-coded `fill="#18181b"`.'),
 13: ('FP', 'code', 'The interval is cleared: `stopWatching()` runs in `onBeforeUnmount` (line 191-194).'),
 14: ('FP', 'style', '`color: var(--ink-muted)` is a theme variable, so it does follow the theme.'),
 15: ('TP', 'style', 'Raw `zinc` palette.'),
 16: ('TP', 'style', 'Raw palette; the message\'s "stays the same in dark mode" is wrong because a `dark:` variant is set.'),
 17: ('FP', 'style', 'Positioning style of a virtual list (`left: 0` beside a computed transform), not a themable value.'),
 18: ('TP', 'style', '`text-[0.65rem]` is off-scale.'),
 19: ('TP', 'style', 'Raw palette `text-gray-600`.'),
 20: ('TP', 'code', '`as unknown as [string, ...string[]]` double cast, as claimed (common zod enum workaround, no runtime bug).'),
 21: ('TP', 'style', '`../../` import where an alias exists.'),
 22: ('TP', 'style', 'Raw `zinc` palette.'),
 23: ('TP', 'style', 'Button has no `type`; not in a form.'),
 24: ('TP', 'style', 'Inline styles, pasted from a Brevo form embed.'),
 25: ('FP', 'style', '`backgroundColor: var(--status-…)` is a theme variable.'),
 26: ('TP', 'code', '`process.env` read in Nitro code instead of runtime config; works on Node, not portable. No bug today.'),
 27: ('TP', 'style', 'Button has no `type`; not in a form.'),
 28: ('TP', 'style', '`h-[320px]` arbitrary value.'),
 29: ('TP', 'style', 'Raw `green-400`.'),
 30: ('TP', 'style', '`left-[50%]` in a vendored shadcn-vue component.'),
 31: ('FP', 'code', 'Imported `utils/admin-validation.ts` is pure zod; nothing app-only, it works in Nitro.'),
 32: ('FP', 'code', 'Imported `app/utils/mediaMeta.ts` is a pure function.'),
 33: ('FP', 'code', '`navigator` is read only inside `import.meta.browser ? … : false`.'),
 34: ('FP', 'code', 'Imported `utils/username.ts` holds constants and a pure function.'),
 35: ('FP', 'code', 'Vitest browser setup file, never part of the app bundle (and the app sets `ssr: false`).'),
 36: ('unsure', 'code', '`host` is a state handle from `useRunHost()` passed as a prop on purpose; writing through it is the design.'),
 37: ('FP', 'code', 'Imported `utils/auth-redirect.ts` is pure string logic.'),
 38: ('FP', 'code', 'Same pure `utils/auth-redirect.ts`.'),
 39: ('FP', 'code', 'The app sets `ssr: false` (nuxt.config.ts:80); this code never runs on a server.'),
 40: ('FP', 'code', 'Banner HTML comes from the Directus CMS through the app\'s own cached `/api/banner`; editors control it, not visitors.'),
 41: ('TP', 'code', '`v-model="synonym[1]"` writes into the parent\'s array through a prop. ESLint `vue/no-mutating-props` flags it too.'),
 42: ('FP', 'code', 'Imported `app/utils/contentSignals.ts` has no imports and no app-only API.'),
 43: ('TP', 'code', 'File is only `// TODO: implement this`; the route exists and answers 500 (h3 "Invalid lazy handler result").'),
 44: ('FP', 'code', 'Imported module holds constants; the server uses only `ASSETS_BUCKET`.'),
 45: ('FP', 'code', 'The app sets `ssr: false`.'),
 46: ('FP', 'code', 'Imported `utils/validation.ts` is pure zod.'),
 47: ('FP', 'code', 'Imported module says "Pure module" and imports only sibling pure utils and a type.'),
 48: ('FP', 'code', 'Imported `app/utils/sitemap.ts` imports only two pure sibling utils.'),
 49: ('TP', 'code', '`shared/` file imports `node:fs`/`node:path`. Today only server code and a module import it, so it is latent, not broken.'),
 50: ('FP', 'code', 'Runs in `watchEffect` after `if (!vid || !cvs) return`; template refs are null during SSR.'),
}
sample = (Path(B) / 'results' / 'sample.json').read_bytes().replace(b'\r\n', b'\n')
if hashlib.sha256(sample).hexdigest() != '038eb2f0fb9c78005c113131e6c30128d58d0158914c569c70943ef8272e83c4':
    sys.exit('Hand verdicts only apply to the original sample.json; review the new sample before judging it.')
S = json.loads(sample)
sha = {}
for l in open(os.path.join(B, 'results', 'repos.tsv')).read().splitlines()[1:]:
    c = l.split('\t'); sha[c[0]] = c[1]
rows = []
for n, x in enumerate(S['items'], 1):
    v, kind, why = V[n]
    repo = x['repo'].replace('__', '/', 1)
    link = f"https://github.com/{repo}/blob/{sha[repo]}/{x['path']}#L{x['line']}"
    rows.append((n, x['stratum'], repo, x['code'], x['severity'], x['path'], x['line'], link, v, kind, why))
with open(os.path.join(B, 'results', 'sample-verdicts.tsv'), 'w') as fh:
    fh.write('n\tstratum\trepo\tcode\tseverity\tpath\tline\tpermalink\tverdict\tkind\twhy\n')
    for r in rows: fh.write('\t'.join(str(c) for c in r) + '\n')
def wilson(k, n, z=1.96):
    p = k / n; d = 1 + z * z / n; c = (p + z * z / (2 * n)) / d; h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return f"{100 * (c - h):.1f}–{100 * (c + h):.1f}%"
for st in ('A-uniform', 'B-error'):
    rs = [r for r in rows if r[1] == st]
    k = {t: sum(1 for r in rs if r[8] == t) for t in ('TP', 'FP', 'unsure')}
    print(f"{st}: n={len(rs)} {k} FP={100 * k['FP'] / len(rs):.1f}% (95% Wilson {wilson(k['FP'], len(rs))})",
          f"TP style={sum(1 for r in rs if r[8] == 'TP' and r[9] == 'style')} TP code={sum(1 for r in rs if r[8] == 'TP' and r[9] == 'code')}")
print()
print('| # | Stratum | Repo | Rule | Sev | Location | Verdict | Kind | Why |')
print('|---|---|---|---|---|---|---|---|---|')
for r in rows:
    print(f"| S{r[0]} | {r[1][0]} | {r[2]} | {r[3]} | {r[4]} | [{r[5]}:{r[6]}]({r[7]}) | {r[8]} | {r[9]} | {r[10]} |")
