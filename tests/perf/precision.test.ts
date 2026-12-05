import { describe, expect, it } from "vite-plus/test";
import { checkLabels, sampleFindings } from "../../perf/precision.mjs";

const labels = {
  positives: [{ corpus: "vitehub", file: "a.vue", line: 3 }],
  controls: [{ corpus: "vitehub", file: "b.vue" }],
};

describe("precision labels", () => {
  it("passes when the positive is reported and the control is not", () => {
    const result = checkLabels(labels, [{ corpus: "vitehub", file: "a.vue", line: 3 }]);
    expect(result.ok).toBe(true);
  });

  it("fails when a positive is missed", () => {
    expect(checkLabels(labels, []).ok).toBe(false);
  });

  it("fails when a rule that reports every node reports a control", () => {
    const everyNode = [
      { corpus: "vitehub", file: "a.vue", line: 3 },
      { corpus: "vitehub", file: "b.vue", line: 9 },
    ];
    const result = checkLabels(labels, everyNode);
    expect(result.ok).toBe(false);
    expect(result.controls[0].reported).toHaveLength(1);
  });

  it("matches only the labeled corpus and line", () => {
    const result = checkLabels(labels, [
      { corpus: "vitehub-before", file: "a.vue", line: 3 },
      { corpus: "vitehub", file: "a.vue", line: 4 },
    ]);
    expect(result.positives[0].reported).toBe(false);
  });
});

describe("precision sample", () => {
  const findings = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      corpus: "doctor",
      file: `f${index}.ts`,
      line: 1,
    }));

  it("lists every finding below 20", () => {
    expect(sampleFindings(findings(19), "seed")).toHaveLength(19);
  });

  it("takes the same 20 for the same seed and different 20 for another", () => {
    const all = findings(200);
    const first = sampleFindings(all, "seed");
    expect(first).toHaveLength(20);
    expect(sampleFindings([...all].reverse(), "seed")).toEqual(first);
    expect(sampleFindings(all, "other")).not.toEqual(first);
  });
});
