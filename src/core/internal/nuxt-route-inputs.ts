import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "pathe";
import { globSync } from "tinyglobby";
import type { NuxtDoctorManifest } from "../primitives.js";
import { parseScript } from "./script.js";
import { sha256 } from "./utils.js";

type RouteInputs = NonNullable<NuxtDoctorManifest["clientOnlyRouteInputs"]>;
type ConfigNode = any;

export function captureClientOnlyRouteInputs(
  root: string,
  modulesDir: string,
  extensions: string[],
): RouteInputs | undefined {
  try {
    const configHash = hasExternalNitroConfig(root) ? undefined : declarativeConfigHash(root);
    if (!configHash || !extensions.length || extensions.some((ext) => !/^\.[a-z]+$/i.test(ext)))
      return;
    const suffix = extensions.length === 1 ? extensions[0] : `{${extensions.join(",")}}`;
    if (globSync([`*${suffix}`, `*/index${suffix}`], { cwd: resolve(root, modulesDir) }).length)
      return;
    return { configHash, modulesDir, extensions };
  } catch {
    return undefined;
  }
}

function hasExternalNitroConfig(root: string) {
  return (
    readdirSync(root).some((name) => /^(?:nitro\.config|\.nitrorc)(?:\.|$)/.test(name)) ||
    (lstatSync(join(root, ".config"), { throwIfNoEntry: false }) &&
      readdirSync(join(root, ".config")).some((name) => /^nitro(?:\.|$)/.test(name)))
  );
}

export function clientOnlyRouteInputsCurrent(root: string, inputs: RouteInputs | undefined) {
  return (
    typeof inputs?.configHash === "string" &&
    captureClientOnlyRouteInputs(root, inputs.modulesDir, inputs.extensions)?.configHash ===
      inputs.configHash
  );
}

function declarativeConfigHash(root: string): string | undefined {
  const rcRoots = new Set([homedir(), process.env.XDG_CONFIG_HOME || join(homedir(), ".config")]);
  for (let dir = root; ; dir = dirname(dir)) {
    rcRoots.add(dir);
    if (dir === dirname(dir)) break;
  }
  if ([...rcRoots].some((dir) => lstatSync(join(dir, ".nuxtrc"), { throwIfNoEntry: false })))
    return;
  const files = [
    "ts",
    "mts",
    "cts",
    "js",
    "mjs",
    "cjs",
    "json",
    "jsonc",
    "json5",
    "yaml",
    "yml",
    "toml",
  ]
    .map((extension) => join(root, `nuxt.config.${extension}`))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false }));
  if (files.length !== 1) return;
  const file = files[0]!;
  const text = readFileSync(file, "utf8");
  const program = parseScript(file, text) as ConfigNode;
  const statement = program?.body?.[0];
  if (program?.body?.length !== 1 || statement?.type !== "ExportDefaultDeclaration") return;
  let config = statement.declaration;
  if (
    config.type === "CallExpression" &&
    config.callee.name === "defineNuxtConfig" &&
    config.arguments.length === 1
  )
    config = config.arguments[0];
  if (config.type !== "ObjectExpression" || !isLiteralConfig(config)) return;
  for (const prop of config.properties) {
    const key = prop.key.name ?? prop.key.value;
    if (key.startsWith("$") || key.startsWith("_") || key === "extends" || key === "theme") return;
    if (
      key === "nitro" &&
      (prop.value.type !== "ObjectExpression" ||
        prop.value.properties.some((option: ConfigNode) =>
          ["rootDir", "extends", "preset"].includes(option.key.name ?? option.key.value),
        ))
    )
      return;
    if (
      key === "modules" &&
      (prop.value.type !== "ArrayExpression" ||
        !prop.value.elements.every((item: ConfigNode) => item?.value === "vite-doctor/nuxt"))
    )
      return;
  }
  return sha256(`standalone-route-inputs-v2\0${file}\0${text}`);
}

function isLiteralConfig(node: ConfigNode): boolean {
  if (node?.type === "Literal") return !node.regex && !node.bigint;
  if (node?.type === "ArrayExpression") return node.elements.every(isLiteralConfig);
  return Boolean(
    node?.type === "ObjectExpression" &&
    node.properties.every(
      (prop: ConfigNode) =>
        prop.type === "Property" &&
        prop.kind === "init" &&
        !prop.computed &&
        !prop.shorthand &&
        typeof (prop.key.name ?? prop.key.value) === "string" &&
        isLiteralConfig(prop.value),
    ),
  );
}
