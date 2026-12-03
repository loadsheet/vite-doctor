export type RealmSafeCheck =
  | { guard: string; check: string }
  | { replacement: string }
  | { capability: string };

const brand = (name: string) =>
  `that returns Object.prototype.toString.call(value) === '[object ${name}]'`;
const view = (name: string) =>
  `that returns ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object ${name}]'`;
const errorName = (name: string) => `that checks isError(value) and value.name === '${name}'`;
// Object.prototype.toString reads Symbol.toStringTag, so a tag proves no internal slot. A method
// that needs the slot throws for anything but a real instance, from any realm.
const slot = (name: string, call: string) =>
  `that returns true when ${call} does not throw. Unlike an Object.prototype.toString brand, which any object can fake with Symbol.toStringTag, only a real ${name} from any realm passes`;

export const TYPED_ARRAYS = [
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
];
const ERROR_SUBCLASSES = [
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
];

// Web platform classes also differ inside one realm: a second undici copy, such as Miniflare's, or
// the Blob and URL of a Vitest DOM environment each bring their own constructor.
export const WEB_PLATFORM_CLASSES: Record<string, RealmSafeCheck> = {
  Response: {
    capability: "status, headers and body",
  },
  Request: {
    capability: "url, method and headers",
  },
  Headers: { capability: "the get() and forEach() methods" },
  Blob: {
    capability: "arrayBuffer(), size and type",
  },
  File: { capability: "arrayBuffer(), size and name" },
  FormData: {
    capability: "get() or entries() if you only need to read entries",
  },
  URL: { guard: "isURL", check: brand("URL") },
  URLSearchParams: { guard: "isURLSearchParams", check: brand("URLSearchParams") },
  ReadableStream: { capability: "the getReader() method" },
  ArrayBuffer: { guard: "isArrayBuffer", check: brand("ArrayBuffer") },
  SharedArrayBuffer: { guard: "isSharedArrayBuffer", check: brand("SharedArrayBuffer") },
  ...Object.fromEntries(
    TYPED_ARRAYS.map((name) => [name, { guard: `is${name}`, check: view(name) }]),
  ),
  DOMException: {
    capability: "string-valued name and message fields",
  },
};

// JavaScript built-ins only differ across a real realm boundary, such as node:vm or an iframe.
export const BUILTIN_CLASSES: Record<string, RealmSafeCheck> = {
  Date: { guard: "isDate", check: slot("Date", "Date.prototype.getTime.call(value)") },
  Map: { guard: "isMap", check: slot("Map", "Map.prototype.has.call(value, undefined)") },
  Set: { guard: "isSet", check: slot("Set", "Set.prototype.has.call(value, undefined)") },
  WeakMap: { guard: "isWeakMap", check: slot("WeakMap", "WeakMap.prototype.has.call(value, {})") },
  WeakSet: { guard: "isWeakSet", check: slot("WeakSet", "WeakSet.prototype.has.call(value, {})") },
  RegExp: {
    guard: "isRegExp",
    check:
      "that returns typeof Object.getOwnPropertyDescriptor(RegExp.prototype, 'global')!.get!.call(value) === 'boolean' and returns false if the getter throws. The getter returns undefined for RegExp.prototype itself",
  },
  Promise: { guard: "isPromiseLike", check: "that checks typeof value.then === 'function'" },
  Error: {
    guard: "isError",
    check:
      "that returns Error.isError(value) where the runtime has it, or Object.prototype.toString.call(value) === '[object Error]'",
  },
  ...Object.fromEntries(
    ERROR_SUBCLASSES.map((name) => [name, { guard: `is${name}`, check: errorName(name) }]),
  ),
  Array: { replacement: "Array.isArray(value), which is true for arrays from any realm" },
  Function: {
    replacement: "typeof value === 'function', which is true for functions from any realm",
  },
  Object: { replacement: "Object(value) === value, which is true for objects from any realm" },
};

export const REALM_CLASSES: Record<string, RealmSafeCheck> = {
  ...WEB_PLATFORM_CLASSES,
  ...BUILTIN_CLASSES,
};

// Realm-safe checks that also accept the class, such as isAsyncIterable() for streams in server
// runtimes or ArrayBuffer.isView() for typed arrays.
export const GUARD_ALIASES: Record<string, string[]> = {
  ReadableStream: ["AsyncIterable"],
  Promise: ["Thenable"],
  Object: ["Record"],
  ...Object.fromEntries(TYPED_ARRAYS.map((name) => [name, ["View"]])),
  ...Object.fromEntries(ERROR_SUBCLASSES.map((name) => [name, ["Error"]])),
};
