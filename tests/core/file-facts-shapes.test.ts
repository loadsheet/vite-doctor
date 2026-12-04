import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { expect, test } from "vite-plus/test";
import { parseSourceFiles, sourceFacts } from "../../src/core/internal/facts.ts";
import { createScanSession } from "../../src/core/internal/scan-session.ts";

const source = `
import def, { a as b, "c" as d } from "./a";
import * as ns from "./ns";
import type { T } from "./types";
import "./side-effect";
export { b, d as "e", def as default2 };
export { "f" as g, h } from "./re";
export type { T as U } from "./types";
export * from "./star";
export * as space from "./space";
export const { p, q: [r, ...s], ...t } = {}, [u = 1] = [], w = 2;
export declare const declared: number;
export function fn() {}
export class Klass {}
export enum Color { Red }
export declare namespace Space {}
declare module "ambient" {}
export type Alias = string;
export interface Shape {}
export default () => {};
import("./lazy");
import(\`./template\`);
import(("./parens"));
import(name);
require("./required");
defineProps();
obj.method();
(\`\${first()}\${second()}\`);
`;

// Pins the File Facts each export, import and call shape gives, so typing their collection
// cannot change them.
test("File Facts record every import, export and call shape", async () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-file-facts-shapes-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(root, "main.ts"), source);
    const session = await createScanSession({ root, framework: "vite", cache: false });
    await parseSourceFiles(session);
    const [facts] = await sourceFacts(session);
    const strip = <T extends { range?: { line: number } }>(items: T[]) =>
      items.map(({ range, ...item }) => ({ ...item, line: range?.line }));
    expect({
      imports: strip(facts!.imports),
      exports: strip(facts!.exports),
      reExports: strip(facts!.reExports),
      dynamicImports: strip(facts!.dynamicImports),
      calls: strip(facts!.calls),
      macros: strip(facts!.macros),
    }).toMatchSnapshot();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
