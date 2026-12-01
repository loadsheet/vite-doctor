"""Print findings of one report with code context.
python3 -I scripts/show.py <benchmark dir> <owner__repo> [code-or-rule substring] [context lines]"""
import json, sys, os
B, key = sys.argv[1], sys.argv[2]
flt = sys.argv[3] if len(sys.argv) > 3 else ''
ctx = int(sys.argv[4]) if len(sys.argv) > 4 else 3
rep = json.load(open(os.path.join(B, 'results', key + '.json')))
for i, d in enumerate(rep['diagnostics']):
    if flt and flt not in d['code'] and flt not in d['rule']:
        continue
    loc = d.get('location') or {}
    print(f"=== #{i} {d['severity']} {d['code']} {d['rule']} {loc.get('path')}:{loc.get('line')} [{d.get('confidence')}]")
    print('msg:', d['message'][:400])
    print('fix:', (d.get('remediation') or '')[:300])
    p = os.path.join(B, 'repos', key, loc.get('path') or '')
    if loc.get('line') and os.path.isfile(p):
        lines = open(p, errors='replace').read().split('\n')
        ln = loc['line']
        for j in range(max(1, ln - ctx), min(len(lines), ln + ctx) + 1):
            print(f"{'>' if j == ln else ' '}{j:5} {lines[j-1][:160]}")
