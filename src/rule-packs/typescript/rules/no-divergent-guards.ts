import { createHash } from "node:crypto";
import { createRule, type RuleContext } from "../../../core/index.js";
import {
  TYPE_AND_PARENS,
  isNode,
  isNodeOf,
  staticString,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";
import { analyzeScript, scopeDialect } from "../../../core/internal/script-scope.js";
import { diagnostics } from "../diagnostics.js";

const ruleId = "typescript/strict/no-divergent-guards";

const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const declarationFile = /\.d\.[cm]?ts$/;
const testPath = /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const equality = new Set(["===", "!==", "==", "!="]);

interface Guard {
  file: string;
  relativePath: string;
  name: string;
  /** Parameter and return type text: guards with different signatures are different functions. */
  signature: string;
  /** Every conjunct of the returned expression, written with the parameter named `value`. */
  atoms: string[];
  nameStart: number;
  nameEnd: number;
}

type GuardIndex = Map<string, Guard[]>;

export const noDivergentGuards = createRule({
  meta: {
    id: ruleId,
    title: "Same-name guards that accept different inputs",
    description:
      "Report a module-level guard that shares its name and signature with guards elsewhere in the project but checks different things, such as an `isRecord` that accepts arrays next to one that rejects them. It also reads test files. Opt-in: no Preset turns it on.",
    why: "Two guards with one name read as one contract. When one accepts an array or `undefined` that the other rejects, the same value passes in one package and fails in the next, and a test that defines its own copy checks a contract the code does not have. Doctor reads only guards made of conjuncts it understands, such as `typeof`, null checks and `Array.isArray`, so a guard it cannot read is never reported.",
    recommendedReplacement:
      "Import the guard the Diagnostic names instead of defining another one. If the difference is on purpose, give the function a name that says what it accepts.",
    examples: [
      {
        title: "Test guard that accepts arrays",
        language: "ts",
        invalid:
          "// test/replies.test.ts\nconst isRecord = (value: unknown): value is Record<string, unknown> =>\n  typeof value === 'object' && value !== null\n\n// src/object.ts rejects arrays\nexport const isRecord = (value: unknown): value is Record<string, unknown> =>\n  typeof value === 'object' && value !== null && !Array.isArray(value)",
        valid: "// test/replies.test.ts\nimport { isRecord } from '../src/object.js'",
      },
    ],
    category: "strict",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: false,
    includeTestFiles: true,
    reportScope: "project",
    cacheScope: "none",
    requires: { script: true, crossFile: true },
    requiresContext: ["cross-file"],
    consumesEvidence: ["ast"],
    cost: "large",
    aiGeneratedCodeRisk: "high",
  },
  async create(ctx) {
    if (!sourceFile.test(ctx.file.path) || declarationFile.test(ctx.file.path)) return;
    const own = readGuards(ctx.file.path, ctx.project.root, ctx.file.text);
    if (!own.length) return;
    const index = await guardIndex(ctx);
    return {
      Program() {
        for (const guard of own) reportDivergence(ctx, guard, index);
      },
    };
  },
});

function guardIndex(ctx: RuleContext): Promise<GuardIndex> {
  const key = "typescript:guard-index";
  const cached = ctx.cache.get<Promise<GuardIndex>>(key);
  if (cached) return cached;
  const built = buildIndex(ctx);
  ctx.cache.set(key, built);
  return built;
}

async function buildIndex(ctx: RuleContext): Promise<GuardIndex> {
  const index: GuardIndex = new Map();
  const { files } = await ctx.inventory.importGraph();
  for (const file of files) {
    if (!sourceFile.test(file) || declarationFile.test(file)) continue;
    if (testPath.test(file.slice(ctx.project.root.length + 1))) continue;
    const text = ctx.fs.readText(file);
    if (text === undefined) continue;
    for (const guard of readGuards(file, ctx.project.root, text)) {
      const entry = index.get(guard.name);
      if (entry) entry.push(guard);
      else index.set(guard.name, [guard]);
    }
  }
  return index;
}

function reportDivergence(ctx: RuleContext, guard: Guard, index: GuardIndex): void {
  const others = (index.get(guard.name) ?? []).filter(
    (other) => other.file !== guard.file && other.signature === guard.signature,
  );
  const reference = plurality(others);
  if (!reference) return;
  const mine = new Set(guard.atoms);
  const theirs = new Set(reference.atoms);
  const missing = reference.atoms.filter((atom) => !mine.has(atom));
  const extra = guard.atoms.filter((atom) => !theirs.has(atom));
  if (!missing.length && !extra.length) return;

  const referenceText = ctx.fs.readText(reference.file);
  const referenceRange =
    referenceText === undefined
      ? undefined
      : ctx.helpers.rangeFromOffsets(
          reference.file,
          referenceText,
          reference.nameStart,
          reference.nameEnd,
        );
  const place = `${reference.relativePath}${referenceRange ? `:${referenceRange.line}` : ""}`;
  const range = ctx.helpers.rangeFromOffsets(
    ctx.file.path,
    ctx.file.text,
    guard.nameStart,
    guard.nameEnd,
  );
  const difference = [
    missing.length ? `does not check ${list(missing)}` : "",
    extra.length ? `also checks ${list(extra)}` : "",
  ].filter(Boolean);
  ctx.report(
    diagnostics.TS0024({
      why: `\`${guard.name}\` ${difference.join(" and ")}, unlike \`${reference.name}\` in ${place}, which ${others.length > 1 ? "most guards of this name" : "the other guard of this name"} match${others.length > 1 ? "" : "es"}. A value can pass one and fail the other, and nothing in either name says so.`,
      fix: `Import \`${reference.name}\` from ${place} instead of defining it again. If this guard should accept different values, rename it for what it accepts.`,
    }),
    {
      file: ctx.file.path,
      range,
      confidence: "heuristic-high",
      fingerprint: createHash("sha256")
        .update(`${ruleId}\0${guard.relativePath}\0${guard.name}\0${guard.atoms.join("\0")}`)
        .digest("hex"),
      related: referenceRange
        ? [
            {
              file: reference.file,
              range: referenceRange,
              message: `\`${reference.name}\` checks ${list(reference.atoms)}`,
            },
          ]
        : [],
      data: {
        name: guard.name,
        reference: { file: reference.relativePath, name: reference.name },
        missing,
        extra,
      },
      evidence: [
        {
          kind: "ast",
          file: ctx.file.path,
          range,
          summary: `Checks ${list(guard.atoms)}; the guard of the same name in ${place} checks ${list(reference.atoms)}.`,
        },
      ],
    },
  );
}

/** The guard whose set of checks most same-name guards share, or nothing when two sets tie. */
function plurality(guards: readonly Guard[]): Guard | undefined {
  const groups = new Map<string, Guard[]>();
  for (const guard of guards) {
    const key = JSON.stringify(guard.atoms.toSorted());
    const group = groups.get(key);
    if (group) group.push(guard);
    else groups.set(key, [guard]);
  }
  const ranked = [...groups.values()].toSorted((a, b) => b.length - a.length);
  if (!ranked.length || (ranked[1] && ranked[1].length === ranked[0].length)) return undefined;
  return ranked[0].toSorted((a, b) => a.relativePath.localeCompare(b.relativePath))[0];
}

function list(atoms: readonly string[]): string {
  return atoms.map((atom) => `\`${atom}\``).join(", ");
}

/** The module-level guards of one file: one parameter, and a body that is one `&&` chain of known checks. */
function readGuards(file: string, root: string, text: string): Guard[] {
  const scope = analyzeScript(text, scopeDialect(file, true));
  if (!scope) return [];
  const relativePath = file.slice(root.length + 1);
  const guards: Guard[] = [];
  for (const statement of scope.ast.body) {
    const declaration =
      (statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportDefaultDeclaration") &&
      "declaration" in statement
        ? statement.declaration
        : statement;
    if (!declaration) continue;
    for (const { fn, id } of declaredFunctions(declaration)) {
      const parameter = fn.params.length === 1 ? fn.params[0] : undefined;
      if (parameter?.type !== "Identifier") continue;
      const returned = returnedExpression(fn);
      const atoms = returned && conjuncts(returned, parameter.name);
      if (!atoms?.length) continue;
      guards.push({
        file,
        relativePath,
        name: id.name,
        signature: signatureOf(text, fn, parameter),
        atoms,
        nameStart: id.start,
        nameEnd: id.end,
      });
    }
  }
  return guards;
}

type FunctionLike = NodeOf<
  "FunctionDeclaration" | "ArrowFunctionExpression" | "FunctionExpression"
>;

function declaredFunctions(
  declaration: Node,
): Array<{ fn: FunctionLike; id: NodeOf<"Identifier"> }> {
  if (declaration.type === "FunctionDeclaration") {
    return declaration.id ? [{ fn: declaration, id: declaration.id }] : [];
  }
  if (declaration.type !== "VariableDeclaration") return [];
  return declaration.declarations.flatMap(({ id, init }) =>
    id.type === "Identifier" &&
    (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
      ? [{ fn: init, id }]
      : [],
  );
}

function signatureOf(text: string, fn: FunctionLike, parameter: NodeOf<"Identifier">): string {
  const annotation = Reflect.get(parameter, "typeAnnotation");
  const returnType = fn.returnType;
  const slice = (node: unknown) =>
    isNode(node) ? text.slice(node.start, node.end).replaceAll(/\s+/g, "") : "";
  return `${slice(annotation)}=>${slice(returnType).replaceAll(parameter.name, "value")}`;
}

function returnedExpression(fn: FunctionLike): Node | undefined {
  const { body } = fn;
  if (!body) return undefined;
  if (body.type !== "BlockStatement") return body;
  const [only] = body.body;
  return body.body.length === 1 && only.type === "ReturnStatement"
    ? (only.argument ?? undefined)
    : undefined;
}

/** Writes each `&&` operand as a check on `value`, or returns nothing when one is not a known check. */
function conjuncts(expression: Node, parameter: string): string[] | undefined {
  const node = unwrapExpression(expression, TYPE_AND_PARENS);
  if (node.type === "LogicalExpression" && node.operator === "&&") {
    const left = conjuncts(node.left, parameter);
    const right = conjuncts(node.right, parameter);
    return left && right ? [...left, ...right] : undefined;
  }
  const atom = atomOf(node, parameter);
  return atom ? [atom] : undefined;
}

function atomOf(node: Node, parameter: string): string | undefined {
  const isParameter = (candidate: Node | null | undefined) => {
    const inner = unwrapExpression(candidate, TYPE_AND_PARENS);
    return inner?.type === "Identifier" && inner.name === parameter;
  };
  if (isParameter(node)) return "value";
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = unwrapExpression(node.argument, TYPE_AND_PARENS);
    return isArrayCheck(inner, isParameter) ? "!Array.isArray(value)" : undefined;
  }
  if (isArrayCheck(node, isParameter)) return "Array.isArray(value)";
  if (node.type !== "BinaryExpression" || !equality.has(node.operator)) return undefined;
  const sides: Array<[Node, Node]> = [
    [node.left, node.right],
    [node.right, node.left],
  ];
  for (const [subject, other] of sides) {
    const left = unwrapExpression(subject, TYPE_AND_PARENS);
    const right = unwrapExpression(other, TYPE_AND_PARENS);
    if (
      isNodeOf(left, "UnaryExpression") &&
      left.operator === "typeof" &&
      isParameter(left.argument)
    ) {
      const kind = staticString(right, TYPE_AND_PARENS);
      if (kind !== undefined) return `typeof value ${node.operator} ${JSON.stringify(kind)}`;
    }
    if (isParameter(left)) {
      if (isNodeOf(right, "Literal") && right.value === null && right.raw === "null")
        return `value ${node.operator} null`;
      if (isNodeOf(right, "Identifier") && right.name === "undefined")
        return `value ${node.operator} undefined`;
    }
  }
  return undefined;
}

function isArrayCheck(
  node: Node | undefined,
  isParameter: (candidate: Node | null | undefined) => boolean,
): boolean {
  if (node?.type !== "CallExpression" || node.arguments.length !== 1) return false;
  const { callee } = node;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Array" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "isArray" &&
    isParameter(node.arguments[0])
  );
}
