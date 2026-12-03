import { createRule } from "../../../core/index.js";
import { isTypeScriptSource, report } from "./shared.js";
import { createLocalEvidence, expression, type LocalEvidence } from "./local-evidence.js";
import { crossRealmOrigin, foreignRealmReach, realmSafeFix, type Origin } from "./cross-realm.js";
import { REALM_CLASSES, WEB_PLATFORM_CLASSES } from "./cross-realm-classes.js";
import { hasRealmSafeAlternative } from "./cross-realm-guards.js";
import type { Node, NodeOf } from "../../../core/ast.js";

const ruleId = "typescript/boundaries/no-cross-realm-prototype-identity";

const PLAIN_OBJECT_FIX =
  "Check for a plain object without comparing prototypes: const prototype = Object.getPrototypeOf(value); prototype === null || Object.getPrototypeOf(prototype) === null.";

type Intrinsic = { className: string; form: "prototype" | "constructor" };
type Foreign = { origin: Origin; subject: Node };

export const noCrossRealmPrototypeIdentity = createRule({
  meta: {
    id: ruleId,
    title: "Do not compare prototypes of values from another realm",
    description:
      "Report prototype and constructor identity checks against built-in classes on values that may come from another JavaScript realm.",
    why: "Every realm has its own Object.prototype, Array.prototype and built-in constructors. A plain object or array created in a node:vm context, an iframe, or a Vitest vmThreads or vmForks pool has that realm's prototype, so Object.getPrototypeOf(value) === Object.prototype or value.constructor === Array is false and the check rejects or misroutes it. The Vite module runner, import() and ssrLoadModule() evaluate modules with this realm's built-ins. A foreign value can reach the shipped source of a published library, which consumers may call from another realm, or a file that opens another realm itself through node:vm, another window or a ShadowRealm. A second fetch implementation can also bring a different web class into the same realm. In those files the rule reports values that crossed a boundary: parameters typed unknown or any, results of calling a parameter, and module namespaces from import() or ssrLoadModule().",
    recommendedReplacement:
      "Avoid realm identity: use Array.isArray(value) for arrays, Object.getPrototypeOf(prototype) === null for plain objects, or a tag shared by the implementations you support where applicable. Narrow only to the capabilities a member check verifies. If you need full class semantics, validate or normalize the value at the integration boundary.",
    examples: [
      {
        title: "Check plain objects without Object.prototype",
        language: "ts",
        invalid:
          "export function isPlainObject(value: unknown): value is Record<string, unknown> {\n  if (typeof value !== 'object' || value === null) return false\n  const prototype = Object.getPrototypeOf(value)\n  return prototype === Object.prototype || prototype === null\n}",
        valid:
          "export function isPlainObject(value: unknown): value is Record<string, unknown> {\n  if (typeof value !== 'object' || value === null) return false\n  const prototype = Object.getPrototypeOf(value)\n  return prototype === null || Object.getPrototypeOf(prototype) === null\n}",
      },
    ],
    category: "boundaries",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "structural-review",
    docsUrl:
      "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/instanceof#instanceof_and_multiple_realms",
    requires: { script: true },
    prefilter: { names: ["prototype", "constructor"] },
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    let evidence: LocalEvidence;
    let reach: ReturnType<typeof foreignRealmReach>;

    // `Object.prototype` or `Array`, read from the global scope.
    function intrinsic(node: Node): Intrinsic | undefined {
      const value = expression(node, true);
      if (value.type === "Identifier")
        return isGlobalClass(value) ? { className: value.name, form: "constructor" } : undefined;
      if (
        value.type === "MemberExpression" &&
        !value.computed &&
        value.property.name === "prototype"
      ) {
        const object = expression(value.object, true);
        if (isGlobalClass(object)) return { className: object.name, form: "prototype" };
      }
      return undefined;
    }

    function isGlobalClass(node: Node): node is NodeOf<"Identifier"> {
      return (
        node.type === "Identifier" &&
        Object.hasOwn(REALM_CLASSES, node.name) &&
        !evidence.binding(node)
      );
    }

    // The prototype of a value from another realm, and that prototype's own prototypes, belong to
    // the same realm.
    function foreignPrototype(node: Node, depth = 0): Foreign | undefined {
      const value = expression(node, true);
      if (depth > 4) return undefined;
      if (value.type === "CallExpression") {
        const callee = expression(value.callee, true);
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.property.name !== "getPrototypeOf"
        )
          return undefined;
        const object = expression(callee.object, true);
        if (
          object.type !== "Identifier" ||
          !["Object", "Reflect"].includes(object.name) ||
          evidence.binding(object)
        )
          return undefined;
        const argument = value.arguments.at(0);
        return argument ? foreignValue(argument, depth + 1) : undefined;
      }
      if (value.type !== "Identifier") return undefined;
      const binding = evidence.binding(value);
      if (!binding || binding.written || binding.kind !== "const" || !binding.init)
        return undefined;
      if (binding.node.start >= value.start) return undefined;
      return foreignPrototype(binding.init, depth + 1);
    }

    function foreignValue(node: Node, depth: number): Foreign | undefined {
      const origin = crossRealmOrigin(evidence, node);
      if (origin) return { origin, subject: expression(node, true) };
      return foreignPrototype(node, depth);
    }

    function foreignConstructor(node: Node): Foreign | undefined {
      const value = expression(node, true);
      if (value.type !== "MemberExpression" || value.computed) return undefined;
      if (value.property.name !== "constructor") return undefined;
      return foreignValue(value.object, 0);
    }

    return {
      Program(node) {
        evidence = createLocalEvidence(node);
        reach = foreignRealmReach(ctx, node, evidence);
      },
      BinaryExpression(node) {
        if (!reach || !["===", "!==", "==", "!="].includes(node.operator)) return;
        for (const [value, other] of [
          [node.left, node.right],
          [node.right, node.left],
        ]) {
          const target = intrinsic(other);
          if (
            !target ||
            (reach === "web-copy" && !Object.hasOwn(WEB_PLATFORM_CLASSES, target.className))
          )
            continue;
          const foreign =
            target.form === "prototype" ? foreignPrototype(value) : foreignConstructor(value);
          if (!foreign) continue;
          const { className, form } = target;
          if (
            foreign.subject.type === "Identifier" &&
            hasRealmSafeAlternative(node, className, foreign.subject.name)
          )
            return;
          const compared = form === "prototype" ? `${className}.prototype` : className;
          const reason =
            reach === "web-copy"
              ? `can come from another implementation of ${className} (such as a second fetch implementation), which has a different ${form}`
              : `can come from another realm (node:vm, an iframe, or a Vitest vm pool), which has its own ${compared}`;
          report(
            ctx,
            node,
            ruleId,
            `This ${foreign.origin} ${reason}, so comparing it with this realm's ${compared} is false.`,
            className === "Object"
              ? PLAIN_OBJECT_FIX
              : `Replace the ${form === "prototype" ? compared : `${className} constructor`} comparison with ${realmSafeFix(className)}`,
          );
          return;
        }
      },
    };
  },
});
