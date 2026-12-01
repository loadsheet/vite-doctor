"""Verdicts for results/sample-api.json (A1..A25) -> results/sample-api-verdicts.tsv + rates.
python3 -I scripts/verdicts_api.py <benchmark dir>"""
import hashlib, json, math, os, sys, collections
from pathlib import Path
B = sys.argv[1]
V = {  # n: (verdict, impact)
 1:('FP','none'), 2:('FP','none'), 3:('TP','idiom'), 4:('TP','idiom'), 5:('unsure','none'), 6:('unsure','none'),
 7:('unsure','none'), 8:('TP','behavior'), 9:('TP','behavior'), 10:('TP','idiom'), 11:('FP','none'), 12:('TP','idiom'),
 13:('FP','none'), 14:('FP','none'), 15:('TP','idiom'), 16:('FP','none'), 17:('TP','idiom'), 18:('TP','idiom'),
 19:('TP','idiom'), 20:('TP','idiom'), 21:('TP','idiom'), 22:('TP','idiom'), 23:('TP','behavior'), 24:('TP','idiom'), 25:('TP','idiom')}
sample = (Path(B) / 'results' / 'sample-api.json').read_bytes().replace(b'\r\n', b'\n')
if hashlib.sha256(sample).hexdigest() != 'f4ddf6ef2c36fa0980bfac91a3e0ffc9877e8561cc6942fa0ef9197a46fec1bb':
    sys.exit('Hand verdicts only apply to the original sample-api.json; review the new sample before judging it.')
d = json.loads(sample)
def wilson(k, n, z=1.96):
    p = k / n; den = 1 + z*z/n; c = (p + z*z/(2*n)) / den; h = z*math.sqrt(p*(1-p)/n + z*z/(4*n*n)) / den
    return f"{k}/{n} = {p:.0%} (95% CI {c-h:.0%}–{c+h:.0%})"
rows = []
with open(os.path.join(B, 'results', 'sample-api-verdicts.tsv'), 'w') as f:
    f.write('id\tcode\trepo\tpath\tline\tverdict\timpact\n')
    for n, x in enumerate(d['items'], 1):
        v, i = V[n]; rows.append((x, v, i))
        f.write(f"A{n}\t{x['code']}\t{x['repo']}\t{x['path']}\t{x['line']}\t{v}\t{i}\n")
c = collections.Counter(v for _, v, _ in rows); N = len(rows)
print('counts', dict(c)); print('TP', wilson(c['TP'], N)); print('FP', wilson(c['FP'], N)); print('unsure', wilson(c['unsure'], N))
print('TP of decided', wilson(c['TP'], c['TP'] + c['FP']))
beh = sum(1 for _, v, i in rows if v == 'TP' and i == 'behavior'); print('TP+behavior', wilson(beh, N))
# stratum-weighted (each rule's sample rate x its pool size)
strata = collections.defaultdict(list)
for x, v, i in rows: strata[x['code']].append((v, i, x['stratumSize']))
tot = sum(s[0][2] for s in strata.values())
for lab, fn in [('TP', lambda v, i: v == 'TP'), ('TP+behavior', lambda v, i: v == 'TP' and i == 'behavior')]:
    w = sum(s[0][2] * sum(fn(v, i) for v, i, _ in s) / len(s) for s in strata.values())
    print(f'weighted {lab}: {w/tot:.0%} of {tot} findings in sampled strata')
