import type { RuleDocument, RuleUsefulLink } from "./types.js";

type LinkRule = Pick<RuleDocument, "id" | "category" | "framework" | "docsUrl">;
type LinkEntry = readonly [title: string, url: string];

interface LinkGroup {
  /** A rule id, or a predicate over the rule. */
  when: string | ((rule: LinkRule) => boolean);
  links: readonly LinkEntry[];
}

const bridgedEslintVueRules: Record<string, string[]> = {
  "vue/props/no-mutating-props": ["no-mutating-props"],
  "vue/reactivity/no-computed-side-effects": [
    "no-side-effects-in-computed-properties",
    "no-async-in-computed-properties",
  ],
  "vue/template/no-v-if-with-v-for": ["no-use-v-if-with-v-for"],
  "vue/attrs/no-duplicate-attr-inheritance": ["no-duplicate-attr-inheritance"],
  "vue/props/no-required-prop-with-default": ["no-required-prop-with-default"],
};

const bridgedEslintVueGroups: LinkGroup[] = Object.entries(bridgedEslintVueRules).map(
  ([id, eslintRules]) => ({
    when: id,
    links: eslintRules.map((eslintRule): LinkEntry => [
      `eslint-plugin-vue ${eslintRule}`,
      `https://eslint.vuejs.org/rules/${eslintRule}.html`,
    ]),
  }),
);

// Groups apply in order. A later link with the same URL replaces the title but keeps its place.
const linkGroups: LinkGroup[] = [
  {
    when: "vue/template/prefer-same-name-prop-shorthand",
    links: [
      [
        "Vue same-name shorthand",
        "https://vuejs.org/guide/essentials/template-syntax.html#same-name-shorthand",
      ],
      ["eslint-plugin-vue v-bind-style", "https://eslint.vuejs.org/rules/v-bind-style.html"],
    ],
  },
  {
    when: "vue/template/html-button-has-type",
    links: [
      [
        "HTML button type",
        "https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/button#type",
      ],
    ],
  },
  {
    when: "vue/template/no-useless-template-attributes",
    links: [
      [
        "eslint-plugin-vue no-useless-template-attributes",
        "https://eslint.vuejs.org/rules/no-useless-template-attributes.html",
      ],
    ],
  },
  {
    when: "vue/component/max-props",
    links: [
      [
        "vuejs-ai vue-best-practices: component boundaries",
        "https://github.com/vuejs-ai/skills/pull/54",
      ],
      ["Vue slots", "https://vuejs.org/guide/components/slots.html"],
      ["eslint-plugin-vue max-props", "https://eslint.vuejs.org/rules/max-props.html"],
    ],
  },
  {
    when: "vite/build/no-node-builtin-in-client-chunk",
    links: [
      [
        "Vite: module externalized for browser compatibility",
        "https://vite.dev/guide/troubleshooting.html#module-externalized-for-browser-compatibility",
      ],
      ["Vite Environment API", "https://vite.dev/guide/api-environment.html"],
    ],
  },
  {
    when: "vite/hmr/no-circular-import-at-hmr-boundary",
    links: [
      ["Vite HMR API", "https://vite.dev/guide/api-hmr.html"],
      [
        "Vue Router composition API",
        "https://router.vuejs.org/guide/advanced/composition-api.html",
      ],
      ["DOC0001: circular dependencies", "/diagnostics/DOC0001"],
    ],
  },
  {
    when: "pinia/state/no-action-bypass",
    links: [
      [
        "Pinia mutating the state",
        "https://pinia.vuejs.org/core-concepts/state.html#Mutating-the-state",
      ],
      ["Pinia actions", "https://pinia.vuejs.org/core-concepts/actions.html"],
    ],
  },
  {
    when: "pinia/state/no-store-destructure",
    links: [
      ["Pinia storeToRefs()", "https://pinia.vuejs.org/api/pinia/functions/storeToRefs.html"],
    ],
  },
  {
    when: "pinia/stores/no-module-scope-store",
    links: [["Pinia SSR", "https://pinia.vuejs.org/ssr/"]],
  },
  {
    when: "pinia/stores/no-unreturned-setup-state",
    links: [["Pinia state", "https://pinia.vuejs.org/core-concepts/state.html"]],
  },
  {
    when: "nuxt/ssr/no-request-data-in-module-state",
    links: [["Nuxt useState", "https://nuxt.com/docs/4.x/api/composables/use-state"]],
  },
  {
    when: "nuxt/ssr/no-request-state-in-cached-page",
    links: [
      [
        "Nuxt hybrid rendering",
        "https://nuxt.com/docs/4.x/guide/concepts/rendering#hybrid-rendering",
      ],
      ["Nitro route rules", "https://nitro.build/guide/routing#route-rules"],
    ],
  },
  {
    when: "nitro/state/no-request-data-in-module-state",
    links: [["Nitro cached functions", "https://nitro.build/docs/cache"]],
  },
  {
    when: "vue/props/no-unused-props",
    links: [["Vue fallthrough attributes", "https://vuejs.org/guide/components/attrs.html"]],
  },
  {
    when: "vue/state/no-external-shared-state-mutation",
    links: [
      [
        "Vue simple state management with the Reactivity API",
        "https://vuejs.org/guide/scaling-up/state-management.html#simple-state-management-with-reactivity-api",
      ],
      ["Pinia", "https://pinia.vuejs.org/"],
    ],
  },
  {
    when: "vue/ssr/no-invalid-root-nesting",
    links: [
      ["Vue hydration mismatch", "https://vuejs.org/guide/scaling-up/ssr.html#hydration-mismatch"],
      [
        "HTML parsing: the in body insertion mode",
        "https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-inbody",
      ],
    ],
  },
  {
    when: "vue/attrs/no-multi-root-fallthrough",
    links: [
      [
        "Vue attribute inheritance on multiple root nodes",
        "https://vuejs.org/guide/components/attrs.html#attribute-inheritance-on-multiple-root-nodes",
      ],
      [
        "Vue disabling attribute inheritance",
        "https://vuejs.org/guide/components/attrs.html#disabling-attribute-inheritance",
      ],
    ],
  },
  {
    when: "vue/reactivity/no-shallow-ref-deep-mutation",
    links: [
      [
        "Vue reducing reactivity overhead for large immutable structures",
        "https://vuejs.org/guide/best-practices/performance.html#reduce-reactivity-overhead-for-large-immutable-structures",
      ],
      ["Vue triggerRef()", "https://vuejs.org/api/reactivity-advanced.html#triggerref"],
    ],
  },
  {
    when: "vue/watch/no-property-read-source",
    links: [["Vue watch()", "https://vuejs.org/api/reactivity-core.html#watch"]],
  },
  {
    when: "vue/router/no-redirect-cycle",
    links: [
      [
        "Vue Router redirect and alias",
        "https://router.vuejs.org/guide/essentials/redirect-and-alias.html",
      ],
    ],
  },
  {
    when: "nuxt/routing/no-global-middleware-redirect-loop",
    links: [
      ["Nuxt route middleware", "https://nuxt.com/docs/4.x/directory-structure/app/middleware"],
      ["Nuxt navigateTo", "https://nuxt.com/docs/4.x/api/utils/navigate-to"],
    ],
  },
  {
    when: "vue/attrs/require-explicit-emits",
    links: [
      [
        "Vue declaring emitted events",
        "https://vuejs.org/guide/components/events.html#declaring-emitted-events",
      ],
      [
        "Vue v-on listener inheritance",
        "https://vuejs.org/guide/components/attrs.html#v-on-listener-inheritance",
      ],
    ],
  },
  {
    when: "vue/template/no-index-key-on-stateful-list",
    links: [
      ["Vue TransitionGroup", "https://vuejs.org/guide/built-ins/transition-group.html"],
      [
        "eslint-plugin-vue require-v-for-key",
        "https://eslint.vuejs.org/rules/require-v-for-key.html",
      ],
    ],
  },
  {
    when: "vue/template/no-dupe-v-else-if",
    links: [
      [
        "eslint-plugin-vue no-dupe-v-else-if",
        "https://eslint.vuejs.org/rules/no-dupe-v-else-if.html",
      ],
    ],
  },
  {
    when: "vue/template/require-v-for-key",
    links: [
      [
        "Vue: maintaining state with key",
        "https://vuejs.org/guide/essentials/list.html#maintaining-state-with-key",
      ],
      ["Vue TransitionGroup", "https://vuejs.org/guide/built-ins/transition-group.html"],
      [
        "eslint-plugin-vue require-v-for-key",
        "https://eslint.vuejs.org/rules/require-v-for-key.html",
      ],
    ],
  },
  {
    when: "vue/template/require-toggle-inside-transition",
    links: [
      [
        "eslint-plugin-vue require-toggle-inside-transition",
        "https://eslint.vuejs.org/rules/require-toggle-inside-transition.html",
      ],
    ],
  },
  {
    when: "vue/template/prefer-true-attribute-shorthand",
    links: [
      [
        "eslint-plugin-vue prefer-true-attribute-shorthand",
        "https://eslint.vuejs.org/rules/prefer-true-attribute-shorthand.html",
      ],
      [
        "Vue boolean attributes",
        "https://vuejs.org/guide/essentials/template-syntax.html#boolean-attributes",
      ],
    ],
  },
  {
    when: "vue/component/no-prop-relay",
    links: [
      ["Vue slots", "https://vuejs.org/guide/components/slots.html"],
      ["Vue provide/inject", "https://vuejs.org/guide/components/provide-inject.html"],
    ],
  },
  ...bridgedEslintVueGroups,
  {
    when: (rule) => rule.id.includes("usefetch") || rule.id.includes("use-fetch"),
    links: [["Nuxt useFetch", "https://nuxt.com/docs/4.x/api/composables/use-fetch"]],
  },
  {
    when: "nuxt/routing/parent-page-requires-nuxtpage",
    links: [
      [
        "Nuxt nested routes",
        "https://nuxt.com/docs/4.x/guide/directory-structure/app/pages#nested-routes",
      ],
      ["NuxtPage", "https://nuxt.com/docs/4.x/api/components/nuxt-page"],
    ],
  },
  {
    when: "nuxt/layouts/app-renders-nuxtlayout",
    links: [
      ["Nuxt layouts", "https://nuxt.com/docs/4.x/guide/directory-structure/app/layouts"],
      ["NuxtLayout", "https://nuxt.com/docs/4.x/api/components/nuxt-layout"],
    ],
  },
  {
    when: "nuxt/pages/single-root-node",
    links: [
      ["Nuxt transitions", "https://nuxt.com/docs/4.x/getting-started/transitions"],
      ["Vue Transition", "https://vuejs.org/guide/built-ins/transition.html"],
    ],
  },
  {
    when: "nuxt/routing/navigate-to-external",
    links: [["Nuxt navigateTo", "https://nuxt.com/docs/4.x/api/utils/navigate-to"]],
  },
  {
    when: "nuxt/runtime/no-private-runtime-config-in-client",
    links: [
      ["Nuxt runtime config", "https://nuxt.com/docs/4.x/guide/going-further/runtime-config"],
    ],
  },
  {
    when: "nuxt/fetch/handler-must-return",
    links: [
      ["Nuxt useAsyncData", "https://nuxt.com/docs/4.x/api/composables/use-async-data"],
      ["Nuxt data fetching", "https://nuxt.com/docs/4.x/getting-started/data-fetching"],
    ],
  },
  {
    when: "nuxt/plugins/no-island-disabled-dependency",
    links: [
      ["Nuxt plugins", "https://nuxt.com/docs/4.x/guide/directory-structure/app/plugins"],
      ["NuxtIsland", "https://nuxt.com/docs/4.x/api/components/nuxt-island"],
    ],
  },
  {
    when: "nuxt/state/no-diverging-usestate-init",
    links: [
      ["Nuxt clearNuxtState", "https://nuxt.com/docs/4.x/api/utils/clear-nuxt-state"],
      ["Nuxt state management", "https://nuxt.com/docs/4.x/getting-started/state-management"],
    ],
  },
  {
    when: "nuxt/hydration/no-time-dependent-render-without-nuxttime-or-clientonly",
    links: [
      ["NuxtTime", "https://nuxt.com/docs/4.x/api/components/nuxt-time"],
      ["ClientOnly", "https://nuxt.com/docs/4.x/api/components/client-only"],
    ],
  },
  {
    when: (rule) => rule.id.includes("asyncdata") || rule.id.includes("async-data"),
    links: [["Nuxt useAsyncData", "https://nuxt.com/docs/4.x/api/composables/use-async-data"]],
  },
  {
    when: (rule) => rule.category === "fetch",
    links: [["Nuxt data fetching", "https://nuxt.com/docs/4.x/getting-started/data-fetching"]],
  },
  {
    when: (rule) => rule.category === "routing" || rule.category === "middleware",
    links: [["Nuxt routing", "https://nuxt.com/docs/4.x/getting-started/routing"]],
  },
  {
    when: (rule) => rule.category === "runtime",
    links: [
      ["Nuxt runtime config", "https://nuxt.com/docs/4.x/guide/going-further/runtime-config"],
    ],
  },
  {
    when: (rule) => rule.category === "images",
    links: [["Nuxt Image", "https://image.nuxt.com/"]],
  },
  {
    when: (rule) => rule.framework === "nitro",
    links: [["Nitro handlers", "https://nitro.build/docs/routing"]],
  },
  {
    when: "nitro/cache/require-varies-for-header-read",
    links: [["Nitro cache", "https://nitro.build/guide/cache"]],
  },
  {
    when: (rule) => rule.id.startsWith("nitro/storage/"),
    links: [["Nitro KV storage", "https://nitro.build/docs/storage"]],
  },
  {
    when: "nitro/handler/require-waituntil-for-background-work",
    links: [
      ["Cloudflare waitUntil", "https://developers.cloudflare.com/workers/runtime-apis/context/"],
      [
        "Vercel waitUntil",
        "https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package",
      ],
    ],
  },
  {
    when: (rule) => rule.framework === "vite" && rule.category === "env",
    links: [["Vite env variables and modes", "https://vite.dev/guide/env-and-mode/"]],
  },
  {
    when: (rule) => rule.framework === "vite" && rule.category === "plugins",
    links: [["Vite plugin API", "https://vite.dev/guide/api-plugin"]],
  },
  {
    when: (rule) => rule.id.includes("prefer-use-storage"),
    links: [["VueUse useStorage", "https://vueuse.org/core/useStorage/"]],
  },
  {
    when: (rule) =>
      rule.id.includes("prefer-useevent-listener") || rule.id.includes("prefer-use-event-listener"),
    links: [["VueUse useEventListener", "https://vueuse.org/core/useeventlistener/"]],
  },
  {
    when: (rule) => rule.id.includes("prefer-usewindow-size"),
    links: [["VueUse useWindowSize", "https://vueuse.org/core/usewindowsize/"]],
  },
  {
    when: (rule) => rule.id.includes("prefer-usebreakpoints"),
    links: [["VueUse useBreakpoints", "https://vueuse.org/core/usebreakpoints/"]],
  },
];

export function ruleUsefulLinks(rule: LinkRule): RuleUsefulLink[] {
  const links = new Map<string, RuleUsefulLink>();
  if (rule.docsUrl) links.set(rule.docsUrl, { title: "Rule reference", url: rule.docsUrl });
  for (const group of linkGroups) {
    const applies = typeof group.when === "string" ? group.when === rule.id : group.when(rule);
    if (!applies) continue;
    for (const [title, url] of group.links) links.set(url, { title, url });
  }
  return [...links.values()];
}
