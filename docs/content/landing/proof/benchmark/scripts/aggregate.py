"""Aggregate vite-doctor JSON reports using results/repos.tsv into results/summary.json.
Run: python3 -I scripts/aggregate.py <benchmark dir>"""
import csv, datetime, json, sys, os, statistics, collections

B = sys.argv[1]
R = os.path.join(B, 'results')
with open(os.path.join(R, 'repos.tsv'), newline='') as manifest:
    selected = list(csv.DictReader(manifest, delimiter='\t'))
log = {}
if os.path.exists(os.path.join(R, '_scanlog.jsonl')):
    for l in open(os.path.join(R, '_scanlog.jsonl')):
        d = json.loads(l); log[d['repo']] = d

# Diagnostics about Doctor's own inputs are not findings about the code.
SELF = ('doctor/',)
# "Framework view": drops design-system/* (Tailwind palette, arbitrary values, inline styles) and info.
def framework(d): return not d['rule'].startswith('design-system/') and d['severity'] != 'info'
fw_repos = collections.defaultdict(set); fw_count = collections.Counter()
repos = []
rule_repos = collections.defaultdict(set)
rule_count = collections.Counter()
rule_codes = {}
error_repos = collections.defaultdict(set)
error_count = collections.Counter()
sev_total = collections.Counter()
failed = []
for source in selected:
    r = source['repo']
    key = r.replace('/', '__')
    f = os.path.join(R, key + '.json')
    entry = {'repo': r, 'sha': source['sha'], 'stars': int(source['stars']), 'nuxtDeclared': source['nuxt_declared'],
             'agentFiles': source['agent_files'].split(',') if source['agent_files'] else [], 'agentCommitsOfLast100': source['agent_commits'],
             'scan': log.get(r)}
    try:
        with open(f) as report:
            rep = json.load(report)
        diags = rep['diagnostics']
    except (OSError, ValueError, KeyError) as e:
        entry['error'] = f'no parseable report: {e}'
        failed.append(entry); repos.append(entry); continue
    rg = rep.get('runtimeGraph', {}).get('packages', {})
    entry['runtime'] = {k: (v.get('version') if v.get('state') == 'resolved' else v.get('state')) for k, v in rg.items()}
    entry['status'] = rep.get('status')
    entry['doctorVersion'] = rep.get('version')
    code = [d for d in diags if not d['rule'].startswith(SELF)]
    entry['selfDiagnostics'] = sorted({d['code'] for d in diags if d['rule'].startswith(SELF)})
    entry['evidenceGaps'] = len(rep.get('evidenceGaps') or [])
    c = collections.Counter(d['severity'] for d in code)
    entry['bySeverity'] = dict(c)
    entry['findings'] = len(code)
    entry['findingsWarnOrAbove'] = sum(v for k, v in c.items() if k != 'info')
    entry['rulesHit'] = len({d['rule'] for d in code})
    fw = [d for d in code if framework(d)]
    entry['findingsFramework'] = len(fw)
    entry['styleShareOfWarnOrAbove'] = round(sum(1 for d in code if d['rule'].startswith('design-system/') and d['severity'] != 'info') / max(1, entry['findingsWarnOrAbove']), 3)
    for d in fw:
        fw_repos[d['rule']].add(r); fw_count[d['rule']] += 1
    for d in code:
        rule_repos[d['rule']].add(r); rule_count[d['rule']] += 1
        rule_codes[d['rule']] = d['code']
        if d['severity'] in ('error', 'blocker'):
            error_repos[d['rule']].add(r); error_count[d['rule']] += 1
        sev_total[d['severity']] += 1
    repos.append(entry)

ok = [e for e in repos if 'error' not in e]
n = len(ok)
def pct(x): return round(100 * x / n, 1) if n else None
def rank(hits, counts, limit=None):
    rules = sorted(hits, key=lambda rule: (-len(hits[rule]), -counts[rule], rule))
    return [{'rule': rule, 'code': rule_codes[rule], 'repos': len(hits[rule]), 'findings': counts[rule]}
            for rule in rules[:limit]]

warn_or_above = sum(v for k, v in sev_total.items() if k != 'info')
summary = {
    'date': datetime.date.today().isoformat(),
    'doctorVersion': sorted({e['doctorVersion'] for e in ok}),
    'command': 'npx -y vite-doctor@0.3.1 . --format json, after <pm> install with scripts disabled',
    'reposSelected': len(selected),
    'reposScanned': n,
    'reposFailed': [{'repo': e['repo'], 'error': e['error']} for e in failed],
    'reposWithBlockerOrError': sum(1 for e in ok if e['bySeverity'].get('error', 0) + e['bySeverity'].get('blocker', 0) > 0),
    'reposWithWarnOrAbove': sum(1 for e in ok if e['findingsWarnOrAbove'] > 0),
    'reposWithAnyFinding': sum(1 for e in ok if e['findings'] > 0),
    'medianFindingsPerRepo': statistics.median([e['findings'] for e in ok]) if ok else None,
    'medianWarnOrAbovePerRepo': statistics.median([e['findingsWarnOrAbove'] for e in ok]) if ok else None,
    'medianErrorsPerRepo': statistics.median([e['bySeverity'].get('error', 0) + e['bySeverity'].get('blocker', 0) for e in ok]) if ok else None,
    'findingsBySeverity': dict(sev_total),
    'topRulesByRepos': rank(rule_repos, rule_count, 25),
    'topErrorRulesByRepos': rank(error_repos, error_count),
    'frameworkView': {
        'definition': 'warn+error findings, excluding design-system/* rules and info',
        'totalFindings': sum(fw_count.values()),
        'medianPerRepo': statistics.median([e['findingsFramework'] for e in ok]) if ok else None,
        'reposWithAny': sum(1 for e in ok if e['findingsFramework'] > 0),
        'designSystemShareOfAllWarnOrAbove': round((warn_or_above - sum(fw_count.values())) / max(1, warn_or_above), 3),
        'topRulesByRepos': rank(fw_repos, fw_count, 15),
    },
    'repos': repos,
}
summary['pctWithBlockerOrError'] = pct(summary['reposWithBlockerOrError'])
summary['pctWithWarnOrAbove'] = pct(summary['reposWithWarnOrAbove'])
summary['pctWithAnyFinding'] = pct(summary['reposWithAnyFinding'])
with open(os.path.join(R, 'summary.json'), 'w') as output:
    json.dump(summary, output, indent=2)
    output.write('\n')
print(json.dumps({k: v for k, v in summary.items() if k not in ('repos', 'topRulesByRepos', 'topErrorRulesByRepos', 'frameworkView')}, indent=1))
print(json.dumps({k: v for k, v in summary['frameworkView'].items() if k != 'topRulesByRepos'}))
for t in summary['frameworkView']['topRulesByRepos'][:10]: print('fw', t)
for t in summary['topRulesByRepos'][:12]: print(t)
print('errors:')
for t in summary['topErrorRulesByRepos']: print(t)
