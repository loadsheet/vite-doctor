import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../src/core/testkit.ts";
import { requireDisposeForSideEffects } from "../../src/rule-packs/vite/rules/plugin-hmr.ts";

const viteProject = createProjectFixture({ framework: "vite" });
afterAll(() => viteProject.dispose());

// The interpreter fires each listener with `{ type: <event name> }`, whatever shape the name has.
const fires =
  "let timer; const handler = (event) => { if (event.type === 'click') timer = setInterval(refresh) }";
const firesUnless =
  "let timer; const handler = (event) => { if (event.type !== 'click') timer = setInterval(refresh) }";
const firesTruthy =
  "let timer; const handler = (event) => { if (event.type) timer = setInterval(refresh) }";
const dispose = "import.meta.hot.dispose(() => clearTimeout(timer))";

const cases = [
  ["string event name", `${fires}; addEventListener('click', handler); ${dispose}`],
  ["template event name", `${fires}; addEventListener(\`click\`, handler); ${dispose}`],
  [
    "event name with a substitution",
    `${fires}; addEventListener(\`cl\${'ick'}\`, handler); ${dispose}`,
  ],
  [
    "event name from a constant",
    `${fires}; const name = 'click'; addEventListener(name, handler); ${dispose}`,
  ],
  [
    "event name from a parameter",
    `${fires}; function on(name) { addEventListener(name, handler) } on(other); ${dispose}`,
  ],
  ["event name from a call", `${fires}; addEventListener(eventName(), handler); ${dispose}`],
  [
    "event name from an unknown global member",
    `${fires}; addEventListener(names.click, handler); ${dispose}`,
  ],
  ["numeric event name", `${fires}; addEventListener(1, handler); ${dispose}`],
  ["null event name", `${fires}; addEventListener(null, handler); ${dispose}`],
  ["missing event name", `${fires}; addEventListener(); ${dispose}`],
  ["negated check with a string", `${firesUnless}; addEventListener('click', handler); ${dispose}`],
  [
    "negated check with a parameter",
    `${firesUnless}; function on(name) { addEventListener(name, handler) } on(other); ${dispose}`,
  ],
  ["truthy check with a string", `${firesTruthy}; addEventListener('click', handler); ${dispose}`],
  [
    "truthy check with a parameter",
    `${firesTruthy}; function on(name) { addEventListener(name, handler) } on(other); ${dispose}`,
  ],
  ["truthy check with a missing name", `${firesTruthy}; addEventListener(); ${dispose}`],
  ["truthy check with a null name", `${firesTruthy}; addEventListener(null, handler); ${dispose}`],
  [
    "truthy check with a regexp name",
    `${firesTruthy}; addEventListener(/click/, handler); ${dispose}`,
  ],
  [
    "removal by a template name",
    `${firesTruthy}; addEventListener('click', handler); import.meta.hot.dispose(() => { clearTimeout(timer); removeEventListener(\`click\`, handler) })`,
  ],
  [
    "removal by another name",
    `${firesTruthy}; addEventListener('click', handler); import.meta.hot.dispose(() => { removeEventListener('keyup', handler) })`,
  ],
  [
    "removal through a parameter name",
    `let timer; function on(name) { addEventListener(name, refresh); import.meta.hot.dispose(() => removeEventListener(name, refresh)) } on(other)`,
  ],
  [
    "removal with a different parameter name",
    `let timer; function on(name, other) { addEventListener(name, refresh); import.meta.hot.dispose(() => removeEventListener(other, refresh)) } on(one, two)`,
  ],
  [
    "call receiver is a member",
    `${firesTruthy}; document.body.addEventListener('click', handler); ${dispose}`,
  ],
  [
    "call receiver is a local binding",
    `${firesTruthy}; const target = { addEventListener() {} }; target.addEventListener('click', handler); ${dispose}`,
  ],
  [
    "optional member receiver",
    `${firesTruthy}; target?.addEventListener('click', handler); ${dispose}`,
  ],
  ["null handler", "addEventListener('click', null); import.meta.hot.dispose(() => {})"],
  ["undefined handler", "addEventListener('click', undefined); import.meta.hot.dispose(() => {})"],
  [
    "capture as a string",
    `${firesTruthy}; addEventListener('click', handler, 'yes'); import.meta.hot.dispose(() => { clearTimeout(timer); removeEventListener('click', handler, 'yes') })`,
  ],
  [
    "capture as a number against a boolean",
    `${firesTruthy}; addEventListener('click', handler, 1); import.meta.hot.dispose(() => { clearTimeout(timer); removeEventListener('click', handler, true) })`,
  ],
  [
    "capture null against false",
    `${firesTruthy}; addEventListener('click', handler, null); import.meta.hot.dispose(() => { clearTimeout(timer); removeEventListener('click', handler, false) })`,
  ],
  [
    "once and passive getters",
    "const options = { get once() { setInterval(refresh); return true }, get passive() { return true } }; addEventListener('click', refresh, options); import.meta.hot.dispose(() => {})",
  ],
  [
    "once from a call",
    "addEventListener('click', refresh, { once: flag() }); import.meta.hot.dispose(() => {})",
  ],
  [
    "throwing signal getter",
    "const options = { get signal() { throw new Error() } }; try { addEventListener('click', refresh, options) } catch {} import.meta.hot.dispose(() => {})",
  ],
  [
    "throwing passive getter",
    "const options = { get passive() { throw new Error() } }; try { addEventListener('click', refresh, options) } catch {} import.meta.hot.dispose(() => {})",
  ],
] as const;

test("listeners fire with the event name as written and match their removals", async () => {
  const leaks: Record<string, boolean> = {};
  for (const [name, source] of cases) {
    const result = await viteProject.run({
      rule: requireDisposeForSideEffects,
      files: { "src/main.ts": `function refresh() {}; import.meta.hot.accept(); ${source}` },
    });
    leaks[name] = result.diagnostics.length > 0;
  }
  expect(leaks).toMatchInlineSnapshot(`
    {
      "call receiver is a local binding": true,
      "call receiver is a member": true,
      "capture as a number against a boolean": true,
      "capture as a string": true,
      "capture null against false": true,
      "event name from a call": true,
      "event name from a constant": true,
      "event name from a parameter": true,
      "event name from an unknown global member": true,
      "event name with a substitution": true,
      "missing event name": false,
      "negated check with a parameter": true,
      "negated check with a string": true,
      "null event name": true,
      "null handler": false,
      "numeric event name": true,
      "once and passive getters": true,
      "once from a call": true,
      "optional member receiver": true,
      "removal by a template name": true,
      "removal by another name": true,
      "removal through a parameter name": false,
      "removal with a different parameter name": true,
      "string event name": true,
      "template event name": true,
      "throwing passive getter": false,
      "throwing signal getter": false,
      "truthy check with a missing name": false,
      "truthy check with a null name": true,
      "truthy check with a parameter": true,
      "truthy check with a regexp name": true,
      "truthy check with a string": true,
      "undefined handler": true,
    }
  `);
});
