import { defineRulePack } from "../../core/index.js";
import {
  noArbitraryValues,
  noInlineStyles,
  noRawColors,
  designSystemRules,
  limitPerView,
  preferProjectComponent,
  unreadableContract,
} from "./rules/index.js";

export {
  designSystemRules,
  limitPerView,
  noArbitraryValues,
  noInlineStyles,
  noRawColors,
  noRestyle,
  noUnknownClasses,
  preferProjectComponent,
  requireStaticClasses,
  unreadableContract,
} from "./rules/index.js";
export { diagnostics, designSystemDiagnosticRegistry } from "./diagnostics.js";

const designSystemRulePack = defineRulePack({
  name: "vite-doctor/design-system",
  version: "0.0.0",
  activation: { packages: ["tailwindcss", "@nuxt/ui"] },
  rules: designSystemRules,
  presets: {
    recommended: [
      noRawColors,
      noArbitraryValues,
      noInlineStyles,
      preferProjectComponent,
      limitPerView,
      unreadableContract,
    ].map((rule) => rule.meta.id),
    strict: designSystemRules.map((rule) => rule.meta.id),
  },
});

export { designSystemRulePack };
export default designSystemRulePack;
