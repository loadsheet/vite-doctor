import { expect, test } from "vite-plus/test";
import {
  readExportedCompatibilityVersion,
  readExportedNuxtOption,
} from "../../src/core/internal/nuxt-config.ts";

const shapes = {
  call: "export default defineNuxtConfig({ ssr: false })",
  object: "export default { ssr: false }",
  parenthesised: "export default ({ ssr: false })",
  satisfies: "export default { ssr: false } satisfies Config",
  asConst: "export default defineNuxtConfig({ ssr: false } as const)",
  parenthesisedArgument: "export default defineNuxtConfig(({ ssr: false }))",
  valueAsConst: "export default defineNuxtConfig({ ssr: false as const })",
  zeroArguments: "export default defineNuxtConfig()",
  spreadArgument: "export default defineNuxtConfig(...configs)",
  spreadBefore: "export default defineNuxtConfig({ ...base, ssr: false })",
  spreadAfter: "export default defineNuxtConfig({ ssr: false, ...base })",
  stringKey: 'export default defineNuxtConfig({ "ssr": false })',
  computedKey: 'export default defineNuxtConfig({ ["ssr"]: false })',
  templateKey: "export default defineNuxtConfig({ [`ssr`]: false })",
  optionalCall: "export default defineNuxtConfig?.({ ssr: false })",
  memberCallee: "export default nuxt.defineNuxtConfig({ ssr: false })",
  identifier: "const config = { ssr: false }\nexport default config",
  templateValue: "export default defineNuxtConfig({ ssr: `off` })",
  absent: "export default defineNuxtConfig({ dev: true })",
};

function summary(node: ReturnType<typeof readExportedNuxtOption>): string {
  if (node === undefined || node === null) return String(node);
  return node.type === "Literal" ? `Literal ${String(node.value)}` : node.type;
}

test("reads a top-level option through each exported config shape", () => {
  const read = Object.fromEntries(
    Object.entries(shapes).map(([name, text]) => [
      name,
      summary(readExportedNuxtOption("nuxt.config.ts", text, "ssr")),
    ]),
  );
  expect(read).toMatchInlineSnapshot(`
    {
      "absent": "undefined",
      "asConst": "Literal false",
      "call": "Literal false",
      "computedKey": "Literal false",
      "identifier": "null",
      "memberCallee": "null",
      "object": "Literal false",
      "optionalCall": "null",
      "parenthesised": "Literal false",
      "parenthesisedArgument": "Literal false",
      "satisfies": "Literal false",
      "spreadAfter": "null",
      "spreadArgument": "null",
      "spreadBefore": "null",
      "stringKey": "Literal false",
      "templateKey": "null",
      "templateValue": "TemplateLiteral",
      "valueAsConst": "Literal false",
      "zeroArguments": "null",
    }
  `);
});

const nested = {
  plain: "export default defineNuxtConfig({ future: { compatibilityVersion: 5 } })",
  parenthesised: "export default defineNuxtConfig({ future: ({ compatibilityVersion: 5 }) })",
  asConst: "export default defineNuxtConfig({ future: { compatibilityVersion: 5 } as const })",
  satisfies:
    "export default defineNuxtConfig({ future: { compatibilityVersion: 5 } satisfies Future })",
  valueAsConst: "export default defineNuxtConfig({ future: { compatibilityVersion: 5 as const } })",
  spreadInside: "export default defineNuxtConfig({ future: { ...base, compatibilityVersion: 5 } })",
  spreadAfter: "export default defineNuxtConfig({ future: { compatibilityVersion: 5, ...base } })",
  computedKey: 'export default defineNuxtConfig({ future: { ["compatibilityVersion"]: 5 } })',
  identifierValue: "export default defineNuxtConfig({ future })",
  templateValue: "export default defineNuxtConfig({ future: { compatibilityVersion: `5` } })",
};

test("reads a nested option and the compatibility version through each shape", () => {
  const read = Object.fromEntries(
    Object.entries(nested).map(([name, text]) => [
      name,
      {
        option: summary(
          readExportedNuxtOption("nuxt.config.ts", text, "future", "compatibilityVersion"),
        ),
        compatibility: readExportedCompatibilityVersion("nuxt.config.ts", text),
      },
    ]),
  );
  expect(read).toMatchInlineSnapshot(`
    {
      "asConst": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "computedKey": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "identifierValue": {
        "compatibility": {
          "reason": "Nuxt future in nuxt.config.ts is computed, so Doctor cannot prove the effective compatibilityVersion.",
          "state": "unknown",
        },
        "option": "null",
      },
      "parenthesised": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "plain": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "satisfies": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "spreadAfter": {
        "compatibility": {
          "reason": "A spread in Nuxt future at nuxt.config.ts may define or override compatibilityVersion.",
          "state": "unknown",
        },
        "option": "null",
      },
      "spreadInside": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
      "templateValue": {
        "compatibility": {
          "reason": "Nuxt future.compatibilityVersion in nuxt.config.ts is not a static 4 or 5 literal.",
          "state": "unknown",
        },
        "option": "TemplateLiteral",
      },
      "valueAsConst": {
        "compatibility": {
          "state": "resolved",
          "version": 5,
        },
        "option": "Literal 5",
      },
    }
  `);
});
