import { types } from "node:util";
import type { ScanSession } from "./scan-session.js";
import { sha256 } from "./utils.js";

export function diagnosticSelection(
  { options, config }: Pick<ScanSession, "options" | "config">,
  baselineSelection: string | undefined,
): string | undefined {
  const selectors = (value: string | undefined) =>
    value
      ?.split(",")
      .map((item) => item.trim())
      .sort();
  const policy = {
    framework: options.framework ?? "auto",
    severity: options.severity ?? "info",
    rules: selectors(options.rules),
    analyses: selectors(options.analyses),
    include: config.include,
    exclude: config.exclude,
    configuredRules: config.rules,
    overrides: config.overrides,
    suppressions: config.suppressions,
    newOnly: Boolean(options.newOnly),
    baseline: baselineSelection,
    updateBaseline: options.newOnly && options.updateBaseline ? true : undefined,
  };
  try {
    const defined = Object.fromEntries(
      Object.entries(policy)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
    return sha256(encodeSelection(defined, new WeakSet()));
  } catch {
    return undefined;
  }
}

function encodeSelection(value: unknown, seen: WeakSet<object>): string {
  const unsupported = () => new TypeError("Diagnostic selection is not plain JSON data.");
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0))
  )
    return JSON.stringify(value);
  if (typeof value !== "object" || types.isProxy(value) || seen.has(value)) throw unsupported();
  seen.add(value);

  const keys = Reflect.ownKeys(value);
  const encodeProperty = (key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw unsupported();
    return encodeSelection(descriptor.value, seen);
  };
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || keys.length !== value.length + 1)
      throw unsupported();
    return `[${Array.from({ length: value.length }, (_, index) => encodeProperty(String(index))).join(",")}]`;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) throw unsupported();
  return `{${keys
    .map((key) => {
      if (typeof key !== "string") throw unsupported();
      return `${JSON.stringify(key)}:${encodeProperty(key)}`;
    })
    .join(",")}}`;
}
