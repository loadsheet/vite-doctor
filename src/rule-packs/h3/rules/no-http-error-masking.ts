import { autoImportsH3, createRule, isFunctionNode, isH3HandlerFile, report } from "./shared.js";
import {
  parentOf,
  unwrapExpression,
  TYPE_AND_PARENS,
  type Node,
  type NodeOf,
} from "../../../core/ast.js";
import { catchOutcomes } from "./no-http-error-masking/control-flow.js";
import { enclosingPaths } from "./no-http-error-masking/enclosing.js";
import { outcomes } from "./no-http-error-masking/evaluate.js";
import {
  h3RuntimeMajor,
  isH3Reference,
  moduleBindings,
} from "./no-http-error-masking/http-errors.js";
import { type Path, analysisLimit, errorStatus } from "./no-http-error-masking/paths.js";
import {
  declaredFunctions,
  lexicalBindings,
  stableConditions,
} from "./no-http-error-masking/scope.js";

const ruleId = "h3/errors/no-http-error-masking";
export const noHttpErrorMasking = createRule({
  meta: {
    id: "h3/errors/no-http-error-masking",
    description: "Report local intentional 4xx H3 errors replaced by HTTP 500 in a catch.",
    why: "Replacing an intentional client error with HTTP 500 hides the response contract from callers.",
    recommendedReplacement: "Rethrow H3 errors before converting unexpected failures to HTTP 500.",
    examples: [
      {
        title: "Preserve intentional H3 errors",
        language: "ts",
        invalid:
          "try { throw createError({ statusCode: 401 }) } catch { throw createError({ statusCode: 500 }) }",
        valid:
          "try { throw createError({ statusCode: 401 }) } catch (error) { if (isError(error)) throw error; throw createError({ statusCode: 500 }) }",
      },
      {
        title: "Preserve intentional H3 v2 errors",
        language: "ts",
        invalid:
          "try { throw new HTTPError({ status: 401 }) } catch { throw new HTTPError({ status: 500 }) }",
        valid:
          "try { throw new HTTPError({ status: 401 }) } catch (error) { if (HTTPError.isError(error)) throw error; throw new HTTPError({ status: 500 }) }",
      },
    ],
    title: "Preserve intentional HTTP errors in h3 handlers",
    category: "request",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://h3.dev/guide/api/error",
    requires: { script: true },
  },
  create(ctx) {
    if (!isH3HandlerFile(ctx)) return;
    return {
      TryStatement(node: NodeOf<"TryStatement">) {
        const handler = node.handler;
        if (!handler) return;
        let enclosing: Node = node;
        let enclosingFunction = parentOf(enclosing);
        while (enclosingFunction && !isFunctionNode(enclosingFunction)) {
          enclosing = enclosingFunction;
          enclosingFunction = parentOf(enclosing);
        }
        const handlerCall = parentOf(enclosingFunction);
        const conditions = stableConditions(enclosing);
        let root: Node = node;
        for (let parent = parentOf(root); parent; parent = parentOf(root)) root = parent;
        const lexical = lexicalBindings(root);
        const h3Major = h3RuntimeMajor(ctx);
        const autoImports = autoImportsH3(ctx);
        const initial: Path = {
          outcome: "normal",
          h3Major,
          autoImports,
          budget: { remaining: 4096 },
          conditions: new Map(),
          resolveBinding: lexical.resolve,
          functions: declaredFunctions(lexical),
          ...moduleBindings(root, enclosingFunction, lexical.resolve),
          asyncBody: Boolean(
            enclosingFunction?.async ||
            (handlerCall?.type === "CallExpression" &&
              handlerCall.arguments.some((argument) => argument === enclosingFunction) &&
              ["defineEventHandler", "eventHandler"].some((name) =>
                isH3Reference(
                  unwrapExpression(handlerCall.callee, TYPE_AND_PARENS),
                  name,
                  lexical.resolve,
                  autoImports,
                ),
              )),
          ),
        };
        let candidate: Path | undefined;
        try {
          candidate = enclosingPaths(node, initial, conditions)
            .flatMap((path) => outcomes(node.block, path, new Map(), conditions))
            .find((path) => {
              if (typeof path.outcome !== "number" || path.outcome < 400 || path.outcome >= 500)
                return false;
              const caught = catchOutcomes(handler, path, new Map(), conditions);
              return caught.some((result) => {
                if (result.outcome !== 500 && result.outcome !== "server-error") return false;
                if (!node.finalizer) return true;
                return outcomes(node.finalizer, result, new Map(), conditions).some((final) => {
                  if (final.outcome !== "normal") return false;
                  if (!result.value || !("error" in result.value)) return true;
                  const status = errorStatus(result.value.error, final);
                  return status === 500 || status === "server-error";
                });
              });
            });
        } catch (error) {
          // Incomplete path exploration cannot prove that an HTTP error is masked.
          if (error === analysisLimit) return;
          throw error;
        }
        if (!candidate) return;
        const status = candidate.outcome;
        report(
          ctx,
          handler,
          ruleId,
          "warn",
          "request",
          `This catch turns an intentional HTTP ${status} error into a generic server failure.`,
          h3Major === undefined
            ? "Preserve H3 errors before converting unexpected failures to HTTP 500."
            : `Rethrow errors that pass ${h3Major >= 2 ? "HTTPError.isError(error)" : "isError(error)"} before converting unexpected failures to HTTP 500.`,
        );
      },
    };
  },
});
