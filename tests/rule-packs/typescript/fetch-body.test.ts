import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.js";
import { noUnvalidatedDeserialization } from "../../../src/rule-packs/typescript/index.js";

test("reports a typed fetch body after catch (ventic/ventic app/utils/subtitles.ts:531, linkcraftstudio/feedlog app/composables/useWidgetEmbed.ts:94)", async () => {
  const result = await runProjectFixture({
    rules: [noUnvalidatedDeserialization],
    files: {
      "app/utils/subtitles.ts": `async function subdlPage(params: URLSearchParams, episode: number) {
  const res = await fetch(\`\${SUBDL}/subtitles?\${params}\`, { signal: AbortSignal.timeout(20000) })
  const data = await res.json().catch(() => ({})) as { error?: string, totalPages?: number, subtitles?: Record<string, unknown>[] }
  return { subtitles: (data.subtitles ?? []).flatMap(s => fromSubdl(s, episode) ?? []), pages: data.totalPages ?? 1 }
}
async function validated(url: string) {
  const res = await fetch(url)
  return SubtitleResponse.parse(await res.json().catch(() => ({})))
}`,
      "app/composables/useWidgetEmbed.ts": `async function widgetRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, { ...init, credentials: 'omit' })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { message?: string; data?: { code?: string } } | null
    throw new Error(body?.message || 'Request failed')
  }
  return res
}`,
    },
  });
  expect(result.diagnostics.map(({ code, file, range }) => [code, file, range?.line])).toEqual([
    ["TS0005", expect.stringContaining("useWidgetEmbed.ts"), 4],
    ["TS0005", expect.stringContaining("subtitles.ts"), 3],
  ]);
});

test("recognizes the return type of a local helper (linkcraftstudio/feedlog app/composables/useWidgetEmbed.ts:105)", async () => {
  const result = await runProjectFixture({
    rules: [noUnvalidatedDeserialization],
    files: {
      "app/composables/useWidgetEmbed.ts": `async function widgetRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, { ...init, credentials: 'omit' })
  if (!res.ok) throw new Error('Request failed')
  return res
}
async function widgetFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  return await (await widgetRequest(path, init)).json() as T
}
async function localReader(path: string) {
  type Response = { json(): Promise<Widget> }
  async function widgetRequest(path: string): Promise<Response> { return openStore(path) }
  return await (await widgetRequest(path)).json() as Widget
}
async function honestlyTyped(path: string) {
  return (await widgetRequest(path)).json() as Promise<unknown>
}`,
    },
  });
  expect(result.diagnostics.map(({ code, range }) => [code, range?.line])).toEqual([["TS0005", 7]]);
});

test("traces a fetch fulfillment parameter (coollabsio/coolify-docs src/components/data/sponsors-list.tsx:90)", async () => {
  const result = await runProjectFixture({
    rules: [noUnvalidatedDeserialization],
    files: {
      "src/components/data/sponsors-list.tsx": `export function SponsorsList() {
  const [data, setData] = useState<SponsorsResponse | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetch(SPONSORS_URL, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error('Failed to fetch sponsors')
        return response.json() as Promise<SponsorsResponse>
      })
      .then(setData)
    return () => controller.abort()
  }, [])
  return null
}
function custom(fetch: (url: string) => Promise<Store>) {
  return fetch(SPONSORS_URL).then(store => store.json() as Promise<SponsorsResponse>)
}
fetch(SPONSORS_URL).then(
  response => response.json() as Promise<unknown>,
  error => error.json() as Promise<SponsorsResponse>,
)
fetch(SPONSORS_URL).then(response => SponsorsSchema.parse(response.json()))
fetch(SPONSORS_URL).then(response => response.json()).then(data => data.json() as SponsorsResponse)`,
    },
  });
  expect(result.diagnostics.map(({ code, range }) => [code, range?.line])).toEqual([["TS0005", 8]]);
});
