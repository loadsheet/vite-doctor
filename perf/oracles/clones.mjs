// Oracle for TS0023: hashes the text of every module-level function body, with comments and
// whitespace removed. It reads no bindings or types and does not group by name, so it can report
// groups the Rule rejects (a body that closes over different registries) and miss groups the
// Rule accepts (a copy that renamed a local). The gap in both directions is the check.
//
// node perf/oracles/clones.mjs <project-root> [--min-tokens 12] [--json]
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "oxc-parser";

const skipDirectories = new Set(["node_modules", "dist", ".git", ".nuxt", ".output", "coverage"]);
const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const testFile =
  /(?:^|\/)(?:tests?|__tests__|test-utils|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const args = process.argv.slice(2);
const root = args.find(
  (arg) => !arg.startsWith("--") && args[args.indexOf(arg) - 1] !== "--min-tokens",
);
if (!root) throw new Error("usage: clones.mjs <project-root> [--min-tokens 12] [--json]");
const minTokens = Number(args[args.indexOf("--min-tokens") + 1]) || 12;

function* files(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirectories.has(entry.name)) yield* files(join(directory, entry.name));
    } else if (sourceFile.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) {
      yield join(directory, entry.name);
    }
  }
}

function functionsOf(statement) {
  const declaration =
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
      ? statement.declaration
      : statement;
  if (declaration?.type === "FunctionDeclaration" && declaration.id && declaration.body)
    return [{ name: declaration.id.name, fn: declaration }];
  if (declaration?.type !== "VariableDeclaration") return [];
  return declaration.declarations.flatMap(({ id, init }) =>
    id.type === "Identifier" &&
    (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
      ? [{ name: id.name, fn: init }]
      : [],
  );
}

const groups = new Map();
for (const file of files(root)) {
  const path = relative(root, file);
  if (testFile.test(path)) continue;
  const text = readFileSync(file, "utf8");
  const { program, comments } = parseSync(file, text);
  for (const statement of program.body) {
    for (const { name, fn } of functionsOf(statement)) {
      let body = text.slice(fn.body.start, fn.body.end);
      for (const comment of comments.toSorted((a, b) => b.start - a.start)) {
        if (comment.start >= fn.body.start && comment.end <= fn.body.end)
          body =
            body.slice(0, comment.start - fn.body.start) +
            " " +
            body.slice(comment.end - fn.body.start);
      }
      const tokens = body.match(/[\p{L}\p{N}_$]+|\S/gu) ?? [];
      if (tokens.length < minTokens) continue;
      const hash = createHash("sha256").update(tokens.join(" ")).digest("hex").slice(0, 12);
      const group = groups.get(hash) ?? [];
      group.push({ file: path, name, line: text.slice(0, fn.start).split("\n").length });
      groups.set(hash, group);
    }
  }
}

const clones = [...groups.values()].filter((group) => group.length > 1);
const copies = clones.reduce((total, group) => total + group.length - 1, 0);
if (args.includes("--json"))
  console.log(JSON.stringify({ groups: clones.length, copies, clones }, null, 2));
else {
  for (const group of clones)
    console.log(group.map((item) => `${item.file}:${item.line} ${item.name}`).join("\n  = "), "\n");
  console.log(`${clones.length} groups, ${copies} copies`);
}
