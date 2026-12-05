import { createRule } from "../../../core/index.js";
import type { Node } from "../../../core/ast.js";
import { eachClosedFunction, isOptionalParameter, parameterIdentifier } from "./caller-sets.js";
import { isTypeScriptSource, report } from "./shared.js";

const defaultRuleId = "typescript/evidence/no-dead-parameter-default";
const unpassedRuleId = "typescript/evidence/no-unpassed-parameter";

function hasDefaultOrIsOptional(parameter: Node | undefined): boolean {
  return parameter?.type === "AssignmentPattern" || isOptionalParameter(parameter);
}

function excerpt(text: string, node: Node): string {
  const source = text.slice(node.start, node.end).replace(/\s+/g, " ");
  return source.length > 50 ? `${source.slice(0, 47)}...` : source;
}

function callsTo(
  set: { name: string; calls: readonly unknown[] },
  single: string,
  plural: string,
): string {
  return set.calls.length === 1
    ? `the one call to \`${set.name}\` ${single}`
    : `all ${set.calls.length} calls to \`${set.name}\` ${plural}`;
}

export const noDeadParameterDefault = createRule({
  meta: {
    id: defaultRuleId,
    title: "Remove a parameter default that every call overrides",
    description:
      "Report a default value on a parameter of a function whose callers Doctor can list, when every call passes a value that is not undefined.",
    why: "A default only runs when a call passes `undefined` or nothing. If every caller passes a value, the default is dead code that reads as a supported way to call the function, and a reader or an agent keeps it alive. The function must not be exported, never be read as a value, have no spread call, and have a call that can run. An explicit `undefined`, a name that may be `undefined`, or a call that passes nothing at that position keeps the default. A declared parameter type counts as proof only when the project's tsconfig turns on `strictNullChecks`.",
    recommendedReplacement:
      "Delete the default and make the parameter required, so TypeScript checks the next caller.",
    examples: [
      {
        title: "Every call passes the memo",
        language: "ts",
        invalid:
          "function copy(value: unknown, memo = new WeakMap()) { return memo.get(value as object) }\ncopy(a, new WeakMap())\ncopy(b, new WeakMap())",
        valid:
          "function copy(value: unknown, memo: WeakMap<object, unknown>) { return memo.get(value as object) }\ncopy(a, new WeakMap())\ncopy(b, new WeakMap())",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vite-doctor.onmax.me/typescript#remove-parameters-no-call-uses",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    return {
      Program(program) {
        eachClosedFunction(
          ctx,
          program,
          (fn) => fn.params.some((parameter) => parameter.type === "AssignmentPattern"),
          (fn, set, sets) => {
            fn.params.forEach((parameter, index) => {
              if (parameter.type !== "AssignmentPattern") return;
              const overridden = set.calls.every((call) => {
                const passed = sets.argument(call, index);
                return (
                  passed !== undefined &&
                  passed.type !== "SpreadElement" &&
                  sets.facts(passed).notUndefined
                );
              });
              if (!overridden) return;
              const name =
                parameterIdentifier(parameter)?.name ?? excerpt(ctx.file.text, parameter.left);
              report(
                ctx,
                parameter.right,
                defaultRuleId,
                `The default of \`${name}\` (\`${excerpt(ctx.file.text, parameter.right)}\`) never runs: ${callsTo(set, "passes", "pass")} a value that is not undefined.`,
                `Delete the default and make \`${name}\` a required parameter.`,
              );
            });
          },
        );
      },
    };
  },
});

export const noUnpassedParameter = createRule({
  meta: {
    id: unpassedRuleId,
    title: "Remove an option that no call passes",
    description:
      "Report an optional parameter, or one with a default, that no call of a function whose callers Doctor can list passes.",
    why: "A parameter that no call passes always holds its default, or `undefined`. It reads as a supported option, keeps a branch alive in the body, and gives the next caller a way to misuse the function. The function must not be exported, never be read as a value, have no spread call, and have a call that can run.",
    recommendedReplacement:
      "Remove the parameter and use its default value where the body reads it.",
    examples: [
      {
        title: "No call passes the second argument",
        language: "ts",
        invalid:
          "function format(value: string, upper = false) { return upper ? value.toUpperCase() : value }\nformat(a)\nformat(b)",
        valid: "function format(value: string) { return value }\nformat(a)\nformat(b)",
      },
    ],
    category: "evidence",
    severity: "warn",
    confidence: "heuristic-high",
    fixable: "suggestion",
    docsUrl: "https://vite-doctor.onmax.me/typescript#remove-parameters-no-call-uses",
    requires: { script: true },
    aiGeneratedCodeRisk: "high",
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    return {
      Program(program) {
        eachClosedFunction(
          ctx,
          program,
          (fn) => fn.params.some(hasDefaultOrIsOptional),
          (fn, set) => {
            fn.params.forEach((parameter, index) => {
              if (!hasDefaultOrIsOptional(parameter)) return;
              if (!set.calls.every((call) => call.arguments.length <= index)) return;
              const name =
                parameterIdentifier(parameter)?.name ?? excerpt(ctx.file.text, parameter);
              const fallback =
                parameter.type === "AssignmentPattern"
                  ? ` and always takes its default, \`${excerpt(ctx.file.text, parameter.right)}\``
                  : " and is always undefined";
              report(
                ctx,
                parameter,
                unpassedRuleId,
                `\`${name}\` is an option no call passes: ${callsTo(set, "stops", "stop")} before it${fallback}.`,
                `Remove \`${name}\` from \`${set.name}\` and inline its default where the body reads it.`,
              );
            });
          },
        );
      },
    };
  },
});
