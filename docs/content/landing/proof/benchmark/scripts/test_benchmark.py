import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parent
HEADER = 'repo\tsha\tstars\tagent_files\tagent_commits\tnuxt_declared\n'


class BenchmarkTest(unittest.TestCase):
    def test_scan_creates_logs_and_calls_doctor(self):
        with tempfile.TemporaryDirectory(prefix='bench scan ') as directory:
            root = Path(directory)
            (root / 'repos' / 'fixture__app').mkdir(parents=True)
            commands = root / 'bin'
            commands.mkdir()
            for name, script in {
                'npm': 'test "$*" = "ci --ignore-scripts --no-audit --no-fund"',
                'npx': '''test "$*" = '-y vite-doctor@0.3.1 . --format json' || exit 2
printf '%s\n' '{"version":"0.3.1","diagnostics":[]}' ''',
            }.items():
                stub = commands / name
                stub.write_text('#!/bin/sh\n' + script + '\n')
                stub.chmod(0o755)
            subprocess.run(['bash', SCRIPTS / 'scan.sh', 'fixture/app'], check=True,
                           env={**os.environ, 'BENCH_DIR': directory, 'PATH': f'{commands}:{os.environ["PATH"]}'})
            results = root / 'results'
            scan = json.loads((results / '_scanlog.jsonl').read_text())
            self.assertEqual((scan['installExit'], scan['doctorExit']), (0, 0))
            self.assertTrue((results / '_logs' / 'fixture__app.install.log').is_file())
            self.assertEqual(json.loads((results / 'fixture__app.json').read_text())['version'], '0.3.1')

    def test_mixed_severity_counts_are_independent_of_report_order(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'results'
            root.mkdir()
            rows = []
            for repo, severity in (('alpha', 'error'), ('beta', 'warn')):
                rows.append(f'fixture/{repo}\tpinned-{repo}\t1\t\t0/100\t^4.0.0\n')
                findings = [
                    {'rule': 'nuxt/test', 'code': 'NUXTTEST', 'severity': severity},
                    {'rule': 'design-system/test', 'code': 'DSTEST', 'severity': 'info' if repo == 'alpha' else 'warn'},
                ]
                (root / f'fixture__{repo}.json').write_text(json.dumps({'version': '0.3.1', 'diagnostics': findings}))
            for order in (rows, list(reversed(rows))):
                (root / 'repos.tsv').write_text(HEADER + ''.join(order))
                subprocess.run([sys.executable, '-I', SCRIPTS / 'aggregate.py', directory], check=True, capture_output=True)
                summary = json.loads((root / 'summary.json').read_text())
                self.assertEqual(summary['topErrorRulesByRepos'], [
                    {'rule': 'nuxt/test', 'code': 'NUXTTEST', 'repos': 1, 'findings': 1},
                ])
                self.assertEqual(summary['frameworkView']['designSystemShareOfAllWarnOrAbove'], 0.333)
                self.assertEqual({repo['sha'] for repo in summary['repos']}, {'pinned-alpha', 'pinned-beta'})


if __name__ == '__main__':
    unittest.main()
