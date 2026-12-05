export interface Finding {
  corpus: string;
  file: string;
  line?: number;
  message?: string;
}
export interface Label {
  corpus: string;
  file: string;
  line?: number;
  note?: string;
}
export const sampleSize: number;
export function checkLabels(
  labels: { positives?: Label[]; controls?: Label[] },
  findings: Finding[],
): {
  positives: { label: Label; reported: boolean }[];
  controls: { label: Label; reported: Finding[] }[];
  ok: boolean;
};
export function sampleFindings(findings: Finding[], seed: string, limit?: number): Finding[];
