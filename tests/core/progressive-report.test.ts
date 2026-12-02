import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "pathe";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { createReport, type DoctorRunOptions, type DoctorRunResult } from "../../src/core/index.ts";
import { runViteDoctor } from "../../src/doctor.ts";
import { writeMcpToolProject } from "../report-reader-env.ts";

let root: string;
let options: DoctorRunOptions;
let result: DoctorRunResult;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "doctor-progressive-"));
  writeMcpToolProject(root);
  options = { root, cache: false, extends: ["auto", "mcp/strict"] };
  result = await runViteDoctor(options);
  expect(result.diagnostics.length).toBeGreaterThan(20);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const report = (format: "text" | "agent", maxChars?: number, run = result, runOptions = options) =>
  createReport(run, format, { runOptions: { ...runOptions, maxChars } });

interface ShownGroup {
  code: string;
  count: number;
  rows: number;
  hidden: number;
  detail: boolean;
  more?: string[];
}

/** The groups a text report prints, with the rows each shows and the rows it says it hid. */
function textGroups(text: string): ShownGroup[] {
  const groups: ShownGroup[] = [];
  let current: ShownGroup | undefined;
  for (const line of text.split("\n")) {
    const title = /^([A-Z]+\d{4}) {2}.* · ([\d,]+) Diagnostics?(?: · |$)/.exec(line);
    if (title) {
      const count = Number(title[2]!.replace(",", ""));
      current = { code: title[1]!, count, rows: 0, hidden: 0, detail: false };
      groups.push(current);
      continue;
    }
    if (!current) continue;
    if (line && !line.startsWith(" ")) current = undefined;
    else if (line.startsWith("    rule: ")) current.detail = true;
    else if (/^ {2}\(\d+ more rows?\)$/.test(line)) current.hidden = Number(/\d+/.exec(line)![0]);
    else if (line.startsWith("  more: ")) current.more = line.slice(8).split(" ");
    else if (/^ {2}[^\s([├╰│]/.test(line) && !/^ {2}(fix|evidence|rule): /.test(line))
      current.rows++;
  }
  for (const group of groups) if (group.detail) group.rows = group.count;
  return groups;
}

interface AgentGroup {
  code: string;
  count: number;
  rowsHidden?: number;
  more?: string[];
  diagnostics: Array<{ fingerprint?: string }>;
}

function agentGroups(json: string): ShownGroup[] {
  return (JSON.parse(json) as { groups: AgentGroup[] }).groups.map((group) => ({
    code: group.code,
    count: group.count,
    rows: group.diagnostics.length,
    hidden: group.rowsHidden ?? 0,
    detail: group.diagnostics.some((item) => item.fingerprint),
    more: group.more,
  }));
}

const head = (text: string) => text.slice(0, text.indexOf("\n", text.indexOf("  Codes: ")));

test("a Report Budget hides rows and groups, never the head, and shows more as it grows", () => {
  const total = result.diagnostics.length;
  const fullText = report("text", Infinity);
  const fullAgent = JSON.parse(report("agent", Infinity));
  const previous = { text: new Map<string, number>(), agent: new Map<string, number>() };
  for (let maxChars = 1000; maxChars <= 40_000; maxChars += 500) {
    const text = report("text", maxChars);
    const groups = textGroups(text);
    // Only a head and footer that don't fit on their own may pass the budget.
    if (text.length > maxChars) expect(groups).toEqual([]);
    expect(head(text)).toBe(head(fullText));
    for (const group of groups) expect(group.rows + group.hidden).toBe(group.count);
    const shown = groups.reduce((sum, group) => sum + group.rows, 0);
    const hidden = /^Hidden: ([\d,]+) of /m.exec(text);
    expect(hidden ? Number(hidden[1]!.replace(",", "")) : 0).toBe(total - shown);

    const agentText = report("agent", maxChars);
    const agent = JSON.parse(agentText);
    if (agentText.length > maxChars) expect(agent.groups).toEqual([]);
    expect(agent.summary).toEqual(fullAgent.summary);
    expect(agent.codes).toEqual(fullAgent.codes);
    const items = agentGroups(agentText);
    for (const group of items) expect(group.rows + group.hidden).toBe(group.count);
    const agentShown = items.reduce((sum, group) => sum + group.rows, 0);
    expect(agentShown + (agent.budget?.hidden.rows ?? 0)).toBe(total);

    for (const [format, list] of [
      ["text", groups],
      ["agent", items],
    ] as const) {
      const now = new Map(list.map((group) => [group.code, group.rows]));
      for (const [code, rows] of previous[format])
        expect(now.get(code) ?? -1).toBeGreaterThanOrEqual(rows);
      previous[format] = now;
    }
  }
});

test("the default Report Budget keeps text and agent reports under 8,000 characters", () => {
  const text = createReport(result, "text", { runOptions: options });
  const agent = createReport(result, "agent", { runOptions: options });
  expect(text.length).toBeLessThanOrEqual(8000);
  expect(agent.length).toBeLessThanOrEqual(8000);
  expect(text).toMatch(/^(Hidden: |Detail hidden for )/m);
  expect(JSON.parse(agent).budget).toMatchObject({ maxChars: 8000 });
});

test("each group's more flags show strictly more of that group", async () => {
  for (const format of ["text", "agent"] as const) {
    const output = createReport(result, format, { runOptions: options });
    const groups = format === "text" ? textGroups(output) : agentGroups(output);
    const hinted = groups.filter((group) => group.more);
    expect(hinted.length).toBeGreaterThan(0);
    for (const group of hinted) {
      const rules = group.more![group.more!.indexOf("--rules") + 1]!;
      const rerunOptions = {
        ...options,
        rules,
        maxChars: group.more!.includes("--full") ? Infinity : undefined,
      };
      const rerun = await runViteDoctor(rerunOptions);
      const next = createReport(rerun, format, { runOptions: rerunOptions });
      const again = (format === "text" ? textGroups(next) : agentGroups(next)).find(
        (item) => item.code === group.code,
      )!;
      expect(again.rows > group.rows || (again.detail && !group.detail)).toBe(true);
    }
  }
});

test("--full shows every Diagnostic in detail", () => {
  const agent = JSON.parse(report("agent", Infinity));
  expect(agent.budget).toBeUndefined();
  const fingerprints = agent.groups.flatMap((group: { diagnostics: object[] }) =>
    group.diagnostics.map((item) => (item as { fingerprint: string }).fingerprint),
  );
  expect(new Set(fingerprints)).toEqual(
    new Set(result.diagnostics.map((item) => item.fingerprint)),
  );
  expect(fingerprints).toHaveLength(result.diagnostics.length);
  const text = report("text", Infinity);
  expect(text).not.toContain("Hidden: ");
  expect(text.match(/^ {4}rule: /gm)).toHaveLength(result.diagnostics.length);
});

test("json and SARIF reports ignore the Report Budget", () => {
  for (const format of ["json", "sarif"] as const) {
    expect(createReport(result, format, { runOptions: { ...options, maxChars: 1000 } })).toBe(
      createReport(result, format, { runOptions: options }),
    );
  }
});

test("report commands drop mutating flags and name the root from cwd", () => {
  const runOptions = {
    ...options,
    fix: true,
    unsafeFix: true,
    updateBaseline: true,
    watch: true,
    maxChars: 2000,
  } as DoctorRunOptions;
  const agent = JSON.parse(createReport(result, "agent", { runOptions }));
  for (const args of Object.values(agent.commandArgs) as string[][]) {
    expect(args).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^--(fix|unsafe-fix|update-baseline|watch|max-chars)$/),
      ]),
    );
  }
  expect(agent.commandArgs.full.at(-3)).toBe("--full");

  const text = createReport(result, "text", {
    runOptions,
    cwd: dirname(root),
    formatFlag: "text",
  });
  const everything = /^Everything: (.*)$/m.exec(text)![1]!;
  expect(everything).toMatch(
    new RegExp(`^vite-doctor \\./${root.split("/").at(-1)} .*--full --format text$`),
  );
  expect(everything).not.toMatch(/--(fix|unsafe-fix|update-baseline|watch|max-chars)\b/);
});

test("CI reads the complete text report unless maxChars sets a budget", () => {
  const ci = createReport(result, "text", { runOptions: options, reader: "ci" });
  expect(ci).toBe(report("text", Infinity));
  expect(ci).not.toMatch(/^ {2}more: /m);

  const budgeted = createReport(result, "text", {
    runOptions: { ...options, maxChars: 3000 },
    reader: "ci",
  });
  expect(budgeted.length).toBeLessThanOrEqual(3000);
  expect(budgeted).toMatch(/^Hidden: /m);
  // A CI rerun of one Rule is complete, so its hint needs no --full.
  expect(budgeted).toMatch(/^ {2}more: --rules \S+$/m);
  expect(budgeted).not.toMatch(/^ {2}more: .*--full$/m);
});

test("an agent report in CI keeps the default Report Budget", () => {
  const agent = createReport(result, "agent", { runOptions: options, reader: "ci" });
  expect(agent.length).toBeLessThanOrEqual(8000);
  expect(agent).toBe(report("agent"));
});

describe("an agent report counts design-system findings per Rule", () => {
  let styleRoot: string;
  let styleOptions: DoctorRunOptions;
  let style: DoctorRunResult;
  const isStyle = (rule: string) => rule.startsWith("design-system/");

  beforeAll(async () => {
    styleRoot = mkdtempSync(join(tmpdir(), "doctor-style-counts-"));
    writeFileSync(
      join(styleRoot, "package.json"),
      JSON.stringify({
        name: "app",
        type: "module",
        dependencies: { nuxt: "^4.0.0", vue: "^3.5.0", tailwindcss: "^4.0.0" },
      }),
    );
    writeFileSync(join(styleRoot, "nuxt.config.ts"), "export default defineNuxtConfig({})\n");
    mkdirSync(join(styleRoot, "app/components"), { recursive: true });
    mkdirSync(join(styleRoot, "app/pages"), { recursive: true });
    for (let file = 0; file < 37; file++) {
      const rows = Array.from(
        { length: 11 },
        (_, row) =>
          `    <div class="bg-red-${(row % 9) + 1}00${file < 5 && row === 0 ? " p-[13px]" : ""}">x</div>`,
      );
      writeFileSync(
        join(styleRoot, `app/components/Card${file}.vue`),
        `<template>\n  <section>\n${rows.join("\n")}\n  </section>\n</template>\n`,
      );
    }
    writeFileSync(
      join(styleRoot, "app/pages/index.vue"),
      [
        '<script setup lang="ts">',
        "const { data } = await useFetch('/api/x', { key: Math.random().toString() })",
        "</script>",
        '<template><div><a href="/about">about</a>{{ Math.random() }}</div></template>',
      ].join("\n"),
    );
    styleOptions = { root: styleRoot, cache: false };
    style = await runViteDoctor(styleOptions);
  }, 60_000);

  afterAll(() => {
    rmSync(styleRoot, { recursive: true, force: true });
  });

  const styleCount = (rule: string) =>
    style.diagnostics.filter((diagnostic) => diagnostic.ruleId === rule).length;

  test("framework findings come first, then one count line per design-system Rule", () => {
    expect(styleCount("design-system/no-raw-colors")).toBe(407);
    expect(styleCount("design-system/no-arbitrary-values")).toBe(5);
    const nuxt = style.diagnostics.filter((diagnostic) => diagnostic.ruleId.startsWith("nuxt/"));
    expect(nuxt.map((diagnostic) => diagnostic.severity)).toEqual(["warn", "warn", "warn"]);

    const output = createReport(style, "agent", { runOptions: styleOptions });
    expect(output.length).toBeLessThanOrEqual(8000);
    const agent = JSON.parse(output);
    const rules = agent.groups.map((group: { rule: string }) => group.rule);
    const firstStyle = rules.findIndex(isStyle);
    expect(rules.slice(0, firstStyle).some(isStyle)).toBe(false);
    expect(rules.slice(firstStyle).every(isStyle)).toBe(true);
    for (const group of agent.groups.slice(0, firstStyle))
      expect(group.diagnostics).toHaveLength(group.count);

    expect(agent.groups.slice(firstStyle)).toEqual([
      {
        code: "DS0002",
        rule: "design-system/no-raw-colors",
        title: expect.any(String),
        severity: "warn",
        count: 407,
        files: 37,
        more: ["--rules", "design-system/no-raw-colors"],
        rowsHidden: 407,
        diagnostics: [],
      },
      {
        code: "DS0003",
        rule: "design-system/no-arbitrary-values",
        title: expect.any(String),
        severity: "warn",
        count: 5,
        files: 5,
        more: ["--rules", "design-system/no-arbitrary-values"],
        rowsHidden: 5,
        diagnostics: [],
      },
    ]);
    expect(agent.codes).toMatchObject({ DS0002: 407, DS0003: 5 });
    expect(agent.budget.hidden.rows).toBeGreaterThanOrEqual(412);
  });

  test("a tight Report Budget can omit design-system count entries", () => {
    const full = JSON.parse(
      createReport(style, "agent", { runOptions: { ...styleOptions, maxChars: Infinity } }),
    );
    const agentDefault = JSON.parse(createReport(style, "agent", { runOptions: styleOptions }));
    const hidden = {
      groups: full.groups.length,
      rows: style.diagnostics.length,
      detail: style.diagnostics.length,
    };
    // Leave room for the head, but not a group, regardless of the fixture path length.
    const maxChars =
      JSON.stringify({ ...agentDefault, budget: { maxChars: 8000, hidden }, groups: [] }).length +
      8;
    const output = createReport(style, "agent", { runOptions: { ...styleOptions, maxChars } });
    expect(output.length).toBeLessThanOrEqual(maxChars);
    const agent = JSON.parse(output);
    expect(agent.groups).toEqual([]);
    expect(agent.budget.hidden).toEqual(hidden);
    expect(agent.codes).toEqual(full.codes);
    expect(agent.summary).toEqual(full.summary);
  });

  test("framework detail takes precedence over design-system count entries", () => {
    const agentDefault = JSON.parse(createReport(style, "agent", { runOptions: styleOptions }));
    const frameworkGroups = agentDefault.groups.filter(
      (group: { rule: string }) => !isStyle(group.rule),
    );
    expect(frameworkGroups.length).toBeGreaterThan(0);
    const hidden = { ...agentDefault.budget.hidden, groups: 2 };
    const maxChars =
      JSON.stringify({
        ...agentDefault,
        budget: { maxChars: 8000, hidden },
        groups: frameworkGroups,
      }).length + 8;
    const output = createReport(style, "agent", { runOptions: { ...styleOptions, maxChars } });
    expect(output.length).toBeLessThanOrEqual(maxChars);
    const agent = JSON.parse(output);
    expect(agent.groups).toEqual(frameworkGroups);
    expect(agent.budget.hidden).toEqual(hidden);
  });

  test("a count line's more flags list that Rule's findings", async () => {
    const agent = JSON.parse(createReport(style, "agent", { runOptions: styleOptions }));
    const counted = agent.groups.find((group: { rule: string }) => isStyle(group.rule));
    const rules = counted.more[counted.more.indexOf("--rules") + 1];
    const rerunOptions = { ...styleOptions, rules };
    const rerun = await runViteDoctor(rerunOptions);
    const next = JSON.parse(createReport(rerun, "agent", { runOptions: rerunOptions }));
    const listed = next.groups.find((group: { rule: string }) => group.rule === rules);
    expect(listed).toMatchObject({ count: counted.count });
    expect(listed.diagnostics.length).toBeGreaterThan(0);
  });

  test("an agent report that fits its budget lists design-system findings as rows", () => {
    const agent = JSON.parse(
      createReport(style, "agent", { runOptions: { ...styleOptions, maxChars: 1_000_000 } }),
    );
    expect(agent.budget).toBeUndefined();
    const group = agent.groups.find((item: { code: string }) => item.code === "DS0003");
    expect(group.files).toBeUndefined();
    expect(group.diagnostics).toHaveLength(5);
  });

  test("JSON, text, CI and --full reports still list every design-system finding", () => {
    const json = JSON.parse(createReport(style, "json", { runOptions: styleOptions }));
    expect(json.diagnostics.filter((item: { rule: string }) => isStyle(item.rule))).toHaveLength(
      412,
    );
    const text = textGroups(createReport(style, "text", { runOptions: styleOptions }));
    expect(text.find((group) => group.code === "DS0002")!.rows).toBeGreaterThan(0);
    const ci = createReport(style, "text", { runOptions: styleOptions, reader: "ci" });
    expect(textGroups(ci).find((group) => group.code === "DS0002")).toMatchObject({
      count: 407,
      rows: 407,
      detail: true,
    });
    const full = JSON.parse(
      createReport(style, "agent", { runOptions: { ...styleOptions, maxChars: Infinity } }),
    );
    expect(full.groups.find((group: { code: string }) => group.code === "DS0002")).toMatchObject({
      count: 407,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ fingerprint: expect.any(String) }),
      ]),
    });
    expect(
      full.groups.find((group: { code: string }) => group.code === "DS0002").diagnostics,
    ).toHaveLength(407);
  });
});
