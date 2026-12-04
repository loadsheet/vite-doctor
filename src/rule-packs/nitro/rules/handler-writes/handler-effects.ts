import { join } from "pathe";
import type {
  Argument,
  CallExpression,
  NewExpression,
  Program,
  TaggedTemplateExpression,
} from "oxc-parser";
import {
  scopeProgram,
  isNode,
  memberName,
  propertyKey,
  scopeNode,
  staticString,
  TYPE_PARENS_CHAIN,
  TYPE_PARENS_CHAIN_AWAIT,
  unwrapExpression,
  type Node,
  type NodeOf,
  type FunctionNode,
  isFunctionNode,
} from "../../../../core/ast.js";
import type { RuleContext } from "../../../../core/index.js";
import type { ScopeVariable, ScriptScope } from "../../../../core/internal/script-scope.js";
import { hasUnresolvedNitroConfig, nitroServerDirs } from "../server-layout.js";
import {
  BODY_VALIDATORS,
  BUILTIN_CONSTRUCTORS,
  BUILTIN_FUNCTIONS,
  DATA_METHODS,
  DB_FACTORIES,
  DB_READS,
  DB_WRITES,
  FETCHERS,
  FS_READS,
  FS_SOURCES,
  FS_WRITES,
  GLOBAL_NAMESPACES,
  GLOBAL_VALUES,
  HANDLER_FACTORIES,
  HANDLER_HOOKS,
  HEADER_SETTERS,
  MUTATING_METHODS,
  OBJECT_MUTATORS,
  PURE_SOURCES,
  RUNTIME_READERS,
  RUNTIME_SOURCES,
  RUNTIME_WRITERS,
  SAFE_METHODS,
  SQL_EXECUTORS,
  STORAGE_FACTORIES,
  STORAGE_READS,
  STORAGE_WRITES,
} from "./apis.js";
import {
  combine,
  DATA,
  READ,
  sqlEffect,
  sqlKind,
  UNKNOWN_EFFECT,
  UNKNOWN_ORIGIN,
  type Effect,
  type Origin,
} from "./origins.js";
import { hasServerFiles, staticServerOptions } from "./routes.js";
import { describe, globalName, importedExport, importSource } from "./syntax.js";

export type FileWrites =
  | { kind: "reads" }
  | { kind: "writes"; label: string }
  | { kind: "unknown" };

type Call = CallExpression | NewExpression | TaggedTemplateExpression;
type Definition = ScopeVariable["defs"][number];

/**
 * Walks the exported event handler, and the same-file functions it calls, for effects. A write
 * needs an API Doctor recognizes; anything it cannot follow makes the answer unknown.
 */
export class HandlerWrites {
  private readonly program: Program;
  private readonly roots = new Set<Node>();
  private readonly functions: FunctionNode[] = [];
  private readonly followed = new Set<FunctionNode>();
  private readonly pending = new Set<Node>();
  private readonly conditional = new Set<Node>();
  private readonly effects = new WeakMap<Call, Effect>();
  private readonly variableOrigins = new Map<ScopeVariable, Origin>();
  private write: string | undefined;
  private unknown = false;

  constructor(
    private readonly scope: ScriptScope,
    private readonly ctx: RuleContext,
  ) {
    this.program = scopeProgram(scope);
  }

  run(): FileWrites {
    const roots = this.handlerRoots();
    if (!roots) return { kind: "unknown" };
    for (const root of roots) {
      this.roots.add(root);
      this.follow(root, false);
    }
    for (const node of this.pending) this.walk(node, false);
    for (const node of this.conditional) if (!this.pending.has(node)) this.walk(node, true);
    if (this.write) return { kind: "writes", label: this.write };
    return this.unknown ? { kind: "unknown" } : { kind: "reads" };
  }

  private handlerRoots(): FunctionNode[] | undefined {
    const exported = this.program.body.find(
      (statement) => statement.type === "ExportDefaultDeclaration",
    );
    const value = this.constValue(exported?.declaration);
    if (isFunctionNode(value)) return [value];
    if (value?.type !== "CallExpression") return undefined;
    const factory = this.runtimeName(value.callee);
    if (!factory || !HANDLER_FACTORIES.has(factory)) return undefined;
    const argument = this.constValue(value.arguments.at(0));
    if (isFunctionNode(argument)) return [argument];
    if (argument?.type !== "ObjectExpression") return undefined;
    const roots: FunctionNode[] = [];
    for (const property of argument.properties) {
      const name =
        property.type === "Property" && !property.computed && propertyKey(property.key, false);
      if (!name || property.kind !== "init") return undefined;
      if (name !== "handler" && !HANDLER_HOOKS.has(name)) continue;
      const hook = this.constValue(property.value);
      const hooks = hook?.type === "ArrayExpression" ? hook.elements : [hook];
      for (const item of hooks) {
        const fn = this.constValue(item);
        if (!isFunctionNode(fn)) return undefined;
        roots.push(fn);
      }
    }
    return roots.length ? roots : undefined;
  }

  // Walks in the scope's visitor-key order, which decides the label of the first write, so the
  // core `walk` (source order, oxc keys) does not replace it.
  private walk(node: Node, conditional: boolean) {
    if (this.write || isFunctionNode(node)) return;
    if (node.type === "AssignmentPattern") {
      this.walk(node.left, conditional);
      this.conditional.add(node.right);
      return;
    }
    this.visit(node, conditional);
    for (const key of this.scope.visitorKeys[node.type] ?? []) {
      const child: unknown = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) this.walk(item, conditional);
      } else if (isNode(child)) this.walk(child, conditional);
    }
  }

  private visit(node: Node, conditional: boolean) {
    switch (node.type) {
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        this.visitCall(node, conditional);
        return;
      case "AssignmentExpression":
        this.mutate(node.left);
        return;
      case "UpdateExpression":
        this.mutate(node.argument);
        return;
      case "UnaryExpression":
        if (node.operator === "delete") this.mutate(node.argument);
        return;
      case "ImportExpression":
        this.unknown = true;
    }
  }

  private visitCall(node: Call, conditional: boolean) {
    const { effect, label, callee } = this.effect(node);
    if (effect === "write" && !conditional) this.write ??= label;
    else if (effect !== "read") this.unknown = true;
    // Only plain calls run a same-file function; a tag or constructor has no callee to follow.
    if (node.type === "TaggedTemplateExpression") return;
    if (callee) this.follow(callee, conditional, node.arguments);
    for (const [index, arg] of node.arguments.entries()) {
      const fn = this.constValue(arg);
      if (!isFunctionNode(fn)) continue;
      if (index === 1 && BODY_VALIDATORS.has(this.runtimeName(node.callee) ?? ""))
        this.follow(fn, conditional);
      else this.unknown = true;
    }
  }

  /** Assigning to request data or the event is local to the request; anything else is shared. */
  private mutate(input: Node | null) {
    const target = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (target?.type === "Identifier") {
      const variable = this.variable(target);
      if (!variable || !this.isLocal(variable)) this.unknown = true;
      return;
    }
    if (target?.type === "MemberExpression") {
      const { kind } = this.origin(target.object);
      if (kind !== "data") this.unknown = true;
      return;
    }
    if (target?.type === "ObjectPattern")
      for (const property of target.properties)
        this.mutate(property.type === "RestElement" ? property.argument : property.value);
    else if (target?.type === "ArrayPattern")
      for (const element of target.elements) this.mutate(element);
    else if (target?.type === "AssignmentPattern") this.mutate(target.left);
    else if (target?.type === "RestElement") this.mutate(target.argument);
    else if (target) this.unknown = true;
  }

  private effect(node: Call): Effect {
    let effect = this.effects.get(node);
    if (!effect) {
      this.effects.set(node, UNKNOWN_EFFECT);
      effect = this.computeEffect(node);
      this.effects.set(node, effect);
    }
    return effect;
  }

  private computeEffect(node: Call): Effect {
    if (node.type === "NewExpression") {
      const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN_AWAIT);
      return callee.type === "Identifier" &&
        !this.variable(callee) &&
        BUILTIN_CONSTRUCTORS.has(callee.name)
        ? READ
        : UNKNOWN_EFFECT;
    }
    if (node.type === "TaggedTemplateExpression") {
      const tag = this.origin(node.tag);
      if (tag.kind === "pure") return { effect: "read", origin: tag };
      return UNKNOWN_EFFECT;
    }
    const callee = unwrapExpression(node.callee, TYPE_PARENS_CHAIN_AWAIT);
    if (isFunctionNode(callee)) return localCall(callee);
    if (callee.type === "Identifier") return this.identifierCall(node, callee);
    if (callee.type === "MemberExpression") return this.memberCall(node, callee);
    return UNKNOWN_EFFECT;
  }

  private identifierCall(node: CallExpression, callee: NodeOf<"Identifier">): Effect {
    const variable = this.variable(callee);
    const runtime = this.runtimeName(callee);
    if (runtime) return this.runtimeCall(runtime, node);
    if (!variable) return UNKNOWN_EFFECT;
    const def = variable.defs.at(0);
    if (def?.type === "ImportBinding") {
      const source = importSource(scopeNode(def.parent));
      const imported = importedExport(scopeNode(def.node));
      if (source === "ofetch" && imported && FETCHERS.has(imported)) return this.fetchCall(node);
      if (PURE_SOURCES.test(source)) return { effect: "read", origin: { kind: "pure" } };
      if (FS_SOURCES.test(source) && imported) {
        if (FS_WRITES.has(imported))
          return { effect: "write", origin: DATA, label: `${callee.name}()` };
        if (FS_READS.has(imported)) return READ;
      }
      if (source.startsWith("drizzle-orm/") && imported === "drizzle")
        return { effect: "read", origin: { kind: "db", label: `${callee.name}()` } };
      return UNKNOWN_EFFECT;
    }
    const fn = this.functionValue(variable);
    return fn ? localCall(fn) : UNKNOWN_EFFECT;
  }

  private follow(fn: FunctionNode, conditional: boolean, args?: Argument[]) {
    if (fn.generator) {
      this.unknown = true;
      return;
    }
    if (!this.followed.has(fn)) {
      this.followed.add(fn);
      this.functions.push(fn);
    }
    const queue = conditional ? this.conditional : this.pending;
    const spread = args?.findIndex((arg) => arg.type === "SpreadElement") ?? -1;
    for (const [position, param] of fn.params.entries()) {
      if (param.type !== "AssignmentPattern") {
        queue.add(param);
        continue;
      }
      queue.add(param.left);
      if (this.roots.has(fn) && !args && position === 0) continue;
      const state =
        args && (spread === -1 || position < spread)
          ? this.argumentState(args.at(position))
          : "unknown";
      if (state === "undefined") queue.add(param.right);
      else if (state === "unknown") this.conditional.add(param.right);
    }
    if (fn.body) queue.add(fn.body);
  }

  private argumentState(input: Argument | undefined): "undefined" | "supplied" | "unknown" {
    if (!input) return "undefined";
    const arg = unwrapExpression(input, TYPE_PARENS_CHAIN);
    if (
      (arg.type === "Identifier" && arg.name === "undefined" && !this.variable(arg)) ||
      (arg.type === "UnaryExpression" && arg.operator === "void")
    )
      return "undefined";
    if (
      isFunctionNode(arg) ||
      arg.type === "Literal" ||
      arg.type === "ObjectExpression" ||
      arg.type === "ArrayExpression" ||
      arg.type === "TemplateLiteral"
    )
      return "supplied";
    return "unknown";
  }

  private runtimeCall(name: string, node: CallExpression): Effect {
    if (HEADER_SETTERS.test(name)) return this.headerEffect(name, node.arguments.at(1));
    if (RUNTIME_READERS.has(name) || BUILTIN_FUNCTIONS.has(name)) return READ;
    if (RUNTIME_WRITERS.has(name)) return { effect: "write", origin: DATA, label: `${name}()` };
    if (STORAGE_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "storage", label: `${name}()` } };
    if (DB_FACTORIES.has(name))
      return { effect: "read", origin: { kind: "db", label: `${name}()` } };
    if (FETCHERS.has(name)) return this.fetchCall(node, name);
    return UNKNOWN_EFFECT;
  }

  private headerEffect(name: string, value: Argument | undefined): Effect {
    const options = this.constValue(value);
    const headers: Array<string | undefined> = [];
    if (name.endsWith("Headers")) {
      if (options?.type !== "ObjectExpression") return UNKNOWN_EFFECT;
      for (const property of options.properties)
        headers.push(
          property.type === "Property"
            ? propertyKey(property.key, property.computed, TYPE_PARENS_CHAIN_AWAIT)
            : undefined,
        );
    } else headers.push(staticString(options, TYPE_PARENS_CHAIN_AWAIT));
    if (headers.some((header) => header?.toLowerCase() === "set-cookie"))
      return { effect: "write", origin: DATA, label: `${name}()` };
    return headers.includes(undefined) ? UNKNOWN_EFFECT : READ;
  }

  private fetchCall(node: CallExpression, name = "$fetch"): Effect {
    const options = unwrapExpression(node.arguments.at(1), TYPE_PARENS_CHAIN_AWAIT);
    if (options && options.type !== "ObjectExpression") return UNKNOWN_EFFECT;
    let method: string | undefined;
    for (const property of options?.properties ?? []) {
      if (property.type !== "Property" || property.computed) return UNKNOWN_EFFECT;
      if (propertyKey(property.key, false) !== "method") continue;
      const value = staticString(property.value, TYPE_PARENS_CHAIN_AWAIT);
      if (value === undefined) return UNKNOWN_EFFECT;
      method = value.toUpperCase();
    }
    if (!method) {
      const request = unwrapExpression(node.arguments.at(0), TYPE_PARENS_CHAIN_AWAIT);
      return staticString(request, TYPE_PARENS_CHAIN_AWAIT) !== undefined ||
        request?.type === "TemplateLiteral"
        ? READ
        : UNKNOWN_EFFECT;
    }
    if (SAFE_METHODS.has(method)) return READ;
    if (MUTATING_METHODS.has(method))
      return { effect: "write", origin: DATA, label: `a ${method} ${name}()` };
    return UNKNOWN_EFFECT;
  }

  private memberCall(node: CallExpression, callee: NodeOf<"MemberExpression">): Effect {
    const property = memberName(callee, TYPE_PARENS_CHAIN_AWAIT);
    if (property === undefined) return UNKNOWN_EFFECT;
    const object = unwrapExpression(callee.object, TYPE_PARENS_CHAIN_AWAIT);
    if (
      object.type === "Identifier" &&
      FETCHERS.has(this.runtimeName(object) ?? "") &&
      (property === "raw" || property === "native")
    )
      return this.fetchCall(node, `${object.name}.${property}`);
    const origin = this.origin(object);
    const label = `${origin.label ?? describe(object)}.${property}()`;
    switch (origin.kind) {
      case "data":
        return DATA_METHODS.has(property) ? READ : UNKNOWN_EFFECT;
      case "event":
        return property === "$fetch" || property === "fetch"
          ? this.fetchCall(node, `event.${property}`)
          : UNKNOWN_EFFECT;
      case "pure":
      case "db-query":
        return { effect: "read", origin };
      case "global":
        if (globalName(object) === "Object" && OBJECT_MUTATORS.has(property))
          return this.origin(node.arguments.at(0)).kind === "data" ? READ : UNKNOWN_EFFECT;
        return READ;
      case "storage":
        if (STORAGE_WRITES.has(property)) return { effect: "write", origin: DATA, label };
        return STORAGE_READS.has(property) ? READ : UNKNOWN_EFFECT;
      case "db":
        return dbCall(property, node, label);
      case "statement":
        if (property === "bind") return { effect: "read", origin };
        return SQL_EXECUTORS.has(property) ? sqlEffect(origin.statement, label) : UNKNOWN_EFFECT;
      case "fs":
        if (FS_WRITES.has(property)) return { effect: "write", origin: DATA, label };
        return FS_READS.has(property) ? READ : UNKNOWN_EFFECT;
      default:
        return UNKNOWN_EFFECT;
    }
  }

  private origin(input: Node | null | undefined): Origin {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (!node) return UNKNOWN_ORIGIN;
    switch (node.type) {
      case "Literal":
      case "TemplateLiteral":
      case "BinaryExpression":
      case "UnaryExpression":
      case "UpdateExpression":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return DATA;
      case "ObjectExpression": {
        const properties = new Map<string, Origin>();
        for (const property of node.properties) {
          if (property.type !== "Property" || property.kind !== "init") return UNKNOWN_ORIGIN;
          const name = propertyKey(property.key, property.computed, TYPE_PARENS_CHAIN_AWAIT);
          if (name === undefined) return UNKNOWN_ORIGIN;
          properties.set(name, property.method ? UNKNOWN_ORIGIN : this.origin(property.value));
        }
        return { kind: "record", properties };
      }
      case "LogicalExpression":
        return combine(this.origin(node.left), this.origin(node.right));
      case "ConditionalExpression":
        return combine(this.origin(node.consequent), this.origin(node.alternate), "conditional");
      case "SequenceExpression":
        return this.origin(node.expressions.at(-1));
      case "CallExpression":
      case "NewExpression":
      case "TaggedTemplateExpression":
        return this.effect(node).origin;
      case "MemberExpression":
        return this.memberOrigin(node);
      case "Identifier":
        return this.identifierOrigin(node);
      default:
        return UNKNOWN_ORIGIN;
    }
  }

  private memberOrigin(node: NodeOf<"MemberExpression">): Origin {
    const object = this.origin(node.object);
    if (object.kind === "record")
      return (
        object.properties?.get(memberName(node, TYPE_PARENS_CHAIN_AWAIT) ?? "") ?? UNKNOWN_ORIGIN
      );
    if (
      object.kind === "event" ||
      object.kind === "storage" ||
      object.kind === "fs" ||
      object.kind === "db" ||
      object.kind === "statement"
    )
      return UNKNOWN_ORIGIN;
    if (object.kind === "global" && node.object.type !== "Identifier") return DATA;
    return object;
  }

  private identifierOrigin(node: NodeOf<"Identifier">): Origin {
    const variable = this.variable(node);
    if (!variable) {
      if (GLOBAL_VALUES.has(node.name)) return DATA;
      return GLOBAL_NAMESPACES.has(node.name) ? { kind: "global" } : UNKNOWN_ORIGIN;
    }
    let origin = this.variableOrigins.get(variable);
    if (!origin) {
      this.variableOrigins.set(variable, UNKNOWN_ORIGIN);
      origin = this.computeVariableOrigin(variable);
      this.variableOrigins.set(variable, origin);
    }
    return origin;
  }

  private computeVariableOrigin(variable: ScopeVariable): Origin {
    const def = variable.defs.at(0);
    if (!def) return UNKNOWN_ORIGIN;
    switch (def.type) {
      case "ImportBinding":
        return importOrigin(def);
      case "Parameter": {
        // Parameters of a followed helper come from its callers, which are not traced.
        if (!this.roots.has(scopeNode(def.node))) return UNKNOWN_ORIGIN;
        const event = def.node.params.at(0);
        return event?.type === "Identifier" && event === def.name
          ? { kind: "event" }
          : UNKNOWN_ORIGIN;
      }
      case "CatchClause":
      case "FunctionName":
        return DATA;
      case "Variable":
        return this.variableValueOrigin(variable, def);
      default:
        return UNKNOWN_ORIGIN;
    }
  }

  private variableValueOrigin(
    variable: ScopeVariable,
    def: Extract<Definition, { type: "Variable" }>,
  ): Origin {
    if (this.functionValue(variable)) return DATA;
    if (!this.isLocal(variable)) {
      // Module state is shared between requests; only constant schemas and literals stay safe.
      if (def.parent.kind !== "const") return UNKNOWN_ORIGIN;
      const init = unwrapExpression(scopeNode(def.node.init), TYPE_PARENS_CHAIN_AWAIT);
      if (init?.type === "Literal") return DATA;
      const origin = this.origin(init);
      return origin.kind === "pure" ? origin : UNKNOWN_ORIGIN;
    }
    const writes = variable.references.filter((reference) => reference.isWrite());
    let origin: Origin | undefined;
    for (const reference of writes) {
      const value = this.origin(scopeNode(reference.writeExpr));
      origin = origin ? combine(origin, value) : value;
    }
    return origin ?? DATA;
  }

  private variable(node: Node): ScopeVariable | undefined {
    return this.scope.references.get(node)?.resolved ?? this.declared(node);
  }

  /** Declarations are not references, so look their identifiers up in the scope that owns them. */
  private declared(node: Node): ScopeVariable | undefined {
    for (const scope of this.scope.scopeManager.scopes)
      for (const variable of scope.variables)
        if (variable.identifiers.some((identifier) => scopeNode(identifier) === node))
          return variable;
    return undefined;
  }

  private isLocal(variable: ScopeVariable): boolean {
    const name = variable.defs.at(0)?.name;
    const start = name ? scopeNode(name).start : -1;
    return this.functions.some((fn) => fn.start <= start && start < fn.end);
  }

  private functionValue(variable: ScopeVariable): FunctionNode | null {
    const def = variable.defs.at(0);
    if (variable.defs.length !== 1 || !def) return null;
    if (def.type === "FunctionName") return declaredFunction(def);
    if (def.type !== "Variable" || def.parent.kind !== "const" || def.node.id !== def.name)
      return null;
    const init = unwrapExpression(scopeNode(def.node.init), TYPE_PARENS_CHAIN_AWAIT);
    return isFunctionNode(init) ? init : null;
  }

  private constValue(input: Node | null | undefined): Node | null | undefined {
    const node = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (node?.type !== "Identifier") return node;
    const variable = this.variable(node);
    if (!variable) return null;
    const def = variable.defs.at(0);
    if (def?.type === "FunctionName") return declaredFunction(def);
    return variable.defs.length === 1 &&
      def?.type === "Variable" &&
      def.parent.kind === "const" &&
      def.node.id === def.name
      ? unwrapExpression(scopeNode(def.node.init), TYPE_PARENS_CHAIN_AWAIT)
      : null;
  }

  private runtimeName(input: Node | undefined): string | undefined {
    const callee = unwrapExpression(input, TYPE_PARENS_CHAIN_AWAIT);
    if (callee?.type !== "Identifier") return undefined;
    const variable = this.variable(callee);
    if (!variable) return this.autoImportName(callee.name, false);
    const def = variable.defs.at(0);
    if (variable.defs.length !== 1 || def?.type !== "ImportBinding") return undefined;
    const name = importedExport(scopeNode(def.node));
    if (!name) return undefined;
    const source = importSource(scopeNode(def.parent));
    if (source === "#imports") return this.autoImportName(name, true);
    return RUNTIME_SOURCES.test(source) ? name : undefined;
  }

  private autoImportName(name: string, explicit: boolean): string | undefined {
    const nitro = this.ctx.project.nuxt?.nitroAutoImports;
    if (nitro?.authoritative && nitro.enabled && !nitro.customResolver && nitro.entries) {
      const entries = nitro.entries.filter(
        (entry) => !entry.type && (entry.as ?? entry.name) === name,
      );
      const entry = entries.at(0);
      if (entry) {
        const source = entry.from.replace(/^.*\/node_modules\//, "");
        return entries.length === 1 && RUNTIME_SOURCES.test(source) ? entry.name : undefined;
      }
    }
    if (explicit) return undefined;
    if (BUILTIN_FUNCTIONS.has(name) || name === "fetch" || name === "$fetch") {
      if (!nitro?.enabled || (nitro.authoritative && nitro.entries && !nitro.customResolver))
        return nitro || this.usesDefaultAutoImports() ? name : undefined;
    }
    if (nitro?.entries || !this.usesDefaultAutoImports()) return undefined;
    return HANDLER_FACTORIES.has(name) ||
      ((RUNTIME_READERS.has(name) || RUNTIME_WRITERS.has(name)) &&
        !/UserSession$|^queryCollection$/.test(name)) ||
      name === "useStorage"
      ? name
      : undefined;
  }

  private usesDefaultAutoImports(): boolean {
    const key = "nitro:default-handler-auto-imports";
    const cached = this.ctx.cache.get<boolean>(key);
    if (cached !== undefined) return cached;
    const ctx = this.ctx;
    const options = staticServerOptions(ctx);
    const plain =
      !ctx.project.nuxt?.manifest?.resolvedServerHandlers &&
      !hasUnresolvedNitroConfig(ctx, options) &&
      !options.some(({ path }) =>
        path.some((part) =>
          ["modules", "imports", "nitroAutoImports", "scanDirs", "shared"].includes(part),
        ),
      ) &&
      !hasServerFiles(ctx, join(ctx.project.root, "shared", "utils")) &&
      !nitroServerDirs(ctx).some((dir) => hasServerFiles(ctx, join(dir, "utils")));
    ctx.cache.set(key, plain);
    return plain;
  }
}

function localCall(callee: FunctionNode): Effect {
  // What a same-file helper returns is not traced, so its result is not request data.
  return { effect: "read", origin: UNKNOWN_ORIGIN, callee };
}

function dbCall(property: string, node: CallExpression, label: string): Effect {
  if (DB_WRITES.has(property)) return { effect: "write", origin: { kind: "db-query" }, label };
  if (DB_READS.has(property)) return { effect: "read", origin: { kind: "db-query" } };
  if (property === "prepare")
    return {
      effect: "read",
      origin: { kind: "statement", statement: sqlKind(node.arguments.at(0)), label },
    };
  if (SQL_EXECUTORS.has(property)) return sqlEffect(sqlKind(node.arguments.at(0)), label);
  return UNKNOWN_EFFECT;
}

function importOrigin(def: Extract<Definition, { type: "ImportBinding" }>): Origin {
  const source = importSource(scopeNode(def.parent));
  const imported = importedExport(scopeNode(def.node));
  if (PURE_SOURCES.test(source)) return { kind: "pure" };
  if (FS_SOURCES.test(source) && (imported === undefined || imported === "promises"))
    return { kind: "fs", label: def.name.name };
  if (source === "hub:kv" || source === "hub:blob")
    return { kind: "storage", label: def.name.name };
  if (source === "hub:db") return { kind: "db", label: def.name.name };
  return UNKNOWN_ORIGIN;
}

/** The function a `function f() {}` declaration defines. */
function declaredFunction(def: Extract<Definition, { type: "FunctionName" }>): FunctionNode {
  // Boundary: scope-manager types a FunctionName definition's node as a TS-ESTree function, which
  // is an oxc `Function` (declaration, `declare function` or overload signature).
  return scopeNode(def.node) as FunctionNode;
}
