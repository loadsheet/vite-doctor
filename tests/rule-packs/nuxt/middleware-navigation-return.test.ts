import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import { returnNavigateToInMiddleware } from "../../../src/rule-packs/nuxt/rules/nuxt/return-navigate-to-in-middleware.ts";

test.each([
  [false, true, true],
  [true, true, false],
  [undefined, true, false],
  [false, false, false],
])(
  "requires current resolver evidence for an implicit helper with modules (%#)",
  async (resolver, current, safe) => {
    const runtimeAutoImports = [
      { name: "defineNuxtRouteMiddleware", from: "#app/composables/router" },
    ];
    const result = await runRuleFixture({
      framework: "nuxt",
      rule: returnNavigateToInMiddleware,
      files: {
        "nuxt.config.ts": "export default defineNuxtConfig({ modules: [() => {}] })",
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date(current ? Date.now() + 60_000 : 0).toISOString(),
          autoImportEnabled: true,
          autoImportHasResolver: resolver,
          runtimeAutoImports,
          autoImports: runtimeAutoImports,
        }),
        "app/middleware/auth.ts":
          "export default defineNuxtRouteMiddleware(() => { navigateTo('/login') })",
      },
    });
    expect(result.project.nuxt?.autoImportsAuthoritative).toBe(current);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.fix?.kind).toBe(safe ? "safe" : undefined);
  },
);

test.each([
  ["", "export default defineNuxtRouteMiddleware(guard)", false],
  [
    "import { defineNuxtRouteMiddleware as wrap } from '#imports'",
    "export default wrap(guard)",
    false,
  ],
  ["import * as helpers from '#imports'", "helpers.addRouteMiddleware('auth', guard)", false],
  ["import { routeGuard as wrap } from '#imports'", "export default wrap(guard)", true],
  [
    "import { defineNuxtRouteMiddleware } from '#app'",
    "export default defineNuxtRouteMiddleware(guard)",
    true,
  ],
] as const)(
  "checks middleware auto-import provenance (%s %s)",
  async (imports, registration, safe) => {
    const runtimeAutoImports = [
      { name: "wrapGuard", as: "defineNuxtRouteMiddleware", from: "./app/utils/wrap-guard" },
      { name: "wrapGuard", as: "addRouteMiddleware", from: "./app/utils/wrap-guard" },
      { name: "defineNuxtRouteMiddleware", as: "routeGuard", from: "#app/composables/router" },
    ];
    const result = await runRuleFixture({
      framework: "nuxt",
      rule: returnNavigateToInMiddleware,
      files: {
        ".nuxt/doctor.manifest.json": JSON.stringify({
          generatedAt: new Date().toISOString(),
          autoImportEnabled: true,
          runtimeAutoImports,
          autoImports: runtimeAutoImports,
        }),
        "app/utils/wrap-guard.ts":
          "export function wrapGuard(cb: () => void) { cb(); return false }",
        "app/middleware/auth.ts": `${imports}\nconst guard = () => { navigateTo('/login'); console.info('audit') }\n${registration}`,
      },
    });
    expect(result.project.nuxt?.autoImportsAuthoritative).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    if (safe) expect(result.diagnostics[0]?.fix?.kind).toBe("safe");
    else expect(result.diagnostics[0]?.fix).toBeFalsy();
  },
);

test.each([
  `() => navigateTo("/login")`,
  `async () => await navigateTo("/login")`,
  `() => { return /* preserve redirect result */ navigateTo("/login") }`,
  `() => { return true ? navigateTo("/login") : undefined }`,
  `() => true ? navigateTo("/login") : undefined`,
  `() => navigateTo("/login") as Promise<void>`,
  `() => condition && navigateTo("/login")`,
  `() => condition || navigateTo("/login")`,
  `() => condition ?? navigateTo("/login")`,
  `() => { return condition && navigateTo("/login") }`,
  `async () => condition || await navigateTo("/login")`,
  `() => condition && (navigateTo("/login") as Promise<void>)`,
  `() => condition ? otherCondition && navigateTo("/login") : undefined`,
])("accepts a returned navigation result: %s", async (handler) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: { "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(${handler})` },
  });

  expect(result.diagnostics).toHaveLength(0);
});

test.each([`() => { navigateTo("/login") }`, `async () => { await navigateTo("/login") }`])(
  "offers a return insertion for a standalone navigation statement: %s",
  async (handler) => {
    const source = `export default defineNuxtRouteMiddleware(${handler})`;
    const result = await runRuleFixture({
      framework: "nuxt",
      rule: returnNavigateToInMiddleware,
      files: { "app/middleware/auth.ts": source },
    });

    expect(result.diagnostics).toHaveLength(1);
    const edit = result.diagnostics[0]?.fix?.edits?.[0];
    expect(edit).toBeDefined();
    expect(source.slice(edit!.range.start)).toMatch(/^(?:await )?navigateTo/);
    expect(edit!.text).toBe("return ");
  },
);

test("does not insert a return inside a variable initializer", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: {
      "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(() => {
  const navigation = navigateTo("/login")
})`,
    },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.fix).toBeFalsy();
});

test.each([
  `() => { condition && navigateTo("/login") }`,
  `() => { navigateTo("/login") && undefined }`,
  `() => navigateTo("/login") && condition`,
  `() => navigateTo("/login") || condition`,
  `() => navigateTo("/login") ?? condition`,
])("reports a navigation result that is not returned: %s", async (handler) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: { "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(${handler})` },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.fix).toBeFalsy();
});

test("does not insert a top-level return in a middleware module", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: { "app/middleware/auth.ts": `navigateTo("/login")` },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.fix).toBeFalsy();
});

test.each([
  `const guard = () => { navigateTo('/login') }; export default defineNuxtRouteMiddleware(guard)`,
  `const guard = () => { navigateTo('/login') }; export default guard`,
  `function guard() { navigateTo('/login') }; const alias = guard; export default alias`,
  `import { defineNuxtRouteMiddleware as defineGuard } from '#app'; export default defineGuard(() => { navigateTo('/login') })`,
  `export default defineNuxtRouteMiddleware((() => { navigateTo('/login') }) satisfies RouteMiddleware)`,
  `const guard = () => { navigateTo('/login') }; addRouteMiddleware('auth', guard)`,
  `const guard = () => { navigateTo('/login') }; addRouteMiddleware(guard)`,
  `declare function computeName(): string; const guard = () => { navigateTo('/login') }; addRouteMiddleware(computeName(), guard, { global: true })`,
])("offers the safe edit for a resolvable handler: %s", async (source) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: { "app/middleware/auth.ts": source },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.fix?.kind).toBe("safe");
  expect(result.diagnostics[0]?.fix?.edits?.[0]?.text).toBe("return ");
});

test.each([
  `export default unknownWrapper(() => { navigateTo('/login') })`,
  `const defineNuxtRouteMiddleware = unknownWrapper; export default defineNuxtRouteMiddleware(() => { navigateTo('/login') })`,
  `function guard() { navigateTo('/login') }; guard = otherGuard; export default guard`,
  `export default () => {}; defineNuxtRouteMiddleware(() => { navigateTo('/login') })`,
  `addRouteMiddleware(...registration, () => { navigateTo('/login') })`,
])("withholds the edit and nested-function claim for an unproven handler: %s", async (source) => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: { "app/middleware/auth.ts": source },
  });

  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.fix).toBeFalsy();
  expect(result.diagnostics[0]?.suggestion).not.toContain("nested function");
});

test("offers no safe return inside a watcher callback (NationalGenomicsInfrastructure/ngi-firn app/middleware/authadmin.ts:8)", async () => {
  const result = await runRuleFixture({
    framework: "nuxt",
    rule: returnNavigateToInMiddleware,
    files: {
      "app/middleware/authadmin.ts": `export default defineNuxtRouteMiddleware(() => {
  const { session } = useUserSession()
  watch(session, () => {
    if (!session.value?.user?.isAdminClientside) {
      navigateTo('/firn')
    }
  }, { immediate: true })
})`,
      "app/middleware/auth.ts": `export default defineNuxtRouteMiddleware(() => {
  const { loggedIn } = useUserSession()
  if (!loggedIn.value) {
    navigateTo('/login')
  }
})`,
    },
  });

  const byFile = Object.fromEntries(
    result.diagnostics.map((item) => [item.file?.split("/").at(-1), item]),
  );
  expect(byFile["authadmin.ts"]?.fix).toBeFalsy();
  expect(byFile["authadmin.ts"]?.suggestion).toContain("Move the check out of the nested function");
  expect(byFile["auth.ts"]?.fix?.kind).toBe("safe");
  expect(byFile["auth.ts"]?.fix?.edits?.[0]?.text).toBe("return ");
});
