import { getNodeVisitorKeys } from "../../../core/internal/visitor-keys.js";
import { parameterType, type AnyNode } from "./shared.js";

type Binding = {
  node: AnyNode;
  kind: string;
  annotation?: AnyNode;
  init?: AnyNode;
  written: boolean;
  owner: AnyNode;
};

export function isMemberExpression(node: AnyNode): boolean {
  return node?.type === "MemberExpression" || node?.type === "StaticMemberExpression";
}

type Scope = {
  parent?: Scope;
  owner: AnyNode;
  bindings: Map<string, Binding[]>;
  types: Set<string>;
};

/** What createLocalEvidence learns about one program: its scopes, parents and writes. */
type EvidenceState = {
  /** The scope each node is in. */
  scopes: WeakMap<object, Scope>;
  parents: WeakMap<object, AnyNode>;
  /** Every assignment, update and delete target, in source order. */
  writes: AnyNode[];
  identifiers: AnyNode[];
  /** The exported members of each namespace scope. */
  namespaces: WeakMap<Scope, Map<string, Scope>>;
  root: Scope;
  writtenTargets: Set<AnyNode>;
  /** Bindings whose object a member write changes. */
  memberWrites: Set<Binding>;
  unwrapArrayAssertions: boolean;
};

export function expression(node: AnyNode, unwrapAssertions = false): AnyNode {
  while (
    node &&
    [
      "ParenthesizedExpression",
      "ChainExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
      ...(unwrapAssertions ? ["TSAsExpression", "TSTypeAssertion"] : []),
    ].includes(node.type)
  )
    node = node.expression;
  return node;
}

export function arrayMethod(node: AnyNode): { object: AnyNode; name: string } | null {
  node = expression(node);
  if (node?.type !== "MemberExpression" || node.optional) return null;
  const name =
    !node.computed && node.property?.type === "Identifier"
      ? node.property.name
      : node.property?.type === "Literal"
        ? node.property.value
        : null;
  return typeof name === "string" ? { object: expression(node.object), name } : null;
}

export function createLocalEvidence(program: AnyNode, { unwrapArrayAssertions = true } = {}) {
  const state: EvidenceState = {
    scopes: new WeakMap(),
    parents: new WeakMap(),
    writes: [],
    identifiers: [],
    namespaces: new WeakMap(),
    root: { owner: program, bindings: new Map(), types: new Set() },
    writtenTargets: new Set(),
    memberWrites: new Set(),
    unwrapArrayAssertions,
  };
  collect(state, program, state.root);
  for (const write of state.writes) markWrite(state, write);
  return {
    binding: (node: AnyNode) => binding(state, node),
    propertyWritten: (objectName: string, propertyName: string) =>
      propertyWritten(state, objectName, propertyName),
    references: (declaration: AnyNode) => references(state, declaration),
    parent: (node: AnyNode) => state.parents.get(node),
    written: (node: AnyNode) => state.writtenTargets.has(node),
    memberWritten: (node: AnyNode) => {
      const target = binding(state, node);
      return target !== null && state.memberWrites.has(target);
    },
    broadType: (node: AnyNode) => broadType(state, node),
    globalType: (node: AnyNode, name: string) => globalType(state, node, name),
    isArray: (node: AnyNode, seen?: Set<Binding>) => isArray(state, node, seen),
    known: (node: AnyNode, owner?: AnyNode, seen?: Set<Binding>) => known(state, node, owner, seen),
    owner: (node: AnyNode) => state.scopes.get(node)?.owner,
  };
}

function bind(pattern: AnyNode, scope: Scope, info: Omit<Binding, "node" | "written" | "owner">) {
  if (!pattern) return;
  if (pattern.type === "Identifier") {
    const bindings = scope.bindings.get(pattern.name) ?? [];
    bindings.push({
      ...info,
      annotation: pattern.typeAnnotation?.typeAnnotation ?? info.annotation,
      node: pattern,
      written: false,
      owner: scope.owner,
    });
    scope.bindings.set(pattern.name, bindings);
  } else if (pattern.type === "AssignmentPattern")
    bind(pattern.left, scope, {
      kind: info.kind,
      annotation: info.annotation,
      init: info.kind === "parameter" ? pattern.right : undefined,
    });
  else if (pattern.type === "RestElement" || pattern.type === "TSParameterProperty")
    bind(pattern.argument ?? pattern.parameter, scope, {
      kind: info.kind,
      annotation: info.annotation,
    });
  else if (pattern.type === "ArrayPattern")
    for (const item of pattern.elements) bind(item, scope, { kind: info.kind });
  else if (pattern.type === "ObjectPattern")
    for (const item of pattern.properties)
      bind(item.value ?? item.argument, scope, { kind: info.kind });
}

function collect(state: EvidenceState, node: AnyNode, outer: Scope, exports?: Scope) {
  if (!node?.type) return;
  if (node.type === "TSModuleDeclaration" && node.id?.type === "TSQualifiedName") {
    collect(
      state,
      { ...node, id: node.id.left, body: { ...node, id: node.id.right } },
      outer,
      exports,
    );
    return;
  }
  if (
    [
      "TSTypeAliasDeclaration",
      "TSInterfaceDeclaration",
      "ClassDeclaration",
      "TSEnumDeclaration",
      "TSImportEqualsDeclaration",
    ].includes(node.type) &&
    node.id?.name
  )
    (exports ?? outer).types.add(node.id.name);
  if (node.type === "TSImportEqualsDeclaration" && node.importKind === "type") return;
  if (node.type === "ImportDeclaration" && node.importKind === "type") {
    for (const specifier of node.specifiers) outer.types.add(specifier.local.name);
    return;
  }
  if (
    ["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(node.type) &&
    node.importKind === "type"
  ) {
    outer.types.add(node.local.name);
    return;
  }
  if (
    [
      "FunctionDeclaration",
      "ClassDeclaration",
      "TSEnumDeclaration",
      "TSModuleDeclaration",
      "TSImportEqualsDeclaration",
    ].includes(node.type)
  )
    bind(node.id, outer, { kind: "other" });
  if (
    ["ImportSpecifier", "ImportDefaultSpecifier", "ImportNamespaceSpecifier"].includes(node.type)
  ) {
    outer.types.add(node.local.name);
    bind(node.local, outer, { kind: "other" });
  }
  if (
    node.type === "TSModuleDeclaration" &&
    node.id?.name &&
    ["TSModuleBlock", "TSModuleDeclaration"].includes(node.body?.type)
  ) {
    const owner = exports ?? outer;
    let members = state.namespaces.get(owner);
    if (!members) state.namespaces.set(owner, (members = new Map()));
    let shared = members.get(node.id.name);
    if (!shared) {
      shared = { parent: owner, owner: outer.owner, bindings: new Map(), types: new Set() };
      members.set(node.id.name, shared);
    }
    const local: Scope = {
      parent: shared,
      owner: outer.owner,
      bindings: new Map(),
      types: new Set(),
    };
    state.scopes.set(node, outer);
    state.scopes.set(node.body, local);
    if (node.body.type === "TSModuleDeclaration") {
      collect(state, node.body, local, shared);
      return;
    }
    for (const statement of node.body.body) {
      if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
        state.scopes.set(statement, local);
        collect(state, statement.declaration, local, shared);
      } else {
        collect(state, statement, local);
      }
    }
    return;
  }
  const isFunction = [
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
  ].includes(node.type);
  const scoped =
    isFunction ||
    [
      "BlockStatement",
      "StaticBlock",
      "ForStatement",
      "ForOfStatement",
      "ForInStatement",
      "SwitchStatement",
      "CatchClause",
      "ClassExpression",
      "TSModuleBlock",
    ].includes(node.type) ||
    node.typeParameters?.params?.length;
  const scope = scoped
    ? {
        parent: outer,
        owner: isFunction ? node : outer.owner,
        bindings: new Map<string, Binding[]>(),
        types: new Set<string>(),
      }
    : outer;
  for (const parameter of node.typeParameters?.params ?? [])
    scope.types.add(parameter.name?.name ?? parameter.name);
  if (node.type === "ClassExpression" && node.id?.name) scope.types.add(node.id.name);
  if (isFunction) {
    if (node.type === "FunctionExpression") bind(node.id, scope, { kind: "other" });
    for (const parameter of node.params)
      bind(parameter, scope, { kind: "parameter", annotation: parameterType(parameter) });
  }
  if (node.type === "ClassExpression") bind(node.id, scope, { kind: "other" });
  if (node.type === "CatchClause") bind(node.param, scope, { kind: "other" });
  state.scopes.set(node, scope);
  if (node.type === "VariableDeclaration") {
    let target = scope;
    if (node.kind === "var")
      while (target.parent && target.parent.owner === target.owner) target = target.parent;
    for (const declaration of node.declarations)
      bind(declaration.id, target, { kind: node.kind, init: declaration.init });
  }
  if (node.type === "Identifier") state.identifiers.push(node);
  if (node.type === "AssignmentExpression") state.writes.push(node.left);
  if (node.type === "UpdateExpression") state.writes.push(node.argument);
  if (node.type === "UnaryExpression" && node.operator === "delete")
    state.writes.push(node.argument);
  if (
    ["ForOfStatement", "ForInStatement"].includes(node.type) &&
    node.left?.type !== "VariableDeclaration"
  )
    state.writes.push(node.left);
  for (const key of getNodeVisitorKeys(node)) {
    const value = node[key];
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child?.type) state.parents.set(child, node);
      collect(state, child, scope);
    }
  }
}

function propertyWritten(state: EvidenceState, objectName: string, propertyName: string): boolean {
  return state.writes.some((write) => {
    if (write?.type !== "MemberExpression" && write?.type !== "StaticMemberExpression")
      return false;
    if (write.object?.type !== "Identifier" || write.object.name !== objectName) return false;
    const name = write.computed ? write.property?.value : write.property?.name;
    return name === propertyName;
  });
}

function binding(state: EvidenceState, node: AnyNode): Binding | null {
  node = expression(node);
  if (node?.type !== "Identifier") return null;
  for (let scope = state.scopes.get(node); scope; scope = scope.parent) {
    const found = scope.bindings.get(node.name);
    if (found)
      return found.length === 1 ? found[0]! : { ...found[0]!, kind: "ambiguous", written: true };
  }
  return null;
}

function memberRootBinding(state: EvidenceState, node: AnyNode): Binding | null {
  node = expression(node, true);
  while (isMemberExpression(node)) node = expression(node.object, true);
  return binding(state, node);
}

function markWrite(state: EvidenceState, node: AnyNode) {
  node = expression(node);
  if (!node) return;
  state.writtenTargets.add(node);
  if (node.type === "Identifier") {
    const target = binding(state, node);
    if (target && target.owner === state.scopes.get(node)?.owner) target.written = true;
  } else if (isMemberExpression(node)) {
    for (
      let target = memberRootBinding(state, node.object);
      target && !state.memberWrites.has(target);
    ) {
      state.memberWrites.add(target);
      target = target.kind === "const" ? memberRootBinding(state, target.init) : null;
    }
  } else if (node.type === "AssignmentPattern") markWrite(state, node.left);
  else if (node.type === "RestElement") markWrite(state, node.argument);
  else if (node.type === "ArrayPattern") for (const item of node.elements) markWrite(state, item);
  else if (node.type === "ObjectPattern")
    for (const item of node.properties) markWrite(state, item.value ?? item.argument);
}

function references(state: EvidenceState, declaration: AnyNode): AnyNode[] {
  return state.identifiers.filter((identifier) => {
    if (identifier === declaration) return false;
    const parent = state.parents.get(identifier);
    if (
      (["MemberExpression", "StaticMemberExpression"].includes(parent?.type) &&
        parent.property === identifier &&
        !parent.computed) ||
      (["Property", "MethodDefinition", "PropertyDefinition"].includes(parent?.type) &&
        parent.key === identifier &&
        !parent.computed &&
        !parent.shorthand) ||
      (parent?.type === "ExportSpecifier" &&
        parent.exported === identifier &&
        parent.local !== identifier)
    )
      return false;
    return binding(state, identifier)?.node === declaration;
  });
}

function globalType(state: EvidenceState, node: AnyNode, name: string): boolean {
  if (
    node?.type !== "TSTypeReference" ||
    node.typeName?.type !== "Identifier" ||
    node.typeName.name !== name
  )
    return false;
  for (let scope = state.scopes.get(node); scope; scope = scope.parent)
    if (scope.types.has(name)) return false;
  return true;
}

function broadType(state: EvidenceState, node: AnyNode): boolean {
  if (!node) return false;
  if (["TSUnknownKeyword", "TSAnyKeyword", "TSObjectKeyword"].includes(node.type)) return true;
  if (node.type === "TSParenthesizedType") return broadType(state, node.typeAnnotation);
  if (node.type === "TSUnionType")
    return node.types.some((item: AnyNode) => broadType(state, item));
  if (node.type === "TSTypeLiteral") return !node.members.length;
  if (globalType(state, node, "Readonly")) return broadType(state, node.typeArguments?.params?.[0]);
  if (!globalType(state, node, "Record")) return false;
  const [key, value] = node.typeArguments?.params ?? [];
  return (
    ["TSStringKeyword", "TSNumberKeyword", "TSSymbolKeyword"].includes(key?.type) &&
    broadType(state, value)
  );
}

function arrayType(state: EvidenceState, node: AnyNode): boolean {
  if (node?.type === "TSParenthesizedType") return arrayType(state, node.typeAnnotation);
  if (node?.type === "TSArrayType" || node?.type === "TSTupleType") return true;
  if (node?.type === "TSTypeOperator" && node.operator === "readonly")
    return arrayType(state, node.typeAnnotation);
  return globalType(state, node, "Array") || globalType(state, node, "ReadonlyArray");
}

function deferredParameterReference(state: EvidenceState, node: AnyNode, owner: AnyNode): boolean {
  for (let current = node; current && current !== owner; current = state.parents.get(current)) {
    if (!["FunctionExpression", "ArrowFunctionExpression"].includes(current.type)) continue;
    let value = current;
    let parent = state.parents.get(value);
    while (parent && expression(parent) === value) {
      value = parent;
      parent = state.parents.get(value);
    }
    // A function stored as a parameter default is not called by that initializer.
    if (
      parent?.type === "AssignmentPattern" &&
      parent.right === value &&
      state.parents.get(parent) === owner
    )
      return true;
    // Unknown calls may invoke callbacks synchronously. Only known, unshadowed
    // schedulers establish deferred execution without cross-function analysis.
    if (
      parent?.type === "CallExpression" &&
      parent.arguments[0] === value &&
      parent.callee.type === "Identifier" &&
      ["setTimeout", "setInterval", "queueMicrotask", "requestAnimationFrame"].includes(
        parent.callee.name,
      ) &&
      !binding(state, parent.callee)
    )
      return true;
  }
  return false;
}

function isArray(state: EvidenceState, node: AnyNode, seen = new Set<Binding>()): boolean {
  node = expression(node, state.unwrapArrayAssertions);
  if (!node) return false;
  if (node.type === "ArrayExpression") return true;
  if (node.type === "Identifier") {
    const target = binding(state, node);
    if (!target || target.written || seen.has(target)) return false;
    if (
      target.kind === "parameter" &&
      (target.init?.end ?? target.node.end) >= node.start &&
      !deferredParameterReference(state, node, target.owner)
    )
      return false;
    if (target.kind !== "parameter" && (!target.init || target.init.end >= node.start))
      return false;
    if (arrayType(state, target.annotation)) return true;
    if (
      target.annotation ||
      target.kind !== "const" ||
      !target.init ||
      target.node.start >= node.start
    )
      return false;
    return isArray(state, target.init, new Set([...seen, target]));
  }
  if (node.type === "CallExpression" && !node.optional) {
    const method = arrayMethod(node.callee);
    return (
      !!method &&
      [
        "filter",
        "map",
        "flatMap",
        "slice",
        "concat",
        "toSorted",
        "toReversed",
        "toSpliced",
        "with",
      ].includes(method.name) &&
      isArray(state, method.object, seen)
    );
  }
  return false;
}

function primitive(
  state: EvidenceState,
  node: AnyNode,
  owner?: AnyNode,
  seen = new Set<Binding>(),
): string | undefined {
  node = expression(node, true);
  if (!node) return;
  if (node.type === "Literal") {
    if (node.value === null) return "null";
    if (["number", "boolean", "string", "bigint"].includes(typeof node.value))
      return typeof node.value;
    return;
  }
  if (node.type === "UnaryExpression" && ["+", "-", "~", "!"].includes(node.operator)) {
    const operand = primitive(state, node.argument, owner, seen);
    if (!operand || (node.operator === "+" && operand === "bigint")) return;
    if (node.operator === "!") return "boolean";
    if (operand === "symbol") return;
    return operand === "bigint" ? "bigint" : "number";
  }
  if (node.type !== "Identifier") return;
  const target = binding(state, node);
  if (!target || (owner && target.owner !== owner) || target.written || seen.has(target)) return;
  if (target.annotation) {
    const types: Record<string, string> = {
      TSStringKeyword: "string",
      TSNumberKeyword: "number",
      TSBooleanKeyword: "boolean",
      TSBigIntKeyword: "bigint",
      TSSymbolKeyword: "symbol",
      TSNullKeyword: "null",
    };
    if (target.annotation.type === "TSLiteralType")
      return primitive(state, target.annotation.literal, owner, seen);
    return types[target.annotation.type];
  }
  if (target.kind === "const" && target.node.start < node.start)
    return primitive(state, target.init, owner, new Set([...seen, target]));
}

function known(
  state: EvidenceState,
  node: AnyNode,
  owner?: AnyNode,
  seen = new Set<Binding>(),
): boolean {
  node = expression(node, true);
  if (!node) return false;
  if (node.type === "ObjectExpression")
    return node.properties.some((property: AnyNode) => property.type === "Property");
  if (
    ["Literal", "ArrayExpression", "ArrowFunctionExpression", "FunctionExpression"].includes(
      node.type,
    )
  )
    return true;
  if (node.type === "UnaryExpression") return primitive(state, node, owner, seen) !== undefined;
  if (node.type !== "Identifier") return false;
  const target = binding(state, node);
  if (
    !target ||
    (owner && target.owner !== owner) ||
    target.written ||
    state.memberWrites.has(target) ||
    seen.has(target)
  )
    return false;
  if (target.annotation)
    return (
      [
        "TSStringKeyword",
        "TSNumberKeyword",
        "TSBooleanKeyword",
        "TSBigIntKeyword",
        "TSSymbolKeyword",
        "TSLiteralType",
        "TSArrayType",
        "TSTupleType",
        "TSFunctionType",
      ].includes(target.annotation.type) ||
      (target.annotation.type === "TSTypeLiteral" && target.annotation.members.length > 0)
    );
  return (
    target.kind === "const" &&
    target.node.start < node.start &&
    known(state, target.init, owner, new Set([...seen, target]))
  );
}
