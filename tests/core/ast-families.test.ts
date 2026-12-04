import { parseSync } from "oxc-parser";
import { describe, expect, test } from "vite-plus/test";
import {
  CHAIN,
  PARENS,
  TYPE_AND_PARENS,
  TYPE_PARENS_CHAIN_AWAIT,
  TYPE_WRAPPERS,
  calleeName,
  importedName,
  isNodeOf,
  isNullish,
  isUndefined,
  linkComputedKeys,
  literalValueOf,
  memberName,
  moduleExportName,
  patternNames,
  propertyKey,
  propertyName,
  staticString,
  unwrapExpression,
  walk,
  type Node,
  type NodeType,
  type WrapperSet,
} from "../../src/core/ast.ts";

// One table per helper family in core/ast.ts. Packs replace their local copies with these
// helpers, so each table pins the shapes a copy may have handled differently.

function find(code: string, types: readonly NodeType[]): Node {
  const { program, errors } = parseSync("table.ts", code, { sourceType: "module" });
  expect(errors).toEqual([]);
  let found: Node | undefined;
  walk(program, (node) => {
    if (!found && types.includes(node.type)) found = node;
    return !found;
  });
  if (!found) throw new Error(`no ${types.join(" or ")} in ${code}`);
  return found;
}

/** The initializer of `const _ = <code>`. */
function value(code: string): Node {
  const declarator = find(`const _ = ${code};`, ["VariableDeclarator"]);
  if (declarator.type !== "VariableDeclarator" || !declarator.init) throw new Error(code);
  return declarator.init;
}

describe("unwrapExpression", () => {
  test.each<[string, WrapperSet, string]>([
    ["(a)", PARENS, "Identifier"],
    ["(a)", TYPE_WRAPPERS, "ParenthesizedExpression"],
    ["a as const", TYPE_WRAPPERS, "Identifier"],
    ["a as const", PARENS, "TSAsExpression"],
    ["a satisfies T", TYPE_WRAPPERS, "Identifier"],
    ["a!", TYPE_WRAPPERS, "Identifier"],
    ["<T>a", TYPE_WRAPPERS, "Identifier"],
    ["((a as T)!)", TYPE_AND_PARENS, "Identifier"],
    ["(a satisfies T) as const", TYPE_WRAPPERS, "ParenthesizedExpression"],
    ["a?.b", CHAIN, "MemberExpression"],
    ["a?.b", TYPE_AND_PARENS, "ChainExpression"],
    ["(a?.b)!", TYPE_PARENS_CHAIN_AWAIT, "MemberExpression"],
    ["await (a as T)", TYPE_PARENS_CHAIN_AWAIT, "Identifier"],
    ["await a", TYPE_AND_PARENS, "AwaitExpression"],
    ["f<T>", TYPE_PARENS_CHAIN_AWAIT, "TSInstantiationExpression"],
  ])("%s through %o gives %s", (code, wrappers, type) => {
    expect(unwrapExpression(value(code), wrappers).type).toBe(type);
  });

  test("keeps a missing node missing", () => {
    expect(unwrapExpression(undefined, TYPE_AND_PARENS)).toBeUndefined();
    expect(unwrapExpression(null, TYPE_AND_PARENS)).toBeNull();
  });
});

describe("staticString", () => {
  test.each<[string, WrapperSet | undefined, string | undefined]>([
    [`"a"`, undefined, "a"],
    ["'a'", undefined, "a"],
    ["`a`", undefined, "a"],
    ["``", undefined, ""],
    ["`a${b}`", undefined, undefined],
    ["1", undefined, undefined],
    ["true", undefined, undefined],
    ["a", undefined, undefined],
    [`("a")`, undefined, undefined],
    [`("a")`, TYPE_AND_PARENS, "a"],
    [`"a" as const`, undefined, undefined],
    [`"a" as const`, TYPE_WRAPPERS, "a"],
    [`"a" satisfies string`, TYPE_WRAPPERS, "a"],
    ["(`a` as const)", TYPE_AND_PARENS, "a"],
  ])("%s with %o gives %o", (code, wrappers, expected) => {
    expect(staticString(value(code), wrappers)).toBe(expected);
  });

  test("gives undefined for a missing node", () => {
    expect(staticString(undefined)).toBeUndefined();
    expect(staticString(null, TYPE_AND_PARENS)).toBeUndefined();
  });
});

const PROPERTY_TYPES: NodeType[] = [
  "Property",
  "SpreadElement",
  "MethodDefinition",
  "PropertyDefinition",
  "AccessorProperty",
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSPropertySignature",
  "TSMethodSignature",
];

describe("propertyKey", () => {
  test.each<[string, WrapperSet | undefined, string | undefined]>([
    ["({ a: 1 })", undefined, "a"],
    [`({ "a": 1 })`, undefined, "a"],
    [`({ ["a"]: 1 })`, undefined, "a"],
    ["({ [`a`]: 1 })", undefined, "a"],
    ["({ [`a${b}`]: 1 })", undefined, undefined],
    ["({ [a]: 1 })", undefined, undefined],
    ["({ 1: 1 })", undefined, undefined],
    ["({ [1]: 1 })", undefined, undefined],
    [`({ [("a")]: 1 })`, undefined, undefined],
    [`({ [("a")]: 1 })`, TYPE_AND_PARENS, "a"],
    [`({ ["a" as const]: 1 })`, TYPE_WRAPPERS, "a"],
    [`({ ["a" satisfies string]: 1 })`, TYPE_WRAPPERS, "a"],
  ])("%s with %o gives %o", (code, wrappers, expected) => {
    const property = find(code, ["Property"]);
    if (property.type !== "Property") throw new Error("not a property");
    expect(propertyKey(property.key, property.computed, wrappers)).toBe(expected);
  });
});

describe("propertyKey of a computed identifier", () => {
  /** The first computed property, method or member in `code`, with parent links unless `linked` is false. */
  function computed(code: string, linked = true) {
    const { program, errors } = parseSync("table.ts", code, { sourceType: "module" });
    expect(errors).toEqual([]);
    if (linked) linkComputedKeys(program);
    let owner: Node | undefined;
    walk(program, (node) => {
      if (
        ((node.type === "Property" || node.type === "MethodDefinition") && node.computed) ||
        node.type === "MemberExpression"
      )
        owner ??= node;
      return !owner;
    });
    const key =
      owner && (owner.type === "MemberExpression" ? owner.property : Reflect.get(owner, "key"));
    if (!owner || !isNodeOf(key, "Identifier"))
      throw new Error(`no computed identifier key in ${code}`);
    return { owner, key };
  }

  test.each<[string, string, string | undefined]>([
    ["a const string", "const k = 'a'; ({ [k]: 1 })", "a"],
    ["a const template", "const k = `a`; ({ [k]: 1 })", "a"],
    ["a const string as const", "const k = 'a' as const; ({ [k]: 1 })", "a"],
    ["an exported const", "export const k = 'a'; ({ [k]: 1 })", "a"],
    ["a const in an enclosing function", "const k = 'a'; function f() { return { [k]: 1 } }", "a"],
    ["a const read in an enum", "const k = 'a'; enum E { j = 1, l = ({ [k]: 1 }, 2) }", "a"],
    ["an inner const that shadows", "const k = 'a'; { const k = 'b'; ({ [k]: 1 }) }", "b"],
    ["an import", "import { k } from './k'; ({ [k]: 1 })", undefined],
    ["a let", "let k = 'a'; ({ [k]: 1 })", undefined],
    ["a var", "var k = 'a'; ({ [k]: 1 })", undefined],
    ["a parameter", "function f(k) { return { [k]: 1 } }", undefined],
    ["an undeclared name", "({ [k]: 1 })", undefined],
    ["a const of another value", "const k = ['a'].join(''); ({ [k]: 1 })", undefined],
    ["a const number", "const k = 2; ({ [k]: 1 })", undefined],
    ["a const template with an expression", "const k = `a${b}`; ({ [k]: 1 })", undefined],
    ["a destructured const", "const { k } = { k: 'a' }; ({ [k]: 1 })", undefined],
    ["a let shadowing a const", "const k = 'a'; { let k = 'b'; ({ [k]: 1 }) }", undefined],
    ["a parameter shadowing a const", "const k = 'a'; (k) => ({ [k]: 1 })", undefined],
    [
      "a catch parameter shadowing a const",
      "const k = 'a'; try {} catch (k) { ({ [k]: 1 }) }",
      undefined,
    ],
    [
      "a for binding shadowing a const",
      "const k = 'a'; for (const k of l) ({ [k]: 1 })",
      undefined,
    ],
    [
      "a nested var shadowing a const",
      "const k = 'a'; function f() { if (x) { var k = 1 } return { [k]: 1 } }",
      undefined,
    ],
    [
      "a body var shadowing a const, read in a function with a default parameter",
      "const k = 'a'; (o = {}) => { var k = 'b'; return { [k]: 1 } }",
      undefined,
    ],
    [
      "a body var beside a const, read in a default parameter",
      "const k = 'a'; function f(o = { [k]: 1 }) { var k = 'b' }",
      undefined,
    ],
    [
      "an enum member shadowing a const",
      "const k = 'a'; enum E { k = 1, l = ({ [k]: 1 }, 2) }",
      undefined,
    ],
    ["a function shadowing a const", "const k = 'a'; { function k() {} ({ [k]: 1 }) }", undefined],
    [
      "a var nested in a static block shadowing a const",
      "const k = 'a'; class C { static { if (x) { var k = 'b' } ({ [k]: 1 }) } }",
      undefined,
    ],
    [
      "a var nested in a namespace shadowing a const",
      "const k = 'a'; namespace N { if (x) { var k = 'b' } ({ [k]: 1 }) }",
      undefined,
    ],
    [
      "a reopened namespace that inherits an exported const",
      "const k = 'a'; namespace N { export const k = 'b' } namespace N { ({ [k]: 1 }) }",
      undefined,
    ],
    ["a const in the namespace", "namespace N { const k = 'b'; ({ [k]: 1 }) }", "b"],
    [
      "a var in a namespace inside the function that reads a const",
      "const k = 'a'; function f() { namespace N { var k = 'b' } return { [k]: 1 } }",
      "a",
    ],
    [
      "a var in a static block inside the function that reads a const",
      "const k = 'a'; function f() { class C { static { var k = 'b' } } return { [k]: 1 } }",
      "a",
    ],
    ["a const declared after the read", "({ [k]: 1 }); const k = 'a'", undefined],
    [
      "a const declared after a function that reads it",
      "function f() { return { [k]: 1 } } const k = 'a'",
      undefined,
    ],
    ["a const read in its own initializer", "const k = { [k]: 1 }", undefined],
  ])("%s: %s gives %o", (_, code, expected) => {
    expect(propertyKey(computed(code).key, true)).toBe(expected);
  });

  test("needs parent links", () => {
    expect(propertyKey(computed("const k = 'a'; ({ [k]: 1 })", false).key, true)).toBeUndefined();
  });

  test("propertyName reads a const key, memberName does not", () => {
    expect(propertyName(computed("const k = 'a'; ({ [k]: 1 })").owner)).toBe("a");
    expect(propertyName(computed("const k = 'a'; class C { [k]() {} }").owner)).toBe("a");
    expect(memberName(computed("const k = 'a'; o[k]").owner)).toBeUndefined();
  });
});

describe("propertyName", () => {
  test.each<[string, string | undefined]>([
    ["({ a: 1 })", "a"],
    ["({ a })", "a"],
    ["({ a() {} })", "a"],
    ["({ get a() {} })", "a"],
    [`({ ["a"]: 1 })`, "a"],
    ["({ [`a`]: 1 })", "a"],
    ["({ [a]: 1 })", undefined],
    ["({ ...a })", undefined],
    ["class C { a = 1 }", "a"],
    ["class C { static [`a`]() {} }", "a"],
    ["class C { accessor a = 1 }", "a"],
    ["class C { #a = 1 }", undefined],
    ["abstract class C { abstract a(): void }", "a"],
    ["abstract class C { abstract a: string }", "a"],
    ["interface I { a: string }", "a"],
    [`interface I { "a"(): void }`, "a"],
  ])("%s gives %o", (code, expected) => {
    expect(propertyName(find(code, PROPERTY_TYPES))).toBe(expected);
  });

  test("names only member nodes", () => {
    expect(propertyName(value("a.b"))).toBeUndefined();
    expect(propertyName(undefined)).toBeUndefined();
  });
});

describe("memberName", () => {
  test.each<[string, WrapperSet | undefined, string | undefined]>([
    ["a.b", undefined, "b"],
    [`a["b"]`, undefined, "b"],
    ["a[`b`]", undefined, "b"],
    ["a[`b${c}`]", undefined, undefined],
    ["a[b]", undefined, undefined],
    ["a[0]", undefined, undefined],
    ["a.#b", undefined, undefined],
    [`a[("b")]`, undefined, undefined],
    [`a[("b")]`, TYPE_AND_PARENS, "b"],
    [`a["b" as const]`, TYPE_WRAPPERS, "b"],
    ["a?.b", undefined, undefined],
    ["(a.b)", undefined, undefined],
    ["a.b()", undefined, undefined],
  ])("%s with %o gives %o", (code, wrappers, expected) => {
    expect(memberName(value(code), wrappers)).toBe(expected);
  });

  test("names an optional member once the chain is unwrapped", () => {
    expect(memberName(unwrapExpression(value("a?.b"), CHAIN))).toBe("b");
    expect(memberName(unwrapExpression(value(`a?.["b"]`), CHAIN))).toBe("b");
  });
});

describe("calleeName", () => {
  test.each<[string, string | undefined]>([
    ["f()", "f"],
    ["f(...a)", "f"],
    ["f<T>()", "f"],
    ["a.b()", "b"],
    [`a["b"]()`, "b"],
    ["a[`b`]()", "b"],
    ["a[b]()", undefined],
    ["a?.b()", "b"],
    ["a.b?.()", "b"],
    ["f?.()", "f"],
    ["(a as T).b()", "b"],
    ["(f)()", undefined],
    ["f()()", undefined],
    ["new A()", "A"],
    ["new a.B", "B"],
  ])("%s gives %o", (code, expected) => {
    const call = find(code, ["CallExpression", "NewExpression"]);
    if (call.type !== "CallExpression" && call.type !== "NewExpression")
      throw new Error("not a call");
    expect(calleeName(call)).toBe(expected);
  });
});

describe("patternNames", () => {
  test.each<[string, string[]]>([
    ["const a = x", ["a"]],
    ["const { a, b: [c], ...d } = x", ["a", "c", "d"]],
    ["const { a = 1, [k]: b } = x", ["a", "b"]],
    ["const [a, , ...b] = x", ["a", "b"]],
    ["const [{ a } = {}, [b]] = x", ["a", "b"]],
  ])("%s declares %o", (code, expected) => {
    const declarator = find(code, ["VariableDeclarator"]);
    if (declarator.type !== "VariableDeclarator") throw new Error("not a declarator");
    expect(patternNames(declarator.id)).toEqual(expected);
  });

  test.each<[string, string[]]>([
    ["function f(a, { b } = {}, ...c) {}", ["a", "b", "c"]],
    ["class C { constructor(private a: number, b = 1) {} }", ["a", "b"]],
  ])("the parameters of %s declare %o", (code, expected) => {
    const fn = find(code, ["FunctionDeclaration", "FunctionExpression"]);
    if (fn.type !== "FunctionDeclaration" && fn.type !== "FunctionExpression")
      throw new Error("not a function");
    expect(fn.params.flatMap((param) => patternNames(param))).toEqual(expected);
  });

  test("a missing pattern declares nothing", () => {
    expect(patternNames(null)).toEqual([]);
  });
});

describe("moduleExportName and importedName", () => {
  test.each<[string, string[]]>([
    ["import a from 'm'", ["default"]],
    ["import { a } from 'm'", ["a"]],
    ["import { a as b } from 'm'", ["a"]],
    [`import { "a b" as c } from 'm'`, ["a b"]],
    ["import a, { b, default as c } from 'm'", ["default", "b", "default"]],
  ])("%s imports %o", (code, expected) => {
    const declaration = find(code, ["ImportDeclaration"]);
    if (declaration.type !== "ImportDeclaration") throw new Error("not an import");
    expect(
      declaration.specifiers.flatMap((specifier) =>
        specifier.type === "ImportNamespaceSpecifier" ? [] : [importedName(specifier)],
      ),
    ).toEqual(expected);
  });

  test.each<[string, string[]]>([
    ["export { a }", ["a:a"]],
    ["export { a as b, c as default }", ["a:b", "c:default"]],
    [`export { a as "b c" }`, ["a:b c"]],
    [`export { "a" as b } from 'm'`, ["a:b"]],
  ])("%s exports %o", (code, expected) => {
    const declaration = find(code, ["ExportNamedDeclaration"]);
    if (declaration.type !== "ExportNamedDeclaration") throw new Error("not an export");
    expect(
      declaration.specifiers.map(
        (specifier) =>
          `${moduleExportName(specifier.local)}:${moduleExportName(specifier.exported)}`,
      ),
    ).toEqual(expected);
  });
});

describe("isUndefined and isNullish", () => {
  const global = () => true;
  const shadowed = () => false;
  test.each<[string, boolean, boolean, boolean]>([
    // code, isUndefined, isNullish, isUndefined when `undefined` is shadowed
    ["undefined", true, true, false],
    ["void 0", true, true, true],
    ["void f()", true, true, true],
    ["null", false, true, false],
    ["0", false, false, false],
    [`""`, false, false, false],
    ["typeof a", false, false, false],
    ["a", false, false, false],
    ["(undefined)", false, false, false],
    ["undefined as T", false, false, false],
  ])("%s", (code, undefinedValue, nullish, whenShadowed) => {
    const node = value(code);
    expect(isUndefined(node, global)).toBe(undefinedValue);
    expect(isNullish(node, global)).toBe(nullish);
    expect(isUndefined(node, shadowed)).toBe(whenShadowed);
  });

  test("a missing node is neither", () => {
    expect(isUndefined(undefined, global)).toBe(false);
    expect(isNullish(null, global)).toBe(false);
  });
});

describe("literalValueOf", () => {
  test.each<[string, unknown]>([
    [`"a"`, "a"],
    ["1", 1],
    ["true", true],
    ["null", null],
    ["`a`", undefined],
    ["-1", undefined],
    [`("a")`, undefined],
    [`"a" as const`, undefined],
    ["a", undefined],
  ])("%s gives %o", (code, expected) => {
    expect(literalValueOf(value(code))).toBe(expected);
  });
});

describe("walk", () => {
  test.each<[string, string[]]>([
    ["a + b", ["BinaryExpression", "Identifier:a", "Identifier:b"]],
    ["f(...a)", ["CallExpression", "Identifier:f", "SpreadElement", "Identifier:a"]],
    ["`x${a}y`", ["TemplateLiteral", "TemplateElement", "Identifier:a", "TemplateElement"]],
    ["(a as T)", ["ParenthesizedExpression", "TSAsExpression", "Identifier:a", "TSTypeReference"]],
  ])("visits %s in source order", (code, expected) => {
    const visited: string[] = [];
    walk(value(code), (node) => {
      visited.push(node.type === "Identifier" ? `Identifier:${node.name}` : node.type);
      return node.type !== "TSTypeReference";
    });
    expect(visited).toEqual(expected);
  });

  test("returning false skips the children of that node", () => {
    const visited: string[] = [];
    walk(value("f(a, g(b))"), (node) => {
      visited.push(node.type === "Identifier" ? node.name : node.type);
      return !(node.type === "CallExpression" && visited.length > 1);
    });
    expect(visited).toEqual(["CallExpression", "f", "a", "CallExpression"]);
  });
});
