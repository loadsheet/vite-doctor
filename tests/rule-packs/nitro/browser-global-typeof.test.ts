import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { noBrowserApiInServer } from "../../../src/rule-packs/nitro/rules/no-browser-api-in-server.ts";

test("harlan-zw/requestindexing.com server/utils/public-transport.ts:39", async () => {
  const source = `export async function fetchPublicDestination() {
    if (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') {
      return 'worker'
    }
    return navigator.userAgent
  }`;
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: noBrowserApiInServer,
    files: { "server/utils/public-transport.ts": source },
  });
  expect(result.diagnostics.map((diagnostic) => diagnostic.range?.start)).toEqual([
    source.lastIndexOf("navigator"),
  ]);
});

test.each([
  "return typeof window === 'undefined' ? null : window.location",
  "if ('undefined' !== typeof window) return window.location",
  "return typeof document === 'undefined' || document.title",
  "return ((typeof (navigator)) !== ('undefined')) && navigator.userAgent",
  "if (typeof navigator !== 'undefined') navigator.geolocation?.getCurrentPosition(handler)",
  "return typeof navigator !== 'undefined' && (navigator['clipboard'])?.readText()",
  "if (typeof navigator !== 'undefined') navigator.clipboard?.readText().then(handler)",
  "if (typeof navigator !== 'undefined') (navigator.clipboard?.readText())?.then(handler)",
  "if (typeof navigator !== 'undefined') handler(navigator.clipboard?.readText())",
  "if (typeof navigator !== 'undefined' && 'geolocation' in navigator) navigator.geolocation.getCurrentPosition(handler)",
  "return typeof navigator === 'undefined' || !('clipboard' in navigator) || navigator.clipboard.readText()",
])("allows a browser global in a branch that proves it exists: %s", async (statement) => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noBrowserApiInServer,
    files: { "server/api/globals.ts": `export default defineEventHandler(() => { ${statement} })` },
  });
  expect(result.diagnostics).toEqual([]);
});

test.each([
  "return typeof window === 'undefined' && window.location",
  "return typeof location !== 'undefined' && window.location",
  "if (typeof navigator !== 'undefined') navigator.geolocation.getCurrentPosition(handler)",
  "return typeof navigator === 'undefined' ? null : navigator['clipboard'].readText()",
  "return navigator.geolocation?.getCurrentPosition(handler)",
  "if (typeof navigator !== 'undefined') navigator?.geolocation.getCurrentPosition(handler)",
  "if (typeof navigator !== 'undefined') (navigator.geolocation?.getCurrentPosition)(handler)",
  "if (typeof navigator !== 'undefined') (navigator.clipboard?.readText()).then(handler)",
  "if (typeof navigator !== 'undefined') ((navigator.clipboard?.readText())?.then(handler)).catch(handler)",
  "if (typeof navigator !== 'undefined') (navigator.clipboard?.readText() as Promise<string>).then(handler)",
  "if (typeof navigator !== 'undefined') new (navigator.clipboard?.constructor)()",
  "if (typeof navigator !== 'undefined') (navigator.clipboard?.readText)`text`",
  "if (typeof navigator !== 'undefined' && 'clipboard' in navigator) navigator.geolocation.getCurrentPosition(handler)",
  "if (typeof navigator !== 'undefined' && !('geolocation' in navigator)) navigator.geolocation.getCurrentPosition(handler)",
  "if ('geolocation' in navigator) return true",
])("still reports when the guard does not prove availability: %s", async (statement) => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noBrowserApiInServer,
    files: { "server/api/globals.ts": `export default defineEventHandler(() => { ${statement} })` },
  });
  expect(result.diagnostics).toHaveLength(1);
});

test("allows typeof checks for unavailable browser globals", async () => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noBrowserApiInServer,
    files: {
      "server/api/runtime.ts": `export default defineEventHandler(() => ({
  window: typeof window,
  document: typeof document,
  storage: typeof localStorage,
}))`,
    },
  });

  expect(result.diagnostics).toHaveLength(0);
});

test("still reports access to a browser global inside typeof", async () => {
  const result = await runRuleFixture({
    framework: "nitro",
    rule: noBrowserApiInServer,
    files: {
      "server/api/runtime.ts": `export default defineEventHandler(() => typeof window.document)`,
    },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.why).toBe("window is not available in Nitro server runtime.");
});
