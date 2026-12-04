import { coercedPropertyKey, type Node, type NodeOf } from "../../../../../core/ast.js";
import type { Parents } from "./bindings.js";

export type PathKey = string | NodeOf<"PrivateIdentifier">;

/** A public key or the declaration that identifies a lexically scoped private name. */
export function pathKey(key: Node, computed: boolean, parents: Parents): PathKey | undefined {
  if (computed || key.type !== "PrivateIdentifier") return coercedPropertyKey(key, computed);
  for (let owner = parents.get(key); owner; owner = parents.get(owner)) {
    if (owner.type !== "ClassBody") continue;
    for (const member of owner.body) {
      if (
        "key" in member &&
        member.key.type === "PrivateIdentifier" &&
        member.key.name === key.name
      )
        return member.key;
    }
  }
  return undefined;
}
