import { parseSync, type Program } from "oxc-parser";
import {
  isNode,
  unwrapExpression,
  walk,
  PARENS,
  type Node,
  type NodeOf,
  isIdentifierNamed,
} from "../../../core/ast.js";
import { shadowsName } from "./bindings.js";
import { treeHas, isFunctionLike, accessName, stringLiteralText, outerParens } from "./nodes.js";
import { hasAncestor, isUnconditional } from "./unconditional.js";

export const declarationExtension = /\.d\.[cm]?ts$/;

export interface ImportEdge {
  specifier: string;
  start: number;
  end: number;
  kind: "runtime" | "types";
  required: boolean;
  typeReference?: boolean;
  probe?: boolean | "commonjs";
  resolutionOnly?: boolean;
  dynamic?: { handlesAbsence: boolean };
}

export interface ParsedModule {
  program: Program;
  text: string;
  comments: Array<{ type: string; start: number; end: number }>;
  lineStarts?: number[];
}

interface FileReference {
  fileName: string;
  pos: number;
  end: number;
}

const exportedDeclarationTypes: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
  "TSInterfaceDeclaration",
]);

export function parseModule(path: string, text: string): ParsedModule {
  const lang = declarationExtension.test(path)
    ? "dts"
    : path.endsWith(".tsx")
      ? "tsx"
      : /\.[cm]?ts$/.test(path)
        ? "ts"
        : "jsx";
  let source = text;
  for (let attempt = 0; ; attempt++) {
    // oxc keeps the full AST next to recoverable errors, so CommonJS-only syntax such as a
    // top-level return still yields every import edge when parsed in module mode.
    const result = parseSync(path, source, {
      lang,
      sourceType: "module",
      astType: "ts",
      preserveParens: true,
    });
    const offset = result.errors.at(0)?.labels.at(0)?.start;
    // Unrecoverable errors discard the whole program, while TypeScript recovers around the
    // broken statement (for example malformed declaration emit), so blank the failing line
    // without shifting offsets and parse again.
    if (result.program.body.length || offset === undefined || attempt === 16) {
      linkParents(result.program);
      return { program: result.program, text, comments: result.comments };
    }
    source = blankLine(source, offset);
  }
}

function blankLine(source: string, offset: number): string {
  let start = offset;
  while (start > 0 && !isLineBreak(source.charCodeAt(start - 1))) start--;
  let end = offset;
  while (end < source.length && !isLineBreak(source.charCodeAt(end))) end++;
  return source.slice(0, start) + " ".repeat(end - start) + source.slice(end);
}

// The reachability checks below mirror TypeScript's AST, which has no node for optional chains
// or for the export wrapper around declarations.
function linkParents(program: Program): void {
  const stack: Array<[Node, Node | undefined]> = [[program, undefined]];
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const [node, parent] = entry;
    // Reflect: oxc types Program's `parent` as null, and this walk writes every node's link.
    Reflect.set(node, "parent", parent);
    for (const key in node) {
      if (key === "parent") continue;
      const value: unknown = Reflect.get(node, key);
      const childParent =
        key === "declaration" &&
        (node.type === "ExportNamedDeclaration" ||
          (node.type === "ExportDefaultDeclaration" &&
            exportedDeclarationTypes.has(node.declaration.type)))
          ? parent
          : node;
      if (Array.isArray(value)) {
        const items: unknown[] = value;
        for (let index = 0; index < items.length; index++) {
          const item = items[index];
          if (isNode(item)) stack.push([(items[index] = unchain(item)), childParent]);
        }
      } else if (isNode(value)) {
        const child = unchain(value);
        Reflect.set(node, key, child);
        stack.push([child, childParent]);
      }
    }
  }
}

function unchain(node: Node): Node {
  return node.type === "ChainExpression" ? node.expression : node;
}

export function hasRuntimeModuleSyntax(program: Program): boolean {
  if (
    treeHas(
      program,
      (node) =>
        (node.type === "MetaProperty" && node.meta.name === "import") ||
        (node.type === "AwaitExpression" && !hasAncestor(node, isFunctionLike)),
    )
  )
    return true;
  return program.body.some((statement) => {
    switch (statement.type) {
      case "ImportDeclaration":
        return (
          statement.importKind !== "type" &&
          !(
            statement.specifiers.length > 0 &&
            statement.specifiers.every(
              (specifier) =>
                specifier.type === "ImportSpecifier" && specifier.importKind === "type",
            )
          )
        );
      case "ExportNamedDeclaration": {
        const declaration = statement.declaration;
        if (declaration)
          return (
            declaration.type !== "TSTypeAliasDeclaration" &&
            declaration.type !== "TSInterfaceDeclaration" &&
            declaration.type !== "TSImportEqualsDeclaration" &&
            !declaration.declare
          );
        return (
          statement.exportKind !== "type" &&
          !(
            statement.specifiers.length > 0 &&
            statement.specifiers.every((specifier) => specifier.exportKind === "type")
          )
        );
      }
      case "ExportAllDeclaration":
        return statement.exportKind !== "type";
      case "ExportDefaultDeclaration":
        return statement.declaration.type !== "TSInterfaceDeclaration";
      default:
        return false;
    }
  });
}

// Mirrors esbuild, which keeps an unresolvable `import()` for run time instead of failing the
// build only when directly awaited inside a `try` body of the same function or with a `.catch()` or two-argument `.then()`.
function handlesAbsence(node: NodeOf<"ImportExpression">): boolean {
  for (let target = outerParens(node); ;) {
    const member = target.parent;
    if (member?.type !== "MemberExpression" || member.object !== target) break;
    const name = accessName(member);
    const callee = outerParens(member);
    const call = callee.parent;
    if (call?.type !== "CallExpression" || call.callee !== callee) break;
    if (name === "catch" || (name === "then" && call.arguments.length > 1)) return true;
    if (name !== "then") break;
    target = outerParens(call);
  }
  const awaited = outerParens(node);
  if (awaited.parent?.type !== "AwaitExpression") return false;
  for (
    let child: Node = awaited, parent: Node | null | undefined = awaited.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (isFunctionLike(parent) || parent.type === "StaticBlock") return false;
    if (parent.type === "TryStatement" && parent.block === child) return true;
  }
  return false;
}

export function importEdges(
  parsed: ParsedModule,
  kind: "runtime" | "types",
  commonjs: boolean,
  explicitCommonjs: boolean,
  jsdocTypes: boolean,
): ImportEdge[] {
  const edges: ImportEdge[] = [];
  const supportsStaticImports = !explicitCommonjs;
  function add(
    source: Node | null | undefined,
    typeOnly: boolean,
    required: boolean,
    probe: boolean | "commonjs" = false,
    resolutionOnly = false,
  ) {
    const literal = unwrapExpression(source, PARENS);
    const specifier = stringLiteralText(literal);
    if (!literal || specifier === undefined) return;
    edges.push({
      specifier,
      start: literal.start,
      end: literal.end,
      kind: typeOnly ? "types" : kind,
      required: !typeOnly && required,
      probe,
      resolutionOnly,
    });
  }
  walk(parsed.program, (node) => {
    if (node.type === "ImportDeclaration") {
      const typeOnly =
        node.importKind === "type" ||
        (node.specifiers.length > 0 &&
          node.specifiers.every(
            (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type",
          ));
      if (typeOnly || supportsStaticImports) add(node.source, typeOnly, true);
    } else if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
      const typeOnly =
        node.exportKind === "type" ||
        (node.type === "ExportNamedDeclaration" &&
          node.specifiers.length > 0 &&
          node.specifiers.every((specifier) => specifier.exportKind === "type"));
      if (typeOnly || supportsStaticImports) add(node.source, typeOnly, true);
    } else if (
      node.type === "TSImportEqualsDeclaration" &&
      node.moduleReference.type === "TSExternalModuleReference"
    ) {
      add(node.moduleReference.expression, node.importKind === "type", true, "commonjs");
    } else if (node.type === "TSImportType") {
      add(node.source, true, false);
    } else if (node.type === "ImportExpression") {
      add(node.source, false, isUnconditional(node, true));
      const edge = edges.at(-1);
      if (edge?.start === unwrapExpression(node.source, PARENS).start)
        edge.dynamic = { handlesAbsence: handlesAbsence(node) };
    } else if (node.type === "CallExpression") {
      const member = node.callee;
      const memberName =
        accessName(member) ??
        (member.type === "MemberExpression" &&
        member.property.type === "Literal" &&
        typeof member.property.value === "string"
          ? member.property.value
          : undefined);
      const receiver = member.type === "MemberExpression" ? member.object : undefined;
      if (
        (commonjs && isIdentifierNamed(member, "require") && !shadowsName(node, "require")) ||
        (isIdentifierNamed(receiver, "module") &&
          memberName === "require" &&
          commonjs &&
          !shadowsName(node, "module"))
      )
        add(node.arguments.at(0), false, isUnconditional(node, false), "commonjs");
      else if (
        commonjs &&
        isIdentifierNamed(receiver, "require") &&
        memberName === "resolve" &&
        !shadowsName(node, "require")
      )
        add(node.arguments.at(0), false, isUnconditional(node, false), "commonjs", true);
      else if (
        !commonjs &&
        memberName === "resolve" &&
        receiver?.type === "MetaProperty" &&
        receiver.meta.name === "import" &&
        receiver.property.name === "meta"
      )
        add(node.arguments.at(0), false, isUnconditional(node, false), false, true);
    }
  });
  edges.sort((left, right) => left.start - right.start);
  for (const comment of jsdocTypes ? parsed.comments : []) {
    const text = parsed.text.slice(comment.start, comment.end);
    if (comment.type !== "Block" || !text.startsWith("/**")) continue;
    const imports = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
    for (let match; (match = imports.exec(text));) {
      const start = comment.start + match.index + match[0].indexOf(match[1]);
      edges.push({
        specifier: match[1],
        start,
        end: start + match[1].length,
        kind: "types",
        required: false,
      });
    }
  }
  const { types, paths } = referenceDirectives(parsed);
  for (const ref of types)
    edges.push({
      specifier: ref.fileName,
      start: ref.pos,
      end: ref.end,
      kind: "types",
      required: false,
      typeReference: true,
    });
  for (const ref of paths)
    edges.push({
      specifier: ref.fileName.startsWith(".") ? ref.fileName : `./${ref.fileName}`,
      start: ref.pos,
      end: ref.end,
      kind: "types",
      required: false,
    });
  return edges;
}

// Same leading-comment and `/// <reference />` matching as TypeScript's pragma scanner.
function referenceDirectives(parsed: ParsedModule): {
  types: FileReference[];
  paths: FileReference[];
} {
  const types: FileReference[] = [];
  const paths: FileReference[] = [];
  const { text } = parsed;
  let position = parsed.program.hashbang?.end ?? (text.charCodeAt(0) === 0xfeff ? 1 : 0);
  for (const comment of parsed.comments) {
    if (comment.end <= position) continue;
    if (!/^[\s\u0085\u200b]*$/.test(text.slice(position, comment.start))) break;
    position = comment.end;
    const value = text.slice(comment.start, comment.end);
    if (
      comment.type !== "Line" ||
      /^\/\/\/\s*<(\S+)\s.*?\/>/m.exec(value)?.[1]?.toLowerCase() !== "reference"
    )
      continue;
    const argument = (name: string) => {
      const match = new RegExp(`(\\s${name}\\s*=\\s*)(?:(?:'([^']*)')|(?:"([^"]*)"))`, "im").exec(
        value,
      );
      const fileName = match && (match[2] || match[3]);
      if (!fileName) return undefined;
      const pos = comment.start + match.index + match[1].length + 1;
      return { fileName, pos, end: pos + fileName.length };
    };
    if (argument("no-default-lib")?.fileName === "true") continue;
    const typesReference = argument("types");
    if (typesReference) types.push(typesReference);
    else if (!argument("lib")) {
      const pathReference = argument("path");
      if (pathReference) paths.push(pathReference);
    }
  }
  return { types, paths };
}

export function positionOf(
  parsed: ParsedModule,
  offset: number,
): { line: number; character: number } {
  const lineStarts = (parsed.lineStarts ??= computeLineStarts(parsed.text));
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (lineStarts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low, character: offset - lineStarts[low] };
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 13 && text.charCodeAt(index + 1) === 10) index++;
    if (isLineBreak(code)) starts.push(index + 1);
  }
  return starts;
}

function isLineBreak(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}
