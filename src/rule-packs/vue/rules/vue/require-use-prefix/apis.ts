export const LIFECYCLE_HOOKS = new Set([
  "onBeforeMount",
  "onMounted",
  "onBeforeUpdate",
  "onUpdated",
  "onBeforeUnmount",
  "onUnmounted",
  "onActivated",
  "onDeactivated",
  "onErrorCaptured",
  "onRenderTracked",
  "onRenderTriggered",
  "onServerPrefetch",
  "onBeforeRouteLeave",
  "onBeforeRouteUpdate",
]);

export const INJECTION_APIS = new Set(["inject", "provide"]);

export const CONTEXT_GUARDS = new Set([
  "getCurrentInstance",
  "getCurrentScope",
  "hasInjectionContext",
  "tryUseNuxtApp",
]);

// These read app-level context that Nuxt also provides in plugins and middleware;
// Nuxt's own non-composable utilities such as navigateTo() call them.
const APP_CONTEXT_ACCESSORS = new Set([
  "useNuxtApp",
  "useRuntimeConfig",
  "useAppConfig",
  "useRequestEvent",
  "useRequestURL",
  "useRequestHeaders",
  "useRequestHeader",
  "useRequestFetch",
  "useError",
]);

const NUXT_APP_CONTEXT_ACCESSORS = new Set(["useRouter", "useState", "useNuxtData", "useCookie"]);

export const VUE_API_SOURCES =
  /^(vue|vue-demi|vue-router|@vue\/(runtime-core|runtime-dom|composition-api)|#imports|#app(\/.*)?|nuxt\/app)$/;
export const NON_COMPOSABLE_SOURCES = /^(@nuxt\/kit|nuxt\/kit|h3|nitropack|nitro|unstorage)(\/|$)/;
export const VUE_COMPOSABLE_SOURCES = /^(?:@pinia\/|pinia(?:\/|$)|vue-demi(?:\/|$))/;
export const VUEUSE_SETUP_APIS = new Set([
  "computedInject",
  "createInjectionState",
  "injectLocal",
  "provideLocal",
  "useTemplateRefsList",
]);
export const NUXT_VUE_SETUP_PRESETS = new Set(["useAttrs", "useSlots"]);
// The APIs that need the current component instance. Reactivity (ref, computed, watch) works
// in any scope, so creating state is not evidence that a function only works during setup.
export const SETUP_BOUND_APIS = new Set([
  ...LIFECYCLE_HOOKS,
  ...INJECTION_APIS,
  "getCurrentInstance",
  "resolveComponent",
  "resolveDirective",
]);
export const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Whether `name` is a `use` composable name, such as `useFoo` or `use2`. */
export function isUseName(name: string): boolean {
  return /^use[A-Z0-9]/.test(name);
}

// App-level accessors and stores also work outside component setup.
export function isContextAccessor(name: string, source: string | undefined, isNuxt: boolean) {
  return (
    APP_CONTEXT_ACCESSORS.has(name) ||
    /^use\w*Store$/.test(name) ||
    (isNuxt &&
      NUXT_APP_CONTEXT_ACCESSORS.has(name) &&
      isVueSource(source) &&
      source !== "vue-router")
  );
}

export function isVueSource(source: string | undefined) {
  return source === undefined || VUE_API_SOURCES.test(source);
}
