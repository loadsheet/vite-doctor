"""Draw the "use your stack's API" verification sample. Seeded, so it is reproducible.
python3 -I scripts/sample_api.py <benchmark dir>  -> results/sample-api.json (+ prints each item)

Pool: every finding (any severity, doctor/* excluded) whose code is in RULES.
Strata: one per rule. Each rule with >= 2 findings gets 1 slot; the remaining slots
go to rules in proportion to (findings - 1), largest remainder. Within a stratum the
draw is uniform. Each item carries its stratum size so a weighted rate can be computed."""
import json, os, random, sys, glob, collections

RULES = ['NUXT0006', 'NUXT0007', 'NUXT0050', 'NUXT0026', 'NUXT0027', 'NUXT0047', 'NUXT0057',
         'NUXT0012', 'NUXT0064', 'NUXT0053', 'NITRO0012', 'NITRO0026', 'H30007', 'H30008']
N_SAMPLE, SEED = 25, 20261202

B = sys.argv[1]
pool = collections.defaultdict(list)
for f in sorted(glob.glob(os.path.join(B, 'results', '*__*.json'))):
    key = os.path.basename(f)[:-5]
    for i, d in enumerate(json.load(open(f))['diagnostics']):
        if d['code'] not in RULES or d['rule'].startswith('doctor/'):
            continue
        loc = d.get('location') or {}
        pool[d['code']].append({'repo': key, 'idx': i, 'code': d['code'], 'rule': d['rule'], 'severity': d['severity'],
                                'path': loc.get('path'), 'line': loc.get('line'), 'message': d['message'],
                                'remediation': d.get('remediation')})

alloc = {r: (1 if len(pool[r]) >= 2 else 0) for r in RULES}
left = N_SAMPLE - sum(alloc.values())
extra = {r: max(len(pool[r]) - alloc[r], 0) for r in RULES}
tot = sum(extra.values())
quota = {r: left * extra[r] / tot for r in RULES}
for r in RULES:
    alloc[r] += int(quota[r])
rest = N_SAMPLE - sum(alloc.values())
for r in sorted(RULES, key=lambda r: quota[r] - int(quota[r]), reverse=True)[:rest]:
    alloc[r] += 1

rng = random.Random(SEED)
sample = []
for r in RULES:
    for x in rng.sample(pool[r], alloc[r]):
        x['stratumSize'] = len(pool[r])
        x['stratumN'] = alloc[r]
        sample.append(x)

json.dump({'seed': SEED, 'pool': {r: len(pool[r]) for r in RULES}, 'poolTotal': sum(len(v) for v in pool.values()),
           'reposWithFindings': len({x['repo'] for v in pool.values() for x in v}),
           'allocation': alloc, 'items': sample},
          open(os.path.join(B, 'results', 'sample-api.json'), 'w'), indent=1)
for n, x in enumerate(sample, 1):
    print(f"A{n}\t{x['code']}\t{x['repo']}\t{x['path']}:{x['line']}\t{x['message'][:160]}")
