import { afterAll, expect, test } from "vite-plus/test";
import { createProjectFixture } from "../../../src/core/testkit.js";
import { noObjectParameters } from "../../../src/rule-packs/typescript/index.js";

const project = createProjectFixture({ framework: "vite", files: { "tsconfig.json": "{}" } });
afterAll(() => project.dispose());

async function lines(source: string) {
  const result = await project.run({ rule: noObjectParameters, files: { "src/index.ts": source } });
  return result.diagnostics.map((item) => item.range?.line);
}

test.each([
  [
    "Reflect and Object reflection (vitehub agent-layers.ts:435)",
    `export function copy(source: object, target: object): void {
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (descriptor) Object.defineProperty(target, key, descriptor)
  }
}`,
  ],
  [
    "a WeakMap key (vitehub internal runtime/page-tools.ts:93)",
    `const accounts = new WeakMap<object, () => string>()
export function readAccount(app: object): string | undefined {
  return accounts.get(app)?.()
}
export function setAccount(app: object, read: () => string) {
  accounts.set(app, read)
}`,
  ],
  [
    "a WeakSet member",
    `const seen = new WeakSet<object>()
export function visit(value: object) { if (seen.has(value)) return; seen.add(value) }`,
  ],
  ["the right side of in", `export const hasId = (value: object) => 'id' in value`],
  [
    "a guarded numeric key",
    `export function first(value: object) { if (0 in value) return value[0] }`,
  ],
  [
    "a guarded unknown alias",
    `export function read(doc: object) {
  const current: unknown = doc
  if (current && typeof current === 'object' && 'id' in current) return current.id
}`,
  ],
  ["Object.keys", `export const size = (value: object) => Object.keys(value).length`],
  [
    "a JSON.stringify argument (CorentinTh/it-tools src/composable/queryParams.ts:24)",
    `const transformers = {
  object: {
    fromQuery: (value: string) => JSON.parse(value),
    toQuery: (value: object) => JSON.stringify(value),
  },
}`,
  ],
  [
    "a payload written as JSON (taovc/pr-cockpit core/github/post.ts:345)",
    `declare function writeFile(file: string, data: string): Promise<void>
export const run = async (payload: object) => {
  await writeFile('payload.json', JSON.stringify(payload))
}`,
  ],
  [
    "a key probed with in and then read (alexanderop/excalidrawNuxt packages/core/src/features/binding/updateBoundPoints.ts:16)",
    `export function getBindingMode(binding: object): 'orbit' | 'inside' | undefined {
  if (!("mode" in binding)) return undefined;
  const { mode } = binding as { mode: unknown };
  if (mode === "orbit" || mode === "inside") return mode;
  return undefined;
}`,
  ],
  [
    "a type guard over a probed key (alexanderop/second-brain-nuxt app/pages/newsletters/[slug].vue:67)",
    `export function hasStringSlug(obj: object): obj is { slug: string } {
  return "slug" in obj && typeof obj.slug === "string";
}`,
  ],
  [
    "an unknown binding (NationalGenomicsInfrastructure/ngi-firn server/search/projections.ts:239)",
    `export function projectString(doc: object, path: string[]): string | null {
  let current: unknown = doc
  for (const key of path) {
    if (current == null || typeof current !== 'object') return null
    current = (current as Record<string, unknown>)[key]
  }
  return typeof current === 'string' ? current : null
}`,
  ],
])("does not report when no particular object shape is required: %s", async (_name, source) => {
  expect(await lines(source)).toEqual([]);
});

test.each([
  [
    "a value asserted to a concrete type later (vitehub runtime/src/host.ts:80)",
    `export function binding(name: string, event?: object) {
  const env = (event && bindingsOf(event)) ?? {}
  return env[name]
}
function bindingsOf(event: object) { return (event as { env?: Record<string, unknown> }).env }`,
    [1, 5],
  ],
  [
    "a value read as a record",
    `export function save(value: object) { return (value as Record<string, string>).id }`,
    [1],
  ],
  [
    "a property read that no in check probed",
    `export function mode(binding: object) {
  if (!("mode" in binding)) return undefined
  return (binding as { kind: unknown }).kind
}`,
    [1],
  ],
  [
    "a debug-only probe",
    `export function read(value: object, debug: boolean) {
  if (debug) console.log('id' in value)
  return (value as { id: unknown }).id
}`,
    [1],
  ],
  [
    "a probe after the asserted read",
    `export function read(value: object) {
  const { id } = value as { id: unknown }
  if (!('id' in value)) return undefined
  return id
}`,
    [1],
  ],
  [
    "a probe that need not succeed on the asserted branch",
    `export function read(value: object, debug: boolean) {
  if ('id' in value || debug) return (value as { id: unknown }).id
}`,
    [1],
  ],
  [
    "a guard on a shadowing binding",
    `export function read(value: object) {
  const original: unknown = value
  {
    const value = { id: 'local' }
    if ('id' in value) return (original as { id: unknown }).id
  }
}`,
    [1],
  ],
  [
    "a concrete assertion through an unknown alias",
    `export function read(doc: object) {
  const current: unknown = doc
  return (current as { id: string }).id.trim()
}`,
    [1],
  ],
  [
    "an unchecked record assertion through an unknown alias",
    `export function read(doc: object, key: string) {
  const current: unknown = doc
  return (current as Record<string, unknown>)[key]
}`,
    [1],
  ],
  [
    "a probed key asserted to a concrete type",
    `export function mode(binding: object) {
  if (!("mode" in binding)) return undefined
  return (binding as { mode: string }).mode
}`,
    [1],
  ],
  [
    "a value widened to a record binding",
    `export function read(doc: object) { const current: Record<string, unknown> = doc; return current.id }`,
    [1],
  ],
  [
    "one identity use next to a property read",
    `const seen = new WeakSet<object>()
export function visit(value: object) { seen.add(value); return (value as { id: string }).id }`,
    [2],
  ],
  ["a declaration without a body", `export declare function save(value: object): void`, [1]],
])("reports %s", async (_name, source, expected) => {
  expect(await lines(source)).toEqual(expected);
});

test("custom collection-named methods do not prove identity use", async () => {
  expect(
    await lines(`const settings = { set(value: unknown) { return JSON.stringify(value) } }
export function configure(options: object) { return settings.set(options) }`),
  ).toEqual([2]);
});

test.each([
  `const cache = new Map<object, number>(); export const read = (value: object) => cache.get(value)`,
  `export function seen(value: object, cache: WeakSet<object>) { return cache.has(value) }`,
])("accepts evidenced collection receivers: %s", async (source) => {
  expect(await lines(source)).toEqual([]);
});
test.each([
  `declare const settings: { set(value: object): string }; export const save = (value: object) => settings.set(value)`,
  `class WeakMap { get(value: unknown) { return JSON.stringify(value) } }; const cache = new WeakMap(); export const save = (value: object) => cache.get(value)`,
])("rejects unresolved and shadowed collection receivers: %s", async (source) => {
  expect((await lines(source)).length).toBeGreaterThan(0);
});
