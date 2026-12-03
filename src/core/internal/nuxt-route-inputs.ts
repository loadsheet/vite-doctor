import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "pathe";
import { globSync } from "tinyglobby";
import type { NuxtDoctorManifest } from "../primitives.js";
import { parseScript } from "./script.js";
import { sha256 } from "./utils.js";
import type { AnyNode } from "../rule-authoring.js";

type RouteInputs = NonNullable<NuxtDoctorManifest["clientOnlyRouteInputs"]>;
type ConfigNode = AnyNode;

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

const WORKSPACE_MARKERS = [
  "pnpm-workspace.yaml",
  "lerna.json",
  "turbo.json",
  "rush.json",
  "deno.json",
  "deno.jsonc",
  ".git/config",
  "yarn.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "bun.lockb",
  "bun.lock",
  "deno.lock",
  "upm.lock",
  "package.json",
  "package.json5",
  "package.yaml",
];

function declarativeConfigHash(root: string): string | undefined {
  const ancestors: string[] = [];
  for (let dir = dirname(root); dir !== root; dir = dirname(dir)) {
    ancestors.push(dir);
    if (dir === dirname(dir)) break;
  }
  const rcRoots = new Set([
    homedir(),
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    root,
    ...ancestors,
  ]);
  const rcInputs: string[] = [];
  let hasAncestorRcInput = false;
  for (const dir of rcRoots) {
    const file = join(dir, ".nuxtrc");
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    const input = declarativeRcInput(readFileSync(file, "utf8"));
    if (input === undefined) return;
    if (!input) continue;
    hasAncestorRcInput ||= ancestors.includes(dir);
    rcInputs.push(`${file}\0${input}`);
  }
  const workspaceInputs = hasAncestorRcInput
    ? [root, ...ancestors].flatMap((dir) =>
        WORKSPACE_MARKERS.map((name) => join(dir, name)).filter((file) =>
          statSync(file, { throwIfNoEntry: false })?.isFile(),
        ),
      )
    : [];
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
    if (unsupportedConfigKey(key)) return;
    if (
      key === "nitro" &&
      (prop.value.type !== "ObjectExpression" ||
        prop.value.properties.some((option: ConfigNode) =>
          UNSUPPORTED_NITRO_OPTIONS.has(option.key.name ?? option.key.value),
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
  return sha256(
    JSON.stringify(["standalone-route-inputs-v4", file, text, rcInputs, workspaceInputs]),
  );
}

const UNSUPPORTED_NITRO_OPTIONS = new Set(["rootDir", "extends", "preset"]);

function unsupportedConfigKey(key: string) {
  return key.startsWith("$") || key.startsWith("_") || key === "extends" || key === "theme";
}

// Nuxt merges project, workspace and user rc inputs. Ignore Nuxi's update-check bookkeeping.
function declarativeRcInput(text: string): string | undefined {
  const lines: string[] = [];
  for (const line of text.split(/\n|\r|\r\n/)) {
    const key = line.match(/^\s*([^\s=]+)\s*=/)?.[1]?.replace(/\[\]$/, "");
    if (!key) continue;
    const [name, option] = key.split(".");
    if (name === "updateCheck") continue;
    if (
      unsupportedConfigKey(name!) ||
      name === "modules" ||
      (name === "nitro" && (!option || UNSUPPORTED_NITRO_OPTIONS.has(option)))
    )
      return;
    lines.push(line);
  }
  return lines.join("\n");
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
