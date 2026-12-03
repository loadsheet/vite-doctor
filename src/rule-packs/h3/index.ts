import { defineRulePack } from "../../core/index.js";
import { h3RecommendedRuleIds } from "./presets.js";
import { h3Rules } from "./rules/index.js";

export {
  noDiscardedResponse,
  noDoubleBodyRead,
  noEventFirstArg,
  noExactPathUse,
  noGuardAfterValidation,
  noHtmlPlainString,
  noHttpErrorMasking,
  noIgnoredHooks,
  noNumericCreateError,
  noPreparedStatusWithResponse,
  noRemovedExports,
  noRemovedRouterApi,
  noThrowPlainObject,
  preferAssertMethod,
  preferGetRequestIp,
  preferH3RedirectResponse,
  preferH3WithBase,
  preferValidatedBody,
  preferValidatedQuery,
  preferValidatedRouterParams,
  sessionPasswordTooShort,
  h3Rules,
} from "./rules/index.js";
export { diagnostics, h3DiagnosticRegistry } from "./diagnostics.js";

export const h3RulePack = defineRulePack({
  name: "vite-doctor/h3",
  version: "0.0.0",
  activation: { runtimes: ["h3"] },
  rules: h3Rules,
  presets: {
    recommended: h3RecommendedRuleIds,
    strict: h3Rules.map((rule) => rule.meta.id),
  },
});
