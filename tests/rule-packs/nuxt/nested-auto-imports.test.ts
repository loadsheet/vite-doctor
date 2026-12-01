import { expect, test } from "vite-plus/test";
import { runRuleFixture } from "../../../src/core/testkit.ts";
import {
  noNestedAutoimportAssumption,
  noNestedSharedAutoimportAssumption,
} from "../../../src/rule-packs/nuxt/rules/nuxt.ts";

test("chaotic-art/app app/components/create/NftMintForm.vue:4 imports useNftForm explicitly", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/create/useNftForm.ts": "export function useNftForm(options: object) {}",
      "app/composables/onchain/useNftPallets.ts": "export function useNftPallets() {}",
      "app/components/create/NftMintForm.vue": `<script setup lang="ts">
import { useNftForm } from '~/composables/create/useNftForm'
useNftForm(options)
</script>`,
      "app/components/BurnModal.vue": `<script setup lang="ts">
import { useNftPallets } from '~/composables/onchain/useNftPallets'
const { burnNfts } = useNftPallets()
</script>`,
    },
  });

  expect(result.diagnostics).toEqual([]);
});

test("MindCollaps/swindler app/pages/lobby/[id].vue:118 imports useLobbySocket explicitly", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/sockets/lobby.ts": "export function useLobbySocket(lobbyId: string) {}",
      "app/pages/lobby/[id].vue": `<script setup lang="ts">
import { useLobbySocket } from '~/composables/sockets/lobby';
const { lobbySocket } = useLobbySocket(lobbyId);
</script>`,
    },
  });

  expect(result.diagnostics).toEqual([]);
});

test("Rule-34/App app/composables/index.js:1 re-exports nested composables", async () => {
  const result = await runRuleFixture({
    rule: noNestedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "app/composables/index.js": `export * from './navigation/useMenu'
export * from './navigation/useSearchMenu'`,
      "app/composables/navigation/useMenu.ts": "export const useMenu = () => ({})",
      "app/composables/navigation/useSearchMenu.ts": "export const useSearchMenu = () => ({})",
      "app/composables/navigation/useHidden.ts": "export const useHidden = () => ({})",
      "app/layouts/default.vue": `<script setup lang="ts">
const { value: isMenuActive, toggle: toggleMenu } = useMenu()
const { toggle: toggleSearchMenu } = useSearchMenu()
useHidden()
</script>`,
    },
  });

  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0019", "useHidden.ts"],
  ]);
});

test("wolfstar-project/wolfstar.rocks shared/utils/storage/cloudflare-kv-fallback.ts:31 is loaded by path", async () => {
  const result = await runRuleFixture({
    rule: noNestedSharedAutoimportAssumption,
    framework: "nuxt",
    files: {
      "shared/utils/storage/cloudflare-kv-fallback.ts": `export default defineDriver((options: CloudflareKVFallbackOptions) => ({}))`,
      "modules/cache.ts": `import { createResolver } from "@nuxt/kit"
const { resolve } = createResolver(import.meta.url)
const cloudflareKVFallbackDriver = resolve("../shared/utils/storage/cloudflare-kv-fallback.ts");
export default defineNuxtModule({ setup() { const storage = { driver: cloudflareKVFallbackDriver } } })`,
      "shared/utils/storage/ttl.ts": "export const ttl = 60",
      "shared/types/storage/options.ts": "export interface StorageOptions { ttl: number }",
      "app/composables/useCache.ts":
        "export function useCache(options: StorageOptions) { return options.ttl || ttl }",
    },
  });

  expect(result.diagnostics.map(({ code, file }) => [code, file.split("/").at(-1)])).toEqual([
    ["NUXT0058", "options.ts"],
    ["NUXT0058", "ttl.ts"],
  ]);
});
