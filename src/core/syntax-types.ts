// Script, SFC and template syntax types that visitors receive. `primitives.ts` re-exports them.
import type { Comment, Node as OxcNode, Program } from "oxc-parser";
import type { SourceRange } from "./primitives.js";

export interface SfcBlockHashes {
  template?: string;
  script?: string;
  scriptSetup?: string;
  styles: string[];
  custom: string[];
}

export interface SfcHandle {
  file: string;
  source: string;
  hash: string;
  descriptor: unknown;
  blockHashes: SfcBlockHashes;
  /** The inline HTML `<template>` as a compiler-dom AST, or `null` for `src` or non-HTML templates. */
  getTemplateAst(): TemplateRootNode | null;
  getScriptAst(kind?: "script" | "scriptSetup" | "merged"): ScriptProgram | null;
  offsetToPosition(offset: number): SourceRange;
  blockOffsetToFileOffset(block: "template" | "script" | "scriptSetup", offset: number): number;
}

/** A parsed script: the oxc `Program` with the comments of its source. */
export type ScriptProgram = Program & { comments: Comment[] };

/** An ESTree script node as produced by oxc-parser, the parser behind every script AST. */
export type ScriptAstNode = OxcNode;
export type ScriptAstNodeType = ScriptAstNode["type"];
/** The script node for one ESTree type, such as `ScriptAstNodeOf<"CallExpression">`. */
export type ScriptAstNodeOf<T extends ScriptAstNodeType> = Extract<ScriptAstNode, { type: T }>;

/**
 * Script node visitors keyed by ESTree node type, the shape ESLint and oxlint use.
 * `"<Type>:exit"` runs after the node's children.
 */
export type ScriptVisitor = {
  [T in ScriptAstNodeType]?: (node: ScriptAstNodeOf<T>) => void;
} & {
  [T in ScriptAstNodeType as `${T}:exit`]?: (node: ScriptAstNodeOf<T>) => void;
};

/** A compiler-dom source position. `offset` is an SFC offset; `line` and `column` start at 1. */
interface TemplatePosition {
  offset: number;
  line: number;
  column: number;
}

/** A compiler-dom source location. `source` is the raw SFC text it covers. */
export interface TemplateSourceLocation {
  start: TemplatePosition;
  end: TemplatePosition;
  source: string;
}

/**
 * A compiler-dom expression: a directive value, a directive argument or modifier, or the
 * content of an interpolation. `content` is the decoded text; parse it with
 * `ctx.helpers.parseTemplateExpression`.
 */
export interface TemplateExpressionNode {
  type: 4;
  content: string;
  /** `true` for static directive arguments and modifiers, such as `href` in `:href`. */
  isStatic: boolean;
  loc: TemplateSourceLocation;
}

export interface TemplateRootNode {
  type: 0;
  source: string;
  children: TemplateChildNode[];
  loc: TemplateSourceLocation;
}

export interface TemplateElementNode {
  type: 1;
  /** The tag as written, such as `button`, `NuxtLink`, or `router-view`. */
  tag: string;
  /** 0 element, 1 component, 2 `<slot>`, 3 `<template>` with a directive. */
  tagType: 0 | 1 | 2 | 3;
  ns: number;
  props: Array<TemplateAttributeNode | TemplateDirectiveNode>;
  children: TemplateChildNode[];
  isSelfClosing?: boolean;
  loc: TemplateSourceLocation;
}

export interface TemplateTextNode {
  type: 2;
  content: string;
  loc: TemplateSourceLocation;
}

export interface TemplateCommentNode {
  type: 3;
  content: string;
  loc: TemplateSourceLocation;
}

export interface TemplateInterpolationNode {
  type: 5;
  content: TemplateExpressionNode;
  loc: TemplateSourceLocation;
}

/** A static attribute such as `alt="Logo"`. */
export interface TemplateAttributeNode {
  type: 6;
  name: string;
  nameLoc: TemplateSourceLocation;
  value: TemplateTextNode | undefined;
  loc: TemplateSourceLocation;
}

/** A directive. Shorthands are normalized: `:href`, `@click`, and `#default` are `bind`, `on`, and `slot`. */
export interface TemplateDirectiveNode {
  type: 7;
  name: string;
  /** The attribute name as written, such as `:href.camel` or `v-on:click`. */
  rawName?: string;
  exp: TemplateExpressionNode | undefined;
  arg: TemplateExpressionNode | undefined;
  modifiers: TemplateExpressionNode[];
  forParseResult?: {
    source: TemplateExpressionNode;
    value: TemplateExpressionNode | undefined;
    key: TemplateExpressionNode | undefined;
    index: TemplateExpressionNode | undefined;
  };
  loc: TemplateSourceLocation;
}

export type TemplateChildNode =
  | TemplateElementNode
  | TemplateTextNode
  | TemplateCommentNode
  | TemplateInterpolationNode;
export type TemplateParentNode = TemplateRootNode | TemplateElementNode;
export type TemplateAstNode =
  | TemplateRootNode
  | TemplateChildNode
  | TemplateAttributeNode
  | TemplateDirectiveNode;

/** Template visitor keys and the node each one receives. */
export interface TemplateNodeKinds {
  root: TemplateRootNode;
  element: TemplateElementNode;
  attribute: TemplateAttributeNode;
  directive: TemplateDirectiveNode;
  text: TemplateTextNode;
  interpolation: TemplateInterpolationNode;
  comment: TemplateCommentNode;
}
export type TemplateNodeKind = keyof TemplateNodeKinds;

/** The second visitor argument: the owning element for props, the parent for children. */
export interface TemplateNodeParents {
  root: undefined;
  element: TemplateParentNode;
  attribute: TemplateElementNode;
  directive: TemplateElementNode;
  text: TemplateParentNode;
  interpolation: TemplateParentNode;
  comment: TemplateParentNode;
}

/**
 * Template node visitors keyed by compiler-dom node kind. An element's attributes and
 * directives are visited in source order before its children. `"<kind>:exit"` runs after the
 * node's props and children.
 */
export type TemplateVisitor = {
  [K in TemplateNodeKind]?: (node: TemplateNodeKinds[K], parent: TemplateNodeParents[K]) => void;
} & {
  [K in TemplateNodeKind as `${K}:exit`]?: (
    node: TemplateNodeKinds[K],
    parent: TemplateNodeParents[K],
  ) => void;
};
