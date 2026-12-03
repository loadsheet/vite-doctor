import { createRule } from "../../../core/index.js";
import { isTypeScriptSource, report } from "./shared.js";
import type { Node } from "../../../core/ast.js";
import { createLocalEvidence } from "./local-evidence.js";
import {
  consider,
  hasOwnKeyGuard,
  onPath,
  sameStableValue,
  testsForInheritedKey,
} from "./no-inherited-key-lookup/guards.js";
import { lookupRead } from "./no-inherited-key-lookup/reads.js";
import { type InheritedKeyState, type Lookup } from "./no-inherited-key-lookup/state.js";

const ruleId = "typescript/boundaries/no-inherited-key-lookup";

export const noInheritedKeyLookup = createRule({
  meta: {
    id: ruleId,
    title: "Do not look up runtime keys in plain-object records",
    description:
      "Report `key in record` and `record[key]` reads where the record is a plain object and the key is runtime data, so Object.prototype keys such as toString and constructor match.",
    why: 'A plain object inherits Object.prototype. When the key comes from config, a request, a file name, or another record, "toString" in record is true and record["constructor"] returns a function, so the code accepts a name nobody configured or calls the wrong value. This rule reports membership tests and reads on values typed Record<string, T>, a string index signature, or object, and on object-literal lookup tables. It skips known keys, null-prototype records, lookups protected by a matching own-key guard, and uses that treat inherited entries like missing entries.',
    recommendedReplacement:
      "Check Object.hasOwn(record, key) before trusting the key, or keep the entries in a Map or an Object.create(null) record.",
    examples: [
      {
        title: "Check own keys before using a configured name",
        language: "ts",
        invalid:
          "export function useStore(stores: Record<string, Store>, name: string): Store {\n  const store = stores[name]\n  if (!store) throw new Error(`Unknown store: ${name}`)\n  return store\n}",
        valid:
          "export function useStore(stores: Record<string, Store>, name: string): Store {\n  const store = Object.hasOwn(stores, name) ? stores[name] : undefined\n  if (!store) throw new Error(`Unknown store: ${name}`)\n  return store\n}",
      },
    ],
    category: "boundaries",
    severity: "warn",
    confidence: "heuristic-medium",
    fixable: "suggestion",
    docsUrl:
      "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/hasOwn",
    requires: { script: true },
  },
  create(ctx) {
    if (!isTypeScriptSource(ctx)) return;
    let state: InheritedKeyState;

    return {
      Program(node) {
        state = {
          evidence: createLocalEvidence(node),
          types: new Map(),
          lookups: [],
          // Boundary: core types the SFC descriptor loosely.
          template: (
            (ctx.sfc ?? ctx.file.sfc)?.descriptor as
              | { template?: { content?: string; src?: string } | null }
              | undefined
          )?.template,
        };
        for (const statement of node.body) {
          const declaration =
            statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
          if (
            declaration?.type === "TSTypeAliasDeclaration" ||
            declaration?.type === "TSInterfaceDeclaration"
          )
            state.types.set(declaration.id.name, [
              ...(state.types.get(declaration.id.name) ?? []),
              declaration,
            ]);
        }
      },
      BinaryExpression(node) {
        if (node.operator !== "in") return;
        consider(state, node, "in", node.right, node.left);
      },
      MemberExpression(node) {
        if (!node.computed || !lookupRead(state, node)) return;
        consider(state, node, "read", node.object, node.property);
      },
      "Program:exit"() {
        const membership = new Map<Node, Lookup>();
        const ordered = [...state.lookups].sort(
          (left, right) =>
            (left.kind === right.kind ? 0 : left.kind === "in" ? -1 : 1) ||
            left.node.start - right.node.start,
        );
        for (const lookup of ordered) {
          if (testsForInheritedKey(state, lookup) || hasOwnKeyGuard(state, lookup)) continue;
          if (lookup.kind === "in") membership.set(lookup.node, lookup);
          else if (
            onPath(state, lookup.node, (test, truth) => {
              const earlier = truth ? membership.get(test) : undefined;
              return (
                !!earlier &&
                sameStableValue(state, earlier.record, lookup.record) &&
                sameStableValue(state, earlier.key, lookup.key)
              );
            })
          )
            continue;
          const { record, key } = lookup.text;
          report(
            ctx,
            lookup.node,
            ruleId,
            lookup.kind === "in"
              ? `\`${key} in ${record}\` is also true when ${key} is an inherited key such as "toString" or "constructor", because ${record} is a plain object that inherits Object.prototype.`
              : `${record}[${key}] returns an inherited Object.prototype member when ${key} is a key such as "toString" or "constructor", so the code treats a function as a configured entry.`,
            lookup.kind === "in"
              ? `Replace the in check with Object.hasOwn(${record}, ${key}), or keep the entries in a Map or an Object.create(null) record.`
              : `Read the entry only when Object.hasOwn(${record}, ${key}) is true, or keep the entries in a Map or an Object.create(null) record.`,
          );
        }
      },
    };
  },
});
