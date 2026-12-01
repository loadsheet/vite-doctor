"""Draw the hand-verification sample. Seeded, so it is reproducible.
python3 -I scripts/sample.py <benchmark dir>  -> results/sample.json (+ prints each item with code context)
Stratum A: 30 findings drawn uniformly from every error/warn finding (doctor/* excluded).
Stratum B: 20 findings drawn uniformly from error-level findings not already in A."""
import json, os, random, sys, glob
B = sys.argv[1]
pool = []
for f in sorted(glob.glob(os.path.join(B, 'results', '*__*.json'))):
    key = os.path.basename(f)[:-5]
    for i, d in enumerate(json.load(open(f))['diagnostics']):
        if d['rule'].startswith('doctor/') or d['severity'] == 'info':
            continue
        pool.append({'repo': key, 'idx': i, 'code': d['code'], 'rule': d['rule'], 'severity': d['severity'],
                     'confidence': d.get('confidence'), 'path': (d.get('location') or {}).get('path'),
                     'line': (d.get('location') or {}).get('line'), 'message': d['message'], 'remediation': d.get('remediation')})
rng = random.Random(20261201)
a = rng.sample(pool, 30)
seen = {(x['repo'], x['idx']) for x in a}
errs = [x for x in pool if x['severity'] in ('error', 'blocker') and (x['repo'], x['idx']) not in seen]
b = rng.sample(errs, 20)
for x in a: x['stratum'] = 'A-uniform'
for x in b: x['stratum'] = 'B-error'
sample = a + b
json.dump({'seed': 20261201, 'poolWarnOrError': len(pool), 'poolErrors': len(errs) + sum(1 for x in a if x['severity'] == 'error'), 'items': sample},
          open(os.path.join(B, 'results', 'sample.json'), 'w'), indent=1)
start = int(sys.argv[2]) if len(sys.argv) > 2 else 0
end = int(sys.argv[3]) if len(sys.argv) > 3 else len(sample)
for n, x in enumerate(sample[start:end], start):
    print(f"##### S{n+1} [{x['stratum']}] {x['repo']} {x['severity']} {x['code']} {x['rule']} {x['path']}:{x['line']} ({x['confidence']})")
    print('msg:', x['message'][:300])
    p = os.path.join(B, 'repos', x['repo'], x['path'] or '')
    if x['line'] and os.path.isfile(p):
        lines = open(p, errors='replace').read().split('\n')
        for j in range(max(1, x['line'] - 5), min(len(lines), x['line'] + 4) + 1):
            print(f"{'>' if j == x['line'] else ' '}{j:5} {lines[j-1][:170]}")
