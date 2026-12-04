type Effect = "trusted" | "untrusted" | "markdown";

/** Calls whose result a visitor, a request, or the browser's storage controls. */
export const UNTRUSTED_CALLS = new Set([
  "useRoute",
  "useRequestURL",
  "useRequestHeaders",
  "useRequestHeader",
  "useRequestEvent",
  "useCookie",
  "useFetch",
  "useLazyFetch",
  "$fetch",
  "fetch",
  "useLocalStorage",
  "useSessionStorage",
  "useStorage",
  "useUrlSearchParams",
  "useRouteQuery",
  "useRouteParams",
  "useRouteHash",
  "useCookies",
]);
export const APP_FETCH_CALLS = new Set(["useFetch", "useLazyFetch", "$fetch"]);
export const FIXED_FETCH_OPTIONS = new Set([
  "method",
  "query",
  "params",
  "body",
  "headers",
  "credentials",
  "cache",
  "responseType",
  "timeout",
  "retry",
  "retryDelay",
  "retryStatusCodes",
  "server",
  "lazy",
  "immediate",
  "deep",
  "dedupe",
  "pick",
  "watch",
]);
export const ASYNC_DATA = new Set(["useAsyncData", "useLazyAsyncData"]);

/**
 * Imported functions whose output is safe HTML (an escaping highlighter, a QR code drawn from
 * shapes, a sanitizer) or a Markdown renderer, which passes raw HTML in its input through.
 */
export const PACKAGE_CALLS: Array<{
  source: RegExp;
  name: string;
  effect: Effect;
  label?: string;
}> = [
  { source: /^(?:shiki|@shikijs\/)/, name: "codeToHtml", effect: "trusted" },
  { source: /^uqr$/, name: "renderSVG", effect: "trusted" },
  { source: /^(?:isomorphic-)?dompurify$/, name: "sanitize", effect: "trusted" },
  { source: /^sanitize-html$/, name: "default", effect: "trusted" },
  { source: /^xss$/, name: "default", effect: "trusted" },
  { source: /^xss$/, name: "filterXSS", effect: "trusted" },
  { source: /^escape-html$/, name: "default", effect: "trusted" },
  {
    source: /^(?:es-toolkit(?:\/(?:string|compat))?|lodash(?:-es)?)$/,
    name: "escape",
    effect: "trusted",
  },
  { source: /^lodash(?:-es)?\/escape(?:\.js)?$/, name: "default", effect: "trusted" },
  { source: /^marked$/, name: "marked", effect: "markdown", label: "marked" },
  { source: /^marked$/, name: "parse", effect: "markdown", label: "marked" },
  { source: /^marked$/, name: "parseInline", effect: "markdown", label: "marked" },
];
export const DOMPURIFY = /^(?:isomorphic-)?dompurify$/;
export const MARKED_METHODS = new Set(["parse", "parseInline"]);
export const MARKDOWN_IT_METHODS = new Set(["render", "renderInline"]);

export const STRING_METHODS = new Set([
  "at",
  "charAt",
  "concat",
  "join",
  "match",
  "normalize",
  "padEnd",
  "padStart",
  "repeat",
  "replace",
  "replaceAll",
  "slice",
  "split",
  "substr",
  "substring",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
  "trimEnd",
  "trimStart",
  "valueOf",
]);
/** String and array methods whose result can hold their arguments, not only the receiver. */
export const ARGUMENT_METHODS = new Set(["padEnd", "padStart", "replace", "replaceAll"]);
export const TEXT_PRESERVING_METHODS = new Set([
  "at",
  "charAt",
  "repeat",
  "slice",
  "substr",
  "substring",
  "toLowerCase",
  "toString",
  "toUpperCase",
  "trim",
  "trimEnd",
  "trimStart",
  "valueOf",
]);
export const ARRAY_PASSTHROUGH = new Set([
  "filter",
  "find",
  "findLast",
  "flat",
  "reverse",
  "slice",
  "sort",
  "toReversed",
  "toSorted",
]);
export const ARRAY_CALLBACKS = new Set([
  "every",
  "filter",
  "find",
  "findLast",
  "flatMap",
  "forEach",
  "map",
  "some",
]);
export const PASS_GLOBALS = new Set(["String", "decodeURI", "decodeURIComponent", "unescape"]);
export const SAFE_GLOBALS = new Set([
  "Boolean",
  "Number",
  "encodeURI",
  "encodeURIComponent",
  "escape",
  "parseFloat",
  "parseInt",
]);
export const REF_CALLS = new Set(["ref", "shallowRef", "computed"]);
export const REACTIVE_CALLS = new Set([
  "reactive",
  "readonly",
  "shallowReactive",
  "shallowReadonly",
  "toRefs",
]);
export const UNWRAP_CALLS = new Set(["unref", "toValue", "toRaw"]);
export const WATCH = new Set(["watch"]);
export const FORM_TARGETS = new Set(["target", "currentTarget"]);
export const WINDOW_SOURCES = new Set(["localStorage", "sessionStorage", "location", "name"]);
export const DOCUMENT_SOURCES = new Set([
  "cookie",
  "referrer",
  "URL",
  "documentURI",
  "baseURI",
  "location",
]);
export const FUNCTION_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);
export const SCRIPT_EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".tsx", ".jsx"];
export const LOCALE_WRITES = new Set(["mergeLocaleMessage", "setLocaleMessage"]);
export const MAX_STEPS = 4000;
