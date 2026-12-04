import type { RuleContext } from "../../../../../core/index.js";
import { type ScopeVariable } from "../../../../../core/internal/script-scope.js";
import { type IndexedScript } from "../vue-api.js";

/**
 * Where the HTML bound to a `v-html` comes from. `via` names a renderer, such as a Markdown
 * parser, that keeps raw HTML from its input.
 */
export type HtmlSource =
  | { trust: "trusted"; text?: true }
  | { trust: "untrusted"; source: string; via?: string; escaped?: "text" | "fragment" }
  | { trust: "unknown"; source: string; via?: string; escaped?: "text" | "fragment" };

/**
 * A template-local name: a `v-for` alias traced through its list, or a slot prop (`list: null`).
 * `list` is the parsed list expression, `null` when it did not parse.
 */
interface TemplateLocal {
  list: unknown;
  locals: TemplateLocals;
}
export type TemplateLocals = ReadonlyMap<string, TemplateLocal>;

export interface Unit {
  file: string;
  script: IndexedScript;
}

export interface Where {
  unit: Unit | null;
  params?: ReadonlyMap<ScopeVariable, (path: string[]) => HtmlSource>;
  /** Set while tracing a template expression, whose names resolve by name, not by scope. */
  template?: TemplateLocals;
}

export const TRUSTED: HtmlSource = { trust: "trusted" };
export const TEXT: HtmlSource = { trust: "trusted", text: true };
export const untrusted = (source: string): HtmlSource => ({ trust: "untrusted", source });
export const unknown = (source: string): HtmlSource => ({ trust: "unknown", source });

const RANK = { trusted: 0, unknown: 1, untrusted: 2 } as const;
export function worst(left: HtmlSource, right: HtmlSource): HtmlSource {
  if (left.trust === "trusted" && right.trust === "trusted") {
    return left.text && right.text ? TEXT : TRUSTED;
  }
  const leftEscaped = left.trust !== "trusted" && !!left.escaped;
  const rightEscaped = right.trust !== "trusted" && !!right.escaped;
  if (leftEscaped !== rightEscaped && left.trust !== "trusted" && right.trust !== "trusted") {
    return leftEscaped ? right : left;
  }
  if (leftEscaped && rightEscaped && left.escaped !== right.escaped) {
    return { ...(RANK[right.trust] > RANK[left.trust] ? right : left), escaped: "fragment" };
  }
  const result = RANK[right.trust] > RANK[left.trust] ? right : left;
  if (result.trust !== "trusted" && result.escaped === "text") {
    const other = result === left ? right : left;
    if (other.trust === "trusted" && !other.text) return { ...result, escaped: "fragment" };
  }
  return result;
}

export function withoutEscape<T extends HtmlSource>(source: T): T {
  if (source.trust === "trusted") return source.text ? { ...source, text: undefined } : source;
  return source.escaped ? { ...source, escaped: undefined } : source;
}

export function isText(source: HtmlSource): boolean {
  return source.trust === "trusted" ? !!source.text : source.escaped === "text";
}

export function compose(left: HtmlSource, right: HtmlSource): HtmlSource {
  return isText(left) && isText(right)
    ? worst(left, right)
    : worst(withoutEscape(left), withoutEscape(right));
}

export function mergeWrite(previous: HtmlSource, value: HtmlSource, operator: string | undefined) {
  return worst(previous, operator === "+=" ? compose(previous, value) : value);
}

/** What one trace shares across its steps. */
export interface TracerState {
  readonly ctx: RuleContext;
  /** Names a `v-model` in the template writes, so the person using the page controls them. */
  readonly modelTargets: ReadonlySet<string>;
  readonly sfc: Unit | null;
  readonly units: Map<string, Unit | null>;
  readonly active: Set<unknown>;
  readonly props: ReadonlySet<string>;
  steps: number;
}
