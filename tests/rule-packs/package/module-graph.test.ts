import { expect, test } from "vite-plus/test";
import {
  hasRuntimeModuleSyntax,
  importEdges,
  parseModule,
} from "../../../src/rule-packs/package/package-artifacts/module-graph.js";

function edges(source: string, commonjs: boolean) {
  const parsed = parseModule("index.ts", source);
  return importEdges(parsed, "runtime", commonjs, false, false).map(
    ({ specifier, required, resolutionOnly, dynamic }) => ({
      specifier,
      required,
      resolutionOnly,
      dynamic,
    }),
  );
}

test.each([
  ["require()", []],
  ["(require)('peer')", []],
  ["require('peer' as const)", []],
  ["require(('peer'))", [{ specifier: "peer", required: true }]],
  ["require(`peer`)", [{ specifier: "peer", required: true }]],
  ["require?.('peer')", [{ specifier: "peer", required: false }]],
  ["a?.b(require('peer'))", [{ specifier: "peer", required: false }]],
  ["module['require']('peer')", [{ specifier: "peer", required: true }]],
  ["require.resolve('peer')", [{ specifier: "peer", required: true, resolutionOnly: true }]],
  ["export const value = require('peer')", [{ specifier: "peer", required: true }]],
  ["(function (value = require('peer')) {})()", [{ specifier: "peer", required: true }]],
  ["(function (value = require('peer')) {})(0)", [{ specifier: "peer", required: false }]],
  ["new (class { constructor() { require('peer'); } })()", [{ specifier: "peer", required: true }]],
  ["if (enabled) require('peer')", [{ specifier: "peer", required: false }]],
  ["outer: for (;;) { break outer; } require('peer')", [{ specifier: "peer", required: true }]],
])("CommonJS edges of %s", (source, expected) => {
  expect(edges(source, true)).toMatchObject(expected);
});

test.each([
  ["await (import('peer'))", true, false],
  ["await import('peer')!", true, false],
  ["await import('peer').catch(() => {})", false, true],
  ["await import('peer').then(() => {}, () => {})", false, true],
  ["await (import('peer')).then((value) => value)", true, false],
  ["await Promise.all([import('peer')])", true, false],
  ["await Promise.all([run(), import('peer')])", false, false],
  ["await (0, import('peer'))", true, false],
  ["try { await import('peer'); } catch {}", false, true],
  ["await (async () => import('peer'))()", true, false],
  ["await (async () => { return import('peer'); })()", true, false],
  ["import('peer')", false, false],
])("dynamic import edge of %s", (source, required, handlesAbsence) => {
  expect(edges(source, false)).toMatchObject([
    { specifier: "peer", required, dynamic: { handlesAbsence } },
  ]);
});

test.each([
  ["await value;", true],
  ["import.meta.url;", true],
  ["async function run() { await value; }", false],
  ["import type { Value } from 'peer';", false],
  ["import { type Value } from 'peer';", false],
  ["import {} from 'peer';", true],
  ["export {};", true],
  ["export type { Value } from 'peer';", false],
  ["export interface Value {}", false],
  ["export declare const value: string;", false],
  ["export const value = 0;", true],
  ["export default interface Value {}", false],
  ["export * from 'peer';", true],
  ["const value = require('peer');", false],
])("module syntax of %s", (source, expected) => {
  expect(hasRuntimeModuleSyntax(parseModule("index.ts", source).program)).toBe(expected);
});
