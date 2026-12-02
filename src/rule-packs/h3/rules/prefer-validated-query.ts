import { createValidatedInputRule } from "./request-helpers.js";

export const preferValidatedQuery = createValidatedInputRule({
  id: "h3/request/prefer-validated-query",
  title: "Use getValidatedQuery for validated query strings",
  description:
    "Consider reading and validating query input through the H3 utility when it preserves behavior.",
  requiresAsyncContext: true,
  rawUtilities: ["getQuery"],
  why: "getValidatedQuery combines query parsing and validation in a promise. H3 can await a handler, while a synchronous utility would change its return contract.",
  severity: "info",
  confidence: "heuristic-medium",
  validatedUtility: "getValidatedQuery",
  docsUrl: "https://h3.dev/utils/request#getvalidatedqueryevent-validate",
  message: "This query object is read raw and validated separately.",
});
