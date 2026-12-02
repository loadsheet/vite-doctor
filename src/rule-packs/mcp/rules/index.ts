import { uniqueName } from "./unique-name.js";
import { outputSchemaNeedsStructuredContent } from "./output-schema-needs-structured-content.js";
import { noRawStandardSchema } from "./no-raw-standard-schema.js";
import { objectOutputSchema } from "./object-output-schema.js";
import { noHttpErrorInTool } from "./no-http-error-in-tool.js";
import { noArgsWithoutInputSchema } from "./no-args-without-input-schema.js";
import { noIndentedJsonOutput } from "./no-indented-json-output.js";
import { requireAnnotationTitle } from "./require-annotation-title.js";
import { requireSafetyHint } from "./require-safety-hint.js";
import { validName } from "./valid-name.js";

export { uniqueName } from "./unique-name.js";
export { outputSchemaNeedsStructuredContent } from "./output-schema-needs-structured-content.js";
export { noRawStandardSchema } from "./no-raw-standard-schema.js";
export { objectOutputSchema } from "./object-output-schema.js";
export { noHttpErrorInTool } from "./no-http-error-in-tool.js";
export { noArgsWithoutInputSchema } from "./no-args-without-input-schema.js";
export { noIndentedJsonOutput } from "./no-indented-json-output.js";
export { requireAnnotationTitle } from "./require-annotation-title.js";
export { requireSafetyHint } from "./require-safety-hint.js";
export { validName } from "./valid-name.js";

export const mcpRules = [
  requireAnnotationTitle,
  requireSafetyHint,
  validName,
  noIndentedJsonOutput,
  uniqueName,
  outputSchemaNeedsStructuredContent,
  noRawStandardSchema,
  objectOutputSchema,
  noHttpErrorInTool,
  noArgsWithoutInputSchema,
];
