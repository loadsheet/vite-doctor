// `ctx.helpers`: the helper object every Rule receives.
import type { DoctorHelpers } from "../../primitives.js";
import { lineColumnAt } from "../line-index.js";
import {
  findTemplateAttribute,
  findTemplateDirective,
  parseTemplateExpression,
} from "../template.js";
import { isNode, isNodeOf } from "../../ast.js";
import {
  getCalleeName,
  getNodeName,
  hasLocalBinding,
  isTypeofOperand,
  isTypeOnlyContext,
} from "./scope.js";
import { isClientOnlyExecutionContext } from "./guard-context.js";

export function createHelpers(): DoctorHelpers {
  return {
    rangeFromOffsets(file, source, start, end = start) {
      return { start, end, ...lineColumnAt(source, start) };
    },
    isInSetupLikeContext() {
      return false;
    },
    isClientOnlyExecutionContext(node, source, options) {
      return (
        isNode(node) &&
        isClientOnlyExecutionContext(node, {
          source,
          ...(options && "autoImports" in options ? { nuxt: options } : options),
        })
      );
    },
    isTypeOnlyContext(node) {
      return isTypeOnlyContext(node);
    },
    hasLocalBinding(node) {
      return hasLocalBinding(node);
    },
    isTypeofOperand(node) {
      return isTypeofOperand(node);
    },
    getNodeName(node) {
      return getNodeName(node);
    },
    getCalleeName(node) {
      return getCalleeName(node);
    },
    isCall(node, name) {
      return isNodeOf(node, "CallExpression") && (!name || getCalleeName(node) === name);
    },
    report(ctx, node, diagnostic, metadata) {
      ctx.report(diagnostic, {
        ...metadata,
        file: metadata.file ?? ctx.file.path,
        range: metadata.range ?? (node ? ctx.range(node) : undefined),
      });
    },
    hasVueDirective(element, name, argument) {
      return findTemplateDirective(element, name, argument) !== undefined;
    },
    hasVueAttribute(element, name) {
      return findTemplateAttribute(element, name) !== undefined;
    },
    getStaticVueAttributeValue(element, name) {
      return findTemplateAttribute(element, name)?.value?.content ?? null;
    },
    parseTemplateExpression,
    isNuxtServerFile(relativePath) {
      return relativePath.startsWith("server/") || relativePath.startsWith("app/server/");
    },
    isLikelyEventHandler(text, offset) {
      const before = text.slice(Math.max(0, offset - 180), offset);
      return /function\s+on[A-Z]\w+|const\s+on[A-Z]\w+\s*=|@click|v-on:click|addEventListener/.test(
        before,
      );
    },
  };
}
