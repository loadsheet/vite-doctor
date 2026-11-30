import { detect, type Env } from "readerly";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  defaultReportBudget,
  selectDoctorPresentation,
} from "../../src/core/internal/agent-runtime.ts";
import { stubReaderEnv } from "../report-reader-env.ts";

const reading = (env: Env, isTTY = false) => detect({ env, stdout: { isTTY } });

test("an explicit format keeps the reader, which is the agent only when a strong agent runs Doctor", () => {
  expect(selectDoctorPresentation("sarif", reading({ CI: "1", CODEX_THREAD_ID: "t" }))).toEqual({
    format: "sarif",
    reader: "agent",
    detectedAgent: "codex",
    automatic: false,
  });
  expect(selectDoctorPresentation("text", reading({ CI: "1", CURSOR_TRACE_ID: "x" }))).toEqual({
    format: "text",
    reader: "ci",
    automatic: false,
  });
});

test("a strong agent gets the agent report in a terminal, in CI, and in both", () => {
  for (const env of [{}, { CI: "1" }]) {
    for (const isTTY of [true, false]) {
      expect(
        selectDoctorPresentation(undefined, reading({ ...env, CLAUDECODE: "1" }, isTTY)),
      ).toEqual({
        format: "agent",
        reader: "agent",
        detectedAgent: "claude-code",
        automatic: true,
      });
    }
  }
});

test("AI_AGENT makes any agent name strong", () => {
  expect(
    selectDoctorPresentation(undefined, reading({ CI: "1", AI_AGENT: "my-agent" }, true)),
  ).toEqual({ format: "agent", reader: "agent", detectedAgent: "my-agent", automatic: true });
});

test("a weak agent gets text in a terminal and in CI, and the agent report when piped", () => {
  const weak = { CURSOR_TRACE_ID: "x" };
  expect(selectDoctorPresentation(undefined, reading(weak, true))).toEqual({
    format: "text",
    reader: "terminal",
    automatic: false,
  });
  expect(selectDoctorPresentation(undefined, reading({ ...weak, CI: "1" }))).toEqual({
    format: "text",
    reader: "ci",
    automatic: false,
  });
  expect(selectDoctorPresentation(undefined, reading(weak))).toEqual({
    format: "agent",
    reader: "agent",
    detectedAgent: "cursor",
    automatic: true,
  });
});

test("without an agent the reader is CI, a terminal, or a pipe", () => {
  const cases = [
    [{ CI: "1" }, true, "ci"],
    [{ CI: "1" }, false, "ci"],
    [{}, true, "terminal"],
    [{}, false, "pipe"],
  ] as const;
  for (const [env, isTTY, reader] of cases) {
    expect(selectDoctorPresentation(undefined, reading(env, isTTY))).toEqual({
      format: "text",
      reader,
      automatic: false,
    });
  }
});

test("only CI reading text has no default Report Budget", () => {
  expect(defaultReportBudget("ci", "text")).toBe(Infinity);
  expect(defaultReportBudget("ci", "agent")).toBe(8000);
  for (const reader of ["agent", "terminal", "pipe"] as const) {
    expect(defaultReportBudget(reader, "text")).toBe(8000);
    expect(defaultReportBudget(reader, "agent")).toBe(8000);
  }
});

afterEach(() => vi.unstubAllEnvs());

test("CI counts with any CI value and on providers readerly does not list", () => {
  for (const env of [
    { GITHUB_ACTIONS: "true", CI: "false" },
    { CI: undefined, GITHUB_ACTIONS: undefined, CODEBUILD_BUILD_ARN: "arn:aws:codebuild" },
  ]) {
    vi.unstubAllEnvs();
    stubReaderEnv(env);
    expect(selectDoctorPresentation().reader).toBe("ci");
  }
});
