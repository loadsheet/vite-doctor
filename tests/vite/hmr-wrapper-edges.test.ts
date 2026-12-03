import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../src/core/testkit.ts";
import { requireDisposeForSideEffects } from "../../src/rule-packs/vite/rules/plugin-hmr.ts";

const viteProject = createProjectFixture({ framework: "vite" });
afterAll(() => viteProject.dispose());

// The interpreter sees through type syntax and parentheses around a handle, a callee or a key.
for (const [name, source, leaks] of [
  [
    "as cast and non-null around the handle",
    "const timer = setInterval(refresh, 1); import.meta.hot.dispose(() => clearInterval((timer as number)!))",
    false,
  ],
  [
    "angle-bracket assertion around the handle",
    "const timer = setInterval(refresh, 1); import.meta.hot.dispose(() => clearInterval(<number>timer))",
    false,
  ],
  [
    "satisfies around the handle",
    "const timer = setInterval(refresh, 1); import.meta.hot.dispose(() => clearInterval(timer satisfies number))",
    false,
  ],
  [
    "parentheses around the handle and the callee",
    "const timer = setInterval(refresh, 1); import.meta.hot.dispose(() => (clearInterval)((timer)))",
    false,
  ],
  [
    "cast around the dispose callback",
    "const timer = setInterval(refresh, 1); import.meta.hot.dispose((() => clearInterval(timer)) as () => void)",
    false,
  ],
  [
    "string-literal key reads the stored handle",
    "const state = { id: setInterval(refresh, 1) }; import.meta.hot.dispose(() => clearInterval(state['id']))",
    false,
  ],
  [
    "other key does not read the stored handle",
    "const state = { id: setInterval(refresh, 1) }; import.meta.hot.dispose(() => clearInterval(state['other']))",
    true,
  ],
  [
    "assignment to an undeclared name is still reported",
    "timer = setInterval(refresh, 1); import.meta.hot.dispose(() => clearInterval(timer))",
    true,
  ],
  [
    "var declared inside a block is visible to the dispose callback",
    "{ var timer = setInterval(refresh, 1) } import.meta.hot.dispose(() => clearInterval(timer))",
    false,
  ],
  [
    "let declared inside a block is not the outer name",
    "let timer; { let timer = setInterval(refresh, 1) } import.meta.hot.dispose(() => clearInterval(timer))",
    true,
  ],
  [
    "function declared in a function body is not evaluated before it is called",
    "function setup() { function stop() { clearInterval(timer) } const timer = setInterval(refresh, 1); return stop } const stop = setup(); import.meta.hot.dispose(() => stop())",
    false,
  ],
] as const) {
  test(name, async () => {
    const result = await viteProject.run({
      rule: requireDisposeForSideEffects,
      files: { "src/main.ts": `function refresh() {}; import.meta.hot.accept(); ${source}` },
    });
    expect(result.diagnostics.length > 0).toBe(leaks);
  });
}
