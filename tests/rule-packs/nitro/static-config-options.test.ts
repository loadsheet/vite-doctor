import { parseSync } from "oxc-parser";
import { describe, expect, test } from "vite-plus/test";
import type { RuleContext } from "../../../src/core/index.ts";
import {
  readStaticConfigOptions,
  viteNitroOptionObjects,
} from "../../../src/rule-packs/nitro/rules/nitro-static-config.ts";

const ROOT = "/project";

function options(files: Record<string, string>, kind: "nitro" | "nuxt" | "nitro-file" = "nitro") {
  const cache = new Map<string, unknown>();
  const text = (path: string) => files[path.slice(ROOT.length + 1)];
  const ctx = {
    project: { root: ROOT },
    cache: {
      get: (key: string) => cache.get(key),
      set: (key: string, value: unknown) => cache.set(key, value),
    },
    fs: {
      readText: text,
      stat: (path: string) => (text(path) === undefined ? undefined : { isFile: () => true }),
    },
  } as unknown as RuleContext;
  return readStaticConfigOptions(ctx, kind);
}

describe("readStaticConfigOptions", () => {
  test("reads literals through as, satisfies and template literals, not parentheses", () => {
    const result = options({
      "nitro.config.ts": `export default defineNitroConfig({
        srcDir: "app" as const,
        serverDir: \`server\`,
        baseURL: ("/base"),
        scanDirs: ["a", \`b\`] satisfies string[],
        nitro: { preset: "vercel" },
      } satisfies NitroConfig)`,
    });
    expect(result).toEqual([
      { path: ["srcDir"], value: "app" },
      { path: ["serverDir"], value: "server" },
      { path: ["baseURL"], value: null },
      { path: ["scanDirs"], value: null, strings: ["a", "b"] },
      { path: ["nitro"], value: null },
      { path: ["nitro", "preset"], value: "vercel" },
    ]);
  });

  test("marks computed keys, spreads and extends as unreadable", () => {
    const result = options({
      "nitro.config.ts": `export default { ["srcDir"]: "a", ...base, extends: "./layer", $production: {} }`,
    });
    expect(result).toEqual([
      { path: [], value: null },
      { path: [], value: null },
      { path: ["extends"], value: null },
      { path: ["$production"], value: null },
    ]);
  });

  test("reads routes, route rules and compatibility dates", () => {
    const result = options({
      "nitro.config.ts": `export default defineNitroConfig({
        compatibilityDate: { cloudflare: "2025-01-01", default: "" },
        routes: { "/a": "./a.ts", "/b": { handler: "./b.ts", method: "POST" } },
        routeRules: { ...{ "/x": { cache: true } }, "/y": { swr: 60, isr: {}, prerender: false, other: 1 }, "/z": opaque },
      })`,
    });
    expect(result).toEqual([
      {
        path: ["compatibilityDate"],
        value: null,
        dates: { cloudflare: "2025-01-01", default: null },
      },
      {
        path: ["routes"],
        value: null,
        routes: [
          { handler: "./a.ts", method: "" },
          { handler: "./b.ts", method: "post" },
        ],
      },
      {
        path: ["routeRules"],
        value: null,
        routeRules: {
          "/x": { cache: {} },
          "/y": { swr: 60, isr: {}, prerender: false },
          "/z": { cache: false, swr: false, isr: false, prerender: false },
        },
      },
    ]);
  });

  test("reads the nitro() Vite plugin options", () => {
    const result = options({
      "vite.config.ts": `import { nitro } from "nitro/vite";
        import * as nv from "nitro/vite";
        export default defineConfig({
          nitro: { srcDir: "src" },
          plugins: [nitro(), [nv.nitro({ serverDir: "server" })], nitro(a, b)] as PluginOption[],
          [dynamic]: true,
        })`,
    });
    expect(result).toEqual([
      { path: ["nitro", "srcDir"], value: "src" },
      { path: ["nitro", "serverDir"], value: "server" },
      { path: [], value: null },
      { path: ["nitro", "scanSuffixes"], value: null },
    ]);
  });

  test("ignores a vite.config without the nitro() plugin", () => {
    expect(
      options({ "vite.config.ts": `export default defineConfig({ nitro: { srcDir: "src" } })` }),
    ).toEqual([]);
  });

  test("reads nitro.config as the nitro key for nitro-file", () => {
    expect(
      options({ "nitro.config.ts": `export default { srcDir: "app" }` }, "nitro-file"),
    ).toEqual([{ path: ["nitro", "srcDir"], value: "app" }]);
    expect(
      options({ "nitro.config.ts": "export default {", "nitro.config.mjs": "" }, "nitro-file"),
    ).toEqual([{ path: [], value: null }]);
  });
});

describe("viteNitroOptionObjects", () => {
  test("lists the nitro key and each nitro() call's options", () => {
    const { program } = parseSync(
      "vite.config.ts",
      `import { nitro } from "nitro/vite";
       export default { nitro: { a: 1 }, plugins: [nitro(), nitro({ b: 2 }), nitro(a, b)], ...rest }`,
    );
    const objects = viteNitroOptionObjects(program);
    expect(objects?.map((object) => object && object.properties.length)).toEqual([
      1,
      0,
      1,
      null,
      null,
    ]);
    expect(viteNitroOptionObjects(parseSync("vite.config.ts", "export default {}").program)).toBe(
      undefined,
    );
  });
});
