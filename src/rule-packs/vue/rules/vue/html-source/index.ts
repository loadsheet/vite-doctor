import type { AnyNode } from "../../../../../core/rule-authoring.js";
import type { RuleContext } from "../../../../../core/index.js";
import { indexedScript } from "../vue-api.js";
import { type HtmlSource, type TemplateLocals, TRUSTED, type TracerState } from "./state.js";
import { declaredProps } from "./syntax.js";
import { classify } from "./values.js";

export type { HtmlSource, TemplateLocals } from "./state.js";

/**
 * Traces a `v-html` value through the SFC's template and script, and into the local modules and
 * Nuxt auto-imports its functions come from, to the source of its HTML.
 */
export class HtmlSourceTracer {
  private readonly state: TracerState;

  constructor(
    ctx: RuleContext,
    /** Names a `v-model` in the template writes, so the person using the page controls them. */
    modelTargets: ReadonlySet<string>,
  ) {
    const script = indexedScript(ctx);
    this.state = {
      ctx,
      modelTargets,
      sfc: script ? { file: ctx.file.path, script } : null,
      units: new Map(),
      active: new Set(),
      props: script ? declaredProps(script) : new Set(),
      steps: 0,
    };
  }

  templateExpression(node: AnyNode, locals: TemplateLocals): HtmlSource {
    this.state.steps = 0;
    const source = classify(this.state, node, [], { unit: this.state.sfc, template: locals });
    return source.trust !== "trusted" && source.escaped ? TRUSTED : source;
  }
}
