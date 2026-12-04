import { expect, test } from "vite-plus/test";
import { parseScript } from "../../src/core/internal/script.ts";
import { runVisitor } from "../../src/core/internal/rule-runner.ts";
import type { ScriptAstNode, SourceFileHandle } from "../../src/core/primitives.ts";
import { patternNames } from "../../src/core/ast.ts";
import {
  findFunctionVar,
  findStatementBinding,
  scriptNodesOfType,
} from "../../src/core/internal/script-index.ts";

async function parse(source: string) {
  const nodes: ScriptAstNode[] = [];
  const file = {
    path: "/fixture.ts",
    relativePath: "fixture.ts",
    text: source,
    scriptAst: parseScript("fixture.ts", source),
  } as SourceFileHandle;
  await runVisitor({ Program: (node) => void nodes.push(node) }, file);
  const [program] = nodes;
  if (!program) throw new Error("runVisitor visited no Program");
  return program;
}

test("script-index names every binding shape a scope declares", async () => {
  const program = await parse(
    [
      "import a, { b as c, type d } from 'x';",
      "import * as e from 'y';",
      "export const { f, g: [h = 1], ...i } = z;",
      "export function j(k, { l }) { var m; { var n; } function o() { var p; } }",
      "export default class Q {}",
      "class R { constructor(private s: number, t = 1) {} }",
      "namespace S.T { export const u = 1 }",
      "namespace V { export type W = 1 }",
      "declare namespace X { const y: 1 }",
      "enum Y {}",
      "import Z = require('z');",
      "for (const aa of bb) {}",
      "switch (cc) { case 1: let dd; }",
    ].join("\n"),
  );
  const statementNames = (scope: ScriptAstNode, names: string[]) =>
    names.map((name) => `${name}:${findStatementBinding(scope, name)?.type ?? null}`);
  expect(statementNames(program, [..."acdefhijQRSVXYZ"].concat(["aa", "dd", "u", "missing"])))
    .toMatchInlineSnapshot(`
    [
      "a:ImportDefaultSpecifier",
      "c:ImportSpecifier",
      "d:ImportSpecifier",
      "e:ImportNamespaceSpecifier",
      "f:VariableDeclarator",
      "h:VariableDeclarator",
      "i:VariableDeclarator",
      "j:FunctionDeclaration",
      "Q:ClassDeclaration",
      "R:ClassDeclaration",
      "S:TSModuleDeclaration",
      "V:null",
      "X:null",
      "Y:TSEnumDeclaration",
      "Z:TSImportEqualsDeclaration",
      "aa:null",
      "dd:null",
      "u:null",
      "missing:null",
    ]
  `);
  const fn = scriptNodesOfType(program, "FunctionDeclaration")[0];
  expect([..."kmnp"].map((name) => `${name}:${findFunctionVar(fn.body, name)?.type ?? null}`))
    .toMatchInlineSnapshot(`
    [
      "k:null",
      "m:VariableDeclarator",
      "n:VariableDeclarator",
      "p:null",
    ]
  `);
  const params = scriptNodesOfType(program, "FunctionDeclaration", "FunctionExpression").flatMap(
    (node) => node.params.map((param: ScriptAstNode) => patternNames(param)),
  );
  expect(params).toMatchInlineSnapshot(`
    [
      [
        "k",
      ],
      [
        "l",
      ],
      [
        "s",
      ],
      [
        "t",
      ],
    ]
  `);
  const loops = scriptNodesOfType(program, "ForOfStatement", "SwitchStatement");
  expect(loops.map((loop) => statementNames(loop, ["aa", "dd"]))).toMatchInlineSnapshot(`
    [
      [
        "aa:VariableDeclarator",
        "dd:null",
      ],
      [
        "aa:null",
        "dd:VariableDeclarator",
      ],
    ]
  `);
});
