import { expect, test } from "vite-plus/test";
import { runVueSfcRuleFixture } from "../../rule-fixtures.ts";
import { noSetupPropsDestructure } from "../../../src/rule-packs/vue/rules/vue/no-setup-props-destructure.ts";

const destructure = "{ const { a } = props; return a }";

test.each([
  [`export default { ['setup'](props) ${destructure} }`, 1],
  [`export default { 'setup'(props) ${destructure} }`, 1],
  [`export default { [\`setup\`](props) ${destructure} }`, 0],
  [`export default { [setup](props) ${destructure} }`, 0],
  [`export default { setup: <any>((props) => ${destructure}) }`, 0],
  [`export default <any>{ setup(props) ${destructure} }`, 0],
  [`const c = { setup(props) ${destructure} }; export default c as any`, 0],
  [`let c = { setup(props) ${destructure} }; export default c`, 0],
  [`const c = { setup(props) ${destructure} }; export default c`, 1],
  [`export default Vue.defineComponent({ setup(props) ${destructure} })`, 1],
  [
    `import * as Vue from 'vue'; export default Vue['defineComponent']({ setup(props) ${destructure} })`,
    1,
  ],
  [
    `import * as Vue from 'vue'; export default Vue[\`defineComponent\`]({ setup(props) ${destructure} })`,
    1,
  ],
  [`import * as Vue from 'vue'; export default Vue.other({ setup(props) ${destructure} })`, 0],
  [`export default defineComponent({ setup(props) ${destructure} })`, 1],
  [`export default defineComponent(<any>{ setup(props) ${destructure} })`, 0],
  [`export default defineComponent({ setup(props) ${destructure} } as any)`, 1],
  [
    `import { defineComponent } from '#imports'; export default defineComponent({ setup(props) ${destructure} })`,
    0,
  ],
  [
    `import type { defineComponent } from 'vue'; export default defineComponent({ setup(props) ${destructure} })`,
    0,
  ],
  [`export default { setup(props) { const [a] = props; return a } }`, 1],
  [`export default { setup([a]) { return a } }`, 1],
  [`export default { setup() { return {} } }`, 0],
])("setup props shape %#: %s", async (script, expected) => {
  const result = await runVueSfcRuleFixture(
    noSetupPropsDestructure,
    `<script lang="ts">${script}</script>`,
  );
  expect(result.diagnostics).toHaveLength(expected);
});
