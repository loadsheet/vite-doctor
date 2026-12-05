import { createHash } from "node:crypto";

export const sampleSize = 20;

/**
 * @typedef {{ corpus: string, file: string, line?: number, message?: string }} Finding
 * @typedef {{ corpus: string, file: string, line?: number, note?: string }} Label
 */

/**
 * A label matches a finding in the same corpus and file. A label without a line matches any line of
 * that file, which is how a control says "nothing in this file".
 * @param {Label} label
 * @param {Finding} finding
 */
function matches(label, finding) {
  return (
    label.corpus === finding.corpus &&
    label.file === finding.file &&
    (label.line === undefined || label.line === finding.line)
  );
}

/**
 * @param {{ positives?: Label[], controls?: Label[] }} labels
 * @param {Finding[]} findings
 */
export function checkLabels(labels, findings) {
  const positives = (labels.positives ?? []).map((label) => ({
    label,
    reported: findings.some((finding) => matches(label, finding)),
  }));
  const controls = (labels.controls ?? []).map((label) => ({
    label,
    reported: findings.filter((finding) => matches(label, finding)),
  }));
  return {
    positives,
    controls,
    ok:
      positives.every((entry) => entry.reported) &&
      controls.every((entry) => !entry.reported.length),
  };
}

/**
 * Every finding below the limit; otherwise a sample that depends only on the seed and the findings,
 * so two runs of one build show the same 20.
 * @param {Finding[]} findings
 */
export function sampleFindings(findings, seed, limit = sampleSize) {
  const key = (finding) => `${finding.corpus}\0${finding.file}\0${finding.line ?? 0}`;
  const ordered = [...findings].sort((a, b) => key(a).localeCompare(key(b)));
  if (ordered.length < limit) return ordered;
  const rank = (finding) =>
    createHash("sha256")
      .update(`${seed}\0${key(finding)}`)
      .digest("hex");
  return ordered
    .map((finding) => ({ finding, rank: rank(finding) }))
    .sort((a, b) => a.rank.localeCompare(b.rank))
    .slice(0, limit)
    .map((entry) => entry.finding)
    .sort((a, b) => key(a).localeCompare(key(b)));
}
