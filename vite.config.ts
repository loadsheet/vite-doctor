import { configDefaults, defineConfig } from "vite-plus";
import { fileURLToPath } from "node:url";

const ruleFileImports = ["node:fs", "fs", "node:fs/promises", "fs/promises"].map((name) => ({
  name,
  message: "Rules read files through ctx.fs so Doctor can track their inputs.",
}));
const untrackedReadHelpers = {
  group: ["**/core/internal/runtime-graph.js", "**/core/internal/source-inventory.js"],
  importNames: ["isNuxtManifestConfigurationCurrent", "selectScanFiles"],
  message: "This helper reads files Doctor cannot track as Rule inputs.",
};

export default defineConfig({
  pack: {
    deps: { neverBundle: ["eslint-plugin-vue", "oxc-parser", "typescript"] },
  },
  staged: {
    "*": "vp check --fix",
  },
  fmt: { ignorePatterns: ["**/dist/**", "**/.vue-doctor/**"] },
  lint: {
    ignorePatterns: [
      "**/dist/**",
      "**/.vue-doctor/**",
      "docs/app/**",
      "docs/server/**",
      "docs/examples/**",
      "tests/fixtures/**",
    ],
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ["src/rule-packs/**/*.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ruleFileImports,
              patterns: [untrackedReadHelpers],
            },
          ],
          "no-restricted-properties": [
            "error",
            { object: "ts", property: "sys", message: "Rules read files through ctx.fs." },
            {
              object: "process",
              property: "env",
              message: "Rule results must not depend on the environment.",
            },
            {
              object: "process",
              property: "cwd",
              message: "Rules resolve paths from ctx.project.root.",
            },
          ],
        },
      },
      {
        // The Nuxt module runs inside the Nuxt host and writes the Doctor manifest; it is not a Rule.
        files: ["src/rule-packs/nuxt/module.ts", "src/rule-packs/nuxt/module/*.ts"],
        rules: { "no-restricted-imports": "off", "no-restricted-properties": "off" },
      },
      {
        // Typed AST code. A directory joins this list once it no longer uses `AnyNode`.
        // A later override replaces an earlier rule's options, so this entry repeats the ctx.fs
        // import restrictions for the rule-pack directories it lists.
        files: [
          "src/core/ast.ts",
          "src/core/file-facts.ts",
          "src/core/internal/doctor-helpers/**/*.ts",
          "src/core/internal/rule-runner.ts",
          "src/core/internal/script.ts",
          "src/core/internal/script-index.ts",
          "src/core/internal/script-scope.ts",
          "src/core/project-info.ts",
          "src/core/syntax-types.ts",
          "src/rule-packs/design-system/**/*.ts",
          "src/rule-packs/h3/**/*.ts",
          "src/rule-packs/mcp/**/*.ts",
          "src/rule-packs/nuxt/{diagnostics,index,rules/index,rules/nuxt,rules/nuxt/{index,async-data,async-data/*,nuxt-config-ast,file-classification,client-only-files,app-source-directory,module-scope-state,runtime-branches,nuxt-app-binding,routing-bindings,import-boundaries,module-authoring,page-structure,component-mounts,component-layout-targets}}.ts",
          "src/rule-packs/nuxt/rules/nuxt/no-route-middleware-api-security.ts",
          "src/rule-packs/nuxt/rules/nuxt/{async-data-explicit-key-for-refreshable,async-data-handler-must-return,async-data-handler-pure,async-data-no-mutation-methods,cached-data-respects-refresh,forward-auth-headers-ssr,no-global-refresh-without-justification,no-manual-action-usefetch,no-mutation-toast-in-usefetch-callback,no-router-navigation-in-setup,no-subdir-plugin-auto-registration-assumption,post-fetch-requires-readonly-marker,prefer-seo-composables,preview-mode-global-refresh,require-stable-async-data-key,return-navigate-to-in-middleware}.ts",
          "src/rule-packs/nuxt/rules/nuxt/no-route-middleware-api-security/*.ts",
          "src/rule-packs/nuxt/review/authorization.ts",
          "src/rule-packs/nitro/**/*.ts",
          "src/rule-packs/package/**/*.ts",
          "src/rule-packs/pinia/**/*.ts",
          "src/rule-packs/typescript/**/*.ts",
          "src/rule-packs/vue/*.ts",
          "src/rule-packs/vue/rules/vue/{require-v-for-key,require-watcher-cleanup,restrict-v-html,script,shared,ssr-evidence,template-reads,vue-api}.ts",
          "src/rule-packs/vue/rules/vue/{require-use-prefix,resource-cleanup-evidence,ssr-values}/*.ts",
          "src/rule-packs/vue/rules/vue/{component-state,component-usage,data-allow-mismatch-surgical,define-props-watch-getter,first-render,html-button-has-type,html-nesting,i18n,i18n-imports,i18n-locales,i18n-usage,index}.ts",
          "src/rule-packs/vue/rules/vue/html-source/*.ts",
          "src/rule-packs/vue/rules/vue/{no-setup-state-from-browser-read,no-shallow-ref-deep-mutation,no-unpassed-props,no-unused-props,no-useless-template-attributes,no-v-if-with-v-for,no-watch-use-attrs,prefer-composable-ref-return,prefer-computed-over-watch-assign,prefer-define-model,prefer-props-destructure-defaults,prefer-same-name-prop-shorthand,prefer-stable-list-props,prefer-true-attribute-shorthand,prefer-type-props,prefer-use-event-listener,prefer-use-id-for-stable-ids,prefer-use-template-ref,require-lifecycle-cleanup,require-toggle-inside-transition}.ts",
          "src/rule-packs/vue/rules/vue/{require-explicit-emits,require-post-flush-for-dom-watch}/*.ts",
          "src/rule-packs/vue/rules/vue/{list-item-state,macro-types,max-props,no-async-watch-effect-after-await-read,no-browser-api-in-setup,no-computed-side-effects,no-constant-computed,no-dupe-v-else-if,no-duplicate-attr-inheritance,no-external-shared-state-mutation,no-index-key-on-stateful-list,no-invalid-root-nesting,no-multi-root-fallthrough,no-mutating-props,no-mutation-in-on-updated,no-on-watcher-cleanup-after-await,no-property-read-watch-source,no-prop-relay,no-random-or-local-time-render,no-reactive-destructure,no-redirect-cycle,no-ref-as-operand,no-required-prop-with-default,no-setup-props-destructure}.ts",
          "src/rule-packs/vue/rules/vue/{list-item-state,no-dupe-v-else-if,no-external-shared-state-mutation}/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{execution-evidence,vueuse-callback-evidence}.ts",
          "src/rule-packs/nuxt/rules/nuxt/execution-evidence/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{browser-global-callers,evidence,storage-render-context}.ts",
          "src/rule-packs/nuxt/rules/nuxt/browser-global-callers/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{composable-analysis,composable-placement,data-factory-registration,create-use-fetch-must-be-exported-in-scanned-dir,keyed-composable-registration-required,prefer-create-use-fetch,no-ssr-refetch-of-shared-key}.ts",
          "src/rule-packs/nuxt/rules/nuxt/{composable-analysis,no-ssr-refetch-of-shared-key}/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{no-unsafe-use-head-script,prefer-use-head-safe-for-untrusted-values,no-request-data-in-module-state,no-request-state-in-cached-page,no-module-scope-request-state,no-await-inside-custom-wrapper,no-private-runtime-config-in-client,no-non-serializable-use-state,no-diverging-usestate-init,prefer-use-cookie-for-initial-client-state,prefer-explicit-use-state-key-in-exported-composables}.ts",
          "src/rule-packs/nuxt/rules/nuxt/no-unsafe-use-head-script/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{no-unhashed-build-cache-input,no-runtime-env-in-build-options,no-per-build-value-in-cache-key,no-global-middleware-redirect-loop,navigate-to-external,no-ignored-compatibility-config,no-secret-in-public-config,no-island-disabled-plugin-dependency,module-explicit-runtime-imports,module-require-meta,module-resolve-runtime-paths,module-runtime-auto-imports}.ts",
          "src/rule-packs/nuxt/rules/nuxt/no-unhashed-build-cache-input/*.ts",
          "src/rule-packs/nuxt/rules/{bundled-image-source,remote-image-source,nuxt-image,docus,docus-links,nuxt-better-auth,nuxt-content,nuxt-scripts,nuxt-ui,nuxthub,vueuse,vueuse-runtime,vueuse-storage}.ts",
          "src/rule-packs/nuxt/rules/{vueuse,vueuse-storage}/*.ts",
          "src/rule-packs/nuxt/rules/nuxt/{app-only-evidence,server-type-origin,no-app-code-in-server,no-server-utils-in-app,no-vue-or-nitro-context-in-shared,nested-auto-import-scan,nested-auto-imports,no-nested-autoimport-assumption,no-nested-shared-autoimport-assumption,no-explicit-auto-import,no-auto-import-collision,prefer-app-directory-placement,export-name-matches-file,prefer-alias-over-relative-parent}.ts",
          "src/rule-packs/nuxt/rules/nuxt/{app-renders-nuxt-layout,keepalive-requires-max,parent-page-requires-nuxt-page,prefer-nuxt-link,single-root-node,require-client-only-fallback,prefer-nuxt-page-over-router-view,prefer-nuxt-use-route,no-route-object-page-key,no-use-route-in-middleware,no-legacy-process-client-server,no-conflicting-use-fetch-import,no-raw-fetch-in-setup,og-image-template,no-browser-global-in-universal-code,no-browser-side-effects-in-setup,no-composable-after-await,native-async-context,no-plain-env-in-app-code,no-hash-sensitive-route-fullpath-in-ssr-markup,no-time-dependent-render-without-nuxt-time-or-client-only}.ts",
          "src/rule-packs/vite/rules/plugin-hmr.ts",
          "src/rule-packs/vite/rules/plugin-hmr/**/*.ts",
          "src/rule-packs/vite/rules/define/**/*.ts",
          "src/rule-packs/vite/rules/virtual-ids/**/*.ts",
          "src/rule-packs/vite/{index,rules/{assets,barrels,build,build-evidence,config-paths,env,env-type-projects,hmr-cycles,html-module-scripts,imports,index,loadenv-define,plugin-apply,plugin-config,plugin-package,response-bridge,server,shared,ssr,static-aliases,static-config,worker}}.ts",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: ruleFileImports,
              patterns: [
                untrackedReadHelpers,
                {
                  group: ["**"],
                  importNames: ["AnyNode"],
                  message: "Use the oxc node types from core/ast.ts.",
                },
              ],
            },
          ],
        },
      },
      {
        // Typed, but re-exports `AnyNode` for the Nuxt rules that still import it from here.
        files: ["src/rule-packs/nuxt/rules/nuxt/shared.ts"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
          "no-restricted-imports": [
            "error",
            { paths: ruleFileImports, patterns: [untrackedReadHelpers] },
          ],
        },
      },
      {
        // Typed core code that is not a Rule: the same ratchet without the ctx.fs import limits.
        files: [
          "src/core/{diagnostic-code-map,diagnostic-constants,diagnostic-metadata,diagnostic-registry,diagnostics,internal-diagnostic-handles}.ts",
          "src/core/internal/{atomic-write,cache-directory,cache-store,cache-store-format,diagnostic-policy,diagnostics,fix-application,unused-suppressions}.ts",
          "src/core/internal/{component-facts,component-facts-bindings,component-facts-options,component-facts-props,component-facts-script,component-facts-template,component-inventory}.ts",
          "src/core/internal/{request-values,request-values-bindings,request-values-flow,request-values-setup,sfc,shared-state-sources,shared-state-writes,template}.ts",
          "src/core/internal/{nuxt-config,project,project-files,project-source,runtime-call-site,runtime-diagnostics,runtime-graph,runtime-packages,scan-rule-config,scan-session,source-inventory,workspace-dependencies,workspace-graph,workspace-graph-index,workspace-nuxt,workspace-packages}.ts",
          "src/core/internal/{auto-import-edges,facts,git-change-ranges,rule-execution}.ts",
          "src/core/{config,testkit}.ts",
          "src/core/internal/{agent-runtime,applicability,cached-file-facts,cli,evidence-sources,file-rule-shards,github-annotations,host-imports,import-graph,lazy-parsers,line-index,name-pattern,nitro-auto-import-scan,nuxt-app-inputs,nuxt-import-paths,nuxt-inventory,nuxt-module-inventory,nuxt-route-evidence,nuxt-route-inputs,report-order,route-rules,rule-hooks,rule-inputs,rule-prefilter,scoring,server-files,split-by-case,suppression-syntax,utils,visitor-keys,vite-config-doctor,vite-config-file}.ts",
          "src/rule-packs/nuxt/{module.ts,module/*.ts}",
          "src/core/{reports.ts,reports/*.ts}",
          "src/doctor-process/**/*.ts",
          "src/*.ts",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["**"],
                  importNames: ["AnyNode"],
                  message: "Use the oxc node types from core/ast.ts.",
                },
              ],
            },
          ],
        },
      },
    ],
  },
  run: {
    cache: true,
  },
  test: {
    // Nuxt test utils must register hooks with the same Vitest instance as Vite+.
    alias: [
      { find: /^vitest$/, replacement: fileURLToPath(import.meta.resolve("vite-plus/test")) },
    ],
    server: { deps: { inline: ["@nuxt/test-utils"] } },
    // Agent worktrees under .claude/ are full repo checkouts; collecting them duplicates and breaks the suite.
    exclude: [...configDefaults.exclude, "**/.claude/**"],
    setupFiles: [fileURLToPath(new URL("./tests/setup.ts", import.meta.url))],
  },
});
