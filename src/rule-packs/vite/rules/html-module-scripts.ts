import { walkAstFacts } from "../../../core/internal/facts.js";
import { parseSfcFile } from "../../../core/internal/sfc.js";
import type { Program } from "oxc-parser";
import { isNodeOf, unwrapExpression, TYPE_AND_PARENS, type Node } from "../../../core/ast.js";

export interface ImportSite {
  specifier: string;
  start: number;
  end: number;
}

export function importSites(program: Program): ImportSite[] {
  const sites: ImportSite[] = [];
  const add = (source: Node) => {
    if (source.type === "Literal" && typeof source.value === "string")
      sites.push({ specifier: source.value, start: source.start, end: source.end });
  };
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      const typeOnly =
        statement.importKind === "type" ||
        (statement.specifiers.length > 0 &&
          statement.specifiers.every(
            (item) => item.type === "ImportSpecifier" && item.importKind === "type",
          ));
      if (!typeOnly) add(statement.source);
    }
    if (statement.type === "ExportAllDeclaration" && statement.exportKind !== "type")
      add(statement.source);
    if (
      statement.type === "ExportNamedDeclaration" &&
      statement.source &&
      statement.exportKind !== "type" &&
      !(
        statement.specifiers.length > 0 &&
        statement.specifiers.every((item) => item.exportKind === "type")
      )
    )
      add(statement.source);
  }
  walkAstFacts(program, (node) => {
    if (isNodeOf(node, "ImportExpression")) add(unwrapExpression(node.source, TYPE_AND_PARENS));
  });
  return sites;
}

export async function htmlModuleScripts(page: string, html: string) {
  const scripts: ({ src: string } | { text: string; offset: number })[] = [];
  if (!/module/i.test(html)) return scripts;
  const prefix = "<template>";
  const { descriptor } = await parseSfcFile(page, `${prefix}${html}</template>`);
  const visit = (
    node: NonNullable<NonNullable<typeof descriptor.template>["ast"]>["children"][number],
  ) => {
    if (node.type !== 1) return;
    const tag = node.tag.toLowerCase();
    if (
      [
        "template",
        "noscript",
        "textarea",
        "title",
        "style",
        "xmp",
        "iframe",
        "noembed",
        "noframes",
      ].includes(tag)
    )
      return;
    if (tag !== "script") {
      node.children.forEach(visit);
      return;
    }
    const attribute = (name: string) =>
      node.props.find((prop) => prop.type === 6 && prop.name.toLowerCase() === name);
    const type = attribute("type");
    if (type?.type !== 6 || type.value?.content !== "module") return;
    const src = attribute("src");
    if (src?.type === 6) {
      if (src.value?.content) scripts.push({ src: src.value.content });
      return;
    }
    const inline = node.children.at(0);
    if (inline?.type === 2)
      scripts.push({ text: inline.loc.source, offset: inline.loc.start.offset - prefix.length });
  };
  descriptor.template?.ast?.children.forEach(visit);
  return scripts;
}
