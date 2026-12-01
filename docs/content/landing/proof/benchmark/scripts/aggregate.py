"""Aggregate vite-doctor JSON reports into results/summary.json and results/repos.tsv.
Run: python3 -I scripts/aggregate.py <benchmark dir>"""
import json, sys, os, statistics, subprocess, collections

B = sys.argv[1]
R = os.path.join(B, 'results')
W = os.path.join(B, 'work')
meta = {}
for l in open(os.path.join(W, 'meta.jsonl')):
    d = json.loads(l); meta[d['repo']] = d
sig = {}
for l in open(os.path.join(W, 'signal.jsonl')):
    d = json.loads(l); sig[d['repo']] = d
log = {}
if os.path.exists(os.path.join(R, '_scanlog.jsonl')):
    for l in open(os.path.join(R, '_scanlog.jsonl')):
        d = json.loads(l); log[d['repo']] = d
selected = [l.strip() for l in open(os.path.join(W, 'selected.txt')) if l.strip()]

# Diagnostics about Doctor's own inputs are not findings about the code.
SELF = ('doctor/',)
AGENT_FILES = ('AGENTS.md', 'CLAUDE.md', '.cursorrules', '.cursor/rules', '.github/copilot-instructions.md', '.claude')
# "Framework view": drops design-system/* (Tailwind palette, arbitrary values, inline styles) and info.
def framework(d): return not d['rule'].startswith('design-system/') and d['severity'] != 'info'
fw_repos = collections.defaultdict(set); fw_count = collections.Counter()
repos = []
rule_repos = collections.defaultdict(set)
rule_count = collections.Counter()
rule_sev = {}
sev_total = collections.Counter()
failed = []
for r in selected:
    key = r.replace('/', '__')
    f = os.path.join(R, key + '.json')
    sha = None
    rd = os.path.join(B, 'repos', key)
    if os.path.isdir(rd):
        sha = subprocess.run(['git', '-C', rd, 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    entry = {'repo': r, 'sha': sha, 'stars': meta.get(r, {}).get('stars'), 'nuxtDeclared': meta.get(r, {}).get('nuxt'),
             'agentFiles': [x for x in sig.get(r, {}).get('files', []) if x in AGENT_FILES], 'agentCommitsOfLast100': f"{sig.get(r, {}).get('agentCommits')}/{sig.get(r, {}).get('sampled')}",
             'scan': log.get(r)}
    try:
        rep = json.load(open(f))
        diags = rep['diagnostics']
    except Exception as e:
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
        rule_sev[d['rule']] = (d['severity'], d['code'])
        sev_total[d['severity']] += 1
    repos.append(entry)

ok = [e for e in repos if 'error' not in e]
n = len(ok)
def pct(x): return round(100 * x / n, 1) if n else None
summary = {
    'date': '2026-12-01',
    'doctorVersion': sorted({e['doctorVersion'] for e in ok}),
    'command': 'npx -y vite-doctor@0.3.1 . --format json (0.3.1 = npm latest on 2026-12-01), after <pm> install --ignore-scripts',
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
    'topRulesByRepos': [
        {'rule': k, 'code': rule_sev[k][1], 'severity': rule_sev[k][0], 'repos': len(v), 'findings': rule_count[k]}
        for k, v in sorted(rule_repos.items(), key=lambda kv: (-len(kv[1]), -rule_count[kv[0]]))[:25]
    ],
    'topErrorRulesByRepos': [
        {'rule': k, 'code': rule_sev[k][1], 'repos': len(v), 'findings': rule_count[k]}
        for k, v in sorted(rule_repos.items(), key=lambda kv: (-len(kv[1]), -rule_count[kv[0]])) if rule_sev[k][0] in ('error', 'blocker')
    ],
    'frameworkView': {
        'definition': 'warn+error findings, excluding design-system/* rules and info',
        'totalFindings': sum(fw_count.values()),
        'medianPerRepo': statistics.median([e['findingsFramework'] for e in ok]) if ok else None,
        'reposWithAny': sum(1 for e in ok if e['findingsFramework'] > 0),
        'designSystemShareOfAllWarnOrAbove': round(sum(rule_count[k] for k in rule_count if k.startswith('design-system/') and rule_sev[k][0] != 'info') / max(1, sum(v for k, v in sev_total.items() if k != 'info')), 3),
        'topRulesByRepos': [
            {'rule': k, 'code': rule_sev[k][1], 'severity': rule_sev[k][0], 'repos': len(v), 'findings': fw_count[k]}
            for k, v in sorted(fw_repos.items(), key=lambda kv: (-len(kv[1]), -fw_count[kv[0]]))[:15]
        ],
    },
    'repos': repos,
}
summary['pctWithBlockerOrError'] = pct(summary['reposWithBlockerOrError'])
summary['pctWithWarnOrAbove'] = pct(summary['reposWithWarnOrAbove'])
summary['pctWithAnyFinding'] = pct(summary['reposWithAnyFinding'])
json.dump(summary, open(os.path.join(R, 'summary.json'), 'w'), indent=2)
with open(os.path.join(R, 'repos.tsv'), 'w') as fh:
    fh.write('repo\tsha\tstars\tagent_files\tagent_commits\tnuxt_declared\tnuxt_installed\tnitro\th3\tstatus\terrors\twarns\tinfo\n')
    for e in repos:
        rt = e.get('runtime', {})
        bs = e.get('bySeverity', {})
        fh.write('\t'.join(str(x) for x in [e['repo'], e['sha'], e['stars'], ','.join(e['agentFiles']), e['agentCommitsOfLast100'], e['nuxtDeclared'],
                                             rt.get('nuxt'), rt.get('nitro'), rt.get('h3'), e.get('status', e.get('error')), bs.get('error', 0) + bs.get('blocker', 0), bs.get('warn', 0), bs.get('info', 0)]) + '\n')
print(json.dumps({k: v for k, v in summary.items() if k not in ('repos', 'topRulesByRepos', 'topErrorRulesByRepos', 'frameworkView')}, indent=1))
print(json.dumps({k: v for k, v in summary['frameworkView'].items() if k != 'topRulesByRepos'}))
for t in summary['frameworkView']['topRulesByRepos'][:10]: print('fw', t)
for t in summary['topRulesByRepos'][:12]: print(t)
print('errors:')
for t in summary['topErrorRulesByRepos']: print(t)
