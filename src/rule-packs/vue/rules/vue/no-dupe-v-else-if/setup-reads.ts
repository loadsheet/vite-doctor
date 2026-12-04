import type { SFCDescriptor, SFCScriptBlock } from "@vue/compiler-sfc";
import type { RuleContext } from "../../../../../core/index.js";
import { loadTypeScript, loadVueCompilerSfc } from "../../../../../core/internal/lazy-parsers.js";
import { scriptScope } from "../../../../../core/internal/script-scope.js";
import {
  isNodeOf,
  patternNames,
  propertyKey,
  TYPE_PARENS_CHAIN,
  unwrapExpression,
  type Node,
  type NodeOf,
} from "../../../../../core/ast.js";
import { propertyName } from "../vue-api.js";
import { isPrimitiveLiteral } from "./conditions.js";

const VUE_UNPREFIXED_IDENTIFIERS = new Set(
  (
    "Infinity,undefined,NaN,isFinite,isNaN,parseFloat,parseInt,decodeURI,decodeURIComponent," +
    "encodeURI,encodeURIComponent,Math,Number,Date,Array,Object,Boolean,String,RegExp,Map,Set," +
    "JSON,Intl,BigInt,console,Error,Symbol,require"
  ).split(","),
);

type Statements = NodeOf<"Program">["body"];
type Call = NodeOf<"CallExpression">;
type Declarator = NodeOf<"VariableDeclarator">;

export interface Reads {
  proven: ReadonlySet<string>;
  heuristic(): HeuristicReads;
}

export interface HeuristicReads {
  /** Refs, computed values, models and props a template can read by name. */
  names: ReadonlySet<string>;
  /** Bindings holding the `defineProps()` object, such as `props`. */
  propsObjects: ReadonlySet<string>;
  /** Declared prop keys, readable as `props.key`. */
  propKeys: ReadonlySet<string>;
}

const NO_HEURISTIC_READS: HeuristicReads = {
  names: new Set(),
  propsObjects: new Set(),
  propKeys: new Set(),
};

let typeScriptRegistered = false;

/** The names the `<script setup>` block declares that a template condition can read. */
export function setupReads(ctx: RuleContext): Reads {
  const sfc = ctx.file.sfc;
  // Boundary: SfcHandle types `descriptor` as unknown; it is the descriptor parseSfcFile made.
  const descriptor = sfc?.descriptor as SFCDescriptor | undefined;
  const setup = descriptor?.scriptSetup;
  if (!descriptor || !setup || setup.src)
    return { proven: new Set(), heuristic: () => NO_HEURISTIC_READS };
  const script = sfc?.getScriptAst("merged");
  const statements = isNodeOf(script, "Program") ? script.body : [];
  const declared = new Map<string, number>();
  for (const statement of statements) {
    for (const name of declaredNames(statement)) declared.set(name, (declared.get(name) ?? 0) + 1);
  }
  const setupStatements = statements.filter(
    (statement) =>
      statement.start >= setup.loc.start.offset && statement.end <= setup.loc.end.offset,
  );
  const readable = (name: string) =>
    !VUE_UNPREFIXED_IDENTIFIERS.has(name) && !/^[$_]/.test(name) && (declared.get(name) ?? 0) <= 1;

  const proven = new Set<string>();
  for (const declaration of constDeclarators(setupStatements)) {
    if (
      declaration.id.type === "Identifier" &&
      readable(declaration.id.name) &&
      declared.get(declaration.id.name) === 1 &&
      isPrimitiveLiteral(unwrapExpression(declaration.init, TYPE_PARENS_CHAIN))
    ) {
      proven.add(declaration.id.name);
    }
  }

  let heuristic: HeuristicReads | undefined;
  return {
    proven,
    heuristic: () =>
      (heuristic ??= heuristicSetupReads(
        ctx,
        { descriptor, setup },
        statements,
        setupStatements,
        readable,
      )),
  };
}

/**
 * Refs, computed values, models and props, resolved through the binding types Vue's compiler
 * reports, then narrowed to initializers whose reads return the same value until something writes
 * to them: `customRef`, `toRef`, and a ref wrapping another value can run a getter on every read.
 */
function heuristicSetupReads(
  ctx: RuleContext,
  block: { descriptor: SFCDescriptor; setup: SFCScriptBlock },
  statements: Statements,
  setupStatements: Statements,
  readable: (name: string) => boolean,
): HeuristicReads {
  const { descriptor, setup } = block;
  const declarators = constDeclarators(setupStatements);
  const propsCall = setupStatements
    .flatMap((statement) =>
      statement.type === "VariableDeclaration" && !statement.declare
        ? statement.declarations.map((declaration) => declaration.init)
        : statement.type === "ExpressionStatement"
          ? [statement.expression]
          : [],
    )
    .map(definePropsCall)
    .find((call) => call !== undefined);
  const compiled = compileSetup(ctx, block, propsCall);
  if (!compiled) return NO_HEURISTIC_READS;
  const { bindings, propKeys } = compiled;

  const setupScope = descriptor.script
    ? scriptScope(ctx, setup.content, /^(jsx|tsx)$/.test(setup.lang ?? "") ? "tsx" : "ts")
    : null;
  const setupVariables = setupScope?.scopeManager.scopes.find(
    (scope) => scope.type === "module",
  )?.set;
  const vueImports = new Map<string, string>();
  for (const statement of statements) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== "vue" ||
      statement.importKind === "type"
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
        const local = specifier.local.name;
        if (statement.start < setup.loc.start.offset || statement.end > setup.loc.end.offset) {
          if (!setupVariables || setupVariables.get(local)?.isValueVariable) continue;
        }
        const imported = propertyName(specifier.imported);
        if (imported !== undefined) vueImports.set(local, imported);
      }
    }
  }

  const names = new Set<string>();
  const propsObjects = new Set<string>();
  for (const declaration of declarators) {
    const init = unwrapExpression(declaration.init, TYPE_PARENS_CHAIN);
    const props = definePropsCall(init);
    if (props && declaration.id.type === "ObjectPattern") {
      for (const property of declaration.id.properties) {
        if (property.type !== "Property") continue;
        const key = staticKey(property);
        const local =
          property.value.type === "AssignmentPattern" ? property.value.left : property.value;
        if (key === undefined || local.type !== "Identifier" || !readable(local.name)) continue;
        const binding = bindings[local.name];
        if (binding === "props" || binding === "props-aliased") names.add(local.name);
      }
    }
    if (declaration.id.type !== "Identifier" || !readable(declaration.id.name)) continue;
    const name = declaration.id.name;
    if (bindings[name] === "setup-ref" && isRepeatableRef(init, vueImports)) names.add(name);
    // Vue reports `defineProps()` as setup-reactive-const and `withDefaults()` as setup-const.
    if ((bindings[name] === "setup-reactive-const" || bindings[name] === "setup-const") && props) {
      propsObjects.add(name);
    }
  }

  for (const key of propKeys) {
    if (bindings[key] === "props" && readable(key)) names.add(key);
  }
  return { names, propsObjects, propKeys };
}

function compileSetup(
  ctx: RuleContext,
  { descriptor, setup }: { descriptor: SFCDescriptor; setup: SFCScriptBlock },
  propsCall: Call | undefined,
): {
  bindings: Record<string, string | undefined>;
  propKeys: Set<string>;
} | null {
  const sfc = loadVueCompilerSfc();
  if (!typeScriptRegistered) {
    sfc.registerTS(() => loadTypeScript());
    typeScriptRegistered = true;
  }
  const inputs = new Set([descriptor.filename]);
  const options = {
    id: ctx.file.hash,
    isProd: false,
    fs: {
      fileExists(file: string) {
        const exists = ctx.fs.stat(file)?.isFile() ?? false;
        if (exists) inputs.add(file);
        return exists;
      },
      readFile(file: string) {
        inputs.add(file);
        return ctx.fs.readText(file);
      },
      realpath(file: string) {
        const path = ctx.fs.realpath(file) ?? file;
        inputs.add(path);
        return path;
      },
    },
  };
  try {
    const compiled = sfc.compileScript(descriptor, options);
    for (const dep of compiled.deps ?? []) inputs.add(dep);
    if (!compiled.bindings) return null;
    let propKeys = runtimePropKeys(unwrapExpression(propsCall?.arguments.at(0), TYPE_PARENS_CHAIN));
    if (propsCall?.typeArguments) {
      const statements = compiled.scriptSetupAst ?? [];
      for (const statement of statements) {
        const expressions =
          statement.type === "VariableDeclaration"
            ? statement.declarations.map((declaration) => declaration.init)
            : statement.type === "ExpressionStatement"
              ? [statement.expression]
              : [];
        for (const expression of expressions) {
          const call = babelDefinePropsCall(expression);
          if (call?.start !== propsCall.start - setup.loc.start.offset) continue;
          const type = call.typeParameters?.params.at(0);
          if (!type) continue;
          const resolved = sfc.resolveTypeElements(
            {
              filename: descriptor.filename,
              source: setup.content,
              ast: [...(compiled.scriptAst ?? []), ...statements],
              options,
              error(message) {
                throw new Error(message);
              },
              warn() {},
              helper: (key) => `_${key}`,
              getString: (node) => setup.content.slice(node.start ?? 0, node.end ?? 0),
              propsTypeDecl: type,
              propsRuntimeDefaults: undefined,
              propsDestructuredBindings: {},
              emitsTypeDecl: undefined,
              isCE: false,
            },
            type,
          );
          propKeys = new Set(Object.keys(resolved.props));
        }
      }
    }
    return { bindings: compiled.bindings, propKeys };
  } catch {
    return null;
  } finally {
    // Type scopes and resolution configs are cached even when compilation throws.
    for (const file of inputs) sfc.invalidateTypeCache(file);
  }
}

function constDeclarators(statements: Statements): Declarator[] {
  return statements.flatMap((statement) =>
    statement.type === "VariableDeclaration" && statement.kind === "const" && !statement.declare
      ? statement.declarations
      : [],
  );
}

function isRepeatableRef(
  init: Node | null | undefined,
  vueImports: ReadonlyMap<string, string>,
): boolean {
  if (init?.type !== "CallExpression" || init.callee.type !== "Identifier") return false;
  const args = init.arguments;
  if (init.callee.name === "defineModel") {
    return args.length <= 2 && args.every(isModelArgument);
  }
  switch (vueImports.get(init.callee.name)) {
    case "ref":
    case "shallowRef": {
      if (args.length === 0) return true;
      const value = unwrapExpression(args[0], TYPE_PARENS_CHAIN);
      return (
        args.length === 1 &&
        (isPrimitiveLiteral(value) ||
          value.type === "ArrayExpression" ||
          value.type === "ObjectExpression")
      );
    }
    case "computed": {
      const getter = unwrapExpression(args.at(0), TYPE_PARENS_CHAIN);
      return (
        args.length === 1 &&
        (getter?.type === "ArrowFunctionExpression" || getter?.type === "FunctionExpression") &&
        !getter.async &&
        !getter.generator
      );
    }
    default:
      return false;
  }
}

function isModelArgument(argument: Node): boolean {
  const node = unwrapExpression(argument, TYPE_PARENS_CHAIN);
  if (node.type === "Literal") return typeof node.value === "string";
  return (
    node.type === "ObjectExpression" &&
    node.properties.every((property) => {
      if (property.type !== "Property" || property.computed) return false;
      const name = propertyKey(property.key, false);
      return name !== "get" && name !== "set";
    })
  );
}

function definePropsCall(node: Node | null | undefined): Call | undefined {
  const call = unwrapExpression(node, TYPE_PARENS_CHAIN);
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return undefined;
  if (call.callee.name === "defineProps") return call;
  if (call.callee.name !== "withDefaults") return undefined;
  const inner = unwrapExpression(call.arguments.at(0), TYPE_PARENS_CHAIN);
  if (
    inner?.type === "CallExpression" &&
    inner.callee.type === "Identifier" &&
    inner.callee.name === "defineProps"
  )
    return inner;
  return undefined;
}

type BabelStatement = NonNullable<SFCScriptBlock["scriptSetupAst"]>[number];
type BabelExpression = NonNullable<
  Extract<BabelStatement, { type: "ExpressionStatement" }>["expression"]
>;

function unwrapBabel(node: BabelExpression | null | undefined) {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression")
  )
    current = current.expression;
  return current;
}

/** `definePropsCall` over the Babel AST that compiler-sfc keeps: the same wrappers, Babel nodes. */
function babelDefinePropsCall(node: BabelExpression | null | undefined) {
  const call = unwrapBabel(node);
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return undefined;
  if (call.callee.name === "defineProps") return call;
  if (call.callee.name !== "withDefaults") return undefined;
  const first = call.arguments.at(0);
  const inner = unwrapBabel(
    first && first.type !== "SpreadElement" && first.type !== "ArgumentPlaceholder"
      ? first
      : undefined,
  );
  if (
    inner?.type === "CallExpression" &&
    inner.callee.type === "Identifier" &&
    inner.callee.name === "defineProps"
  )
    return inner;
  return undefined;
}

// Kept apart from core `propertyKey`: a computed literal key and a number key have a name here,
// and a template-literal key has none.
function staticKey(property: NodeOf<"Property">): string | undefined {
  const { key } = property;
  if (!property.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number"))
    return String(key.value);
  return undefined;
}

function runtimePropKeys(node: Node | null | undefined): Set<string> {
  if (node?.type === "ArrayExpression") {
    return new Set(
      node.elements.flatMap((item) =>
        item?.type === "Literal" && typeof item.value === "string" ? [item.value] : [],
      ),
    );
  }
  if (node?.type === "ObjectExpression") {
    return new Set(
      node.properties.flatMap((property) => {
        const key = property.type === "Property" ? staticKey(property) : undefined;
        return key === undefined ? [] : [key];
      }),
    );
  }
  return new Set();
}

function declaredNames(statement: Node | null | undefined): string[] {
  switch (statement?.type) {
    case "ImportDeclaration":
      return statement.specifiers.map((specifier) => specifier.local.name);
    case "VariableDeclaration":
      return statement.declarations.flatMap((declarator) => patternNames(declarator.id));
    case "FunctionDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
      return statement.id ? [statement.id.name] : [];
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration":
      return declaredNames(statement.declaration);
    default:
      return [];
  }
}
