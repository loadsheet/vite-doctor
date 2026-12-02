import { expect, test } from "vite-plus/test";
import { runProjectFixture } from "../../../src/core/testkit.ts";
import { preferUseClipboard } from "../../../src/rule-packs/nuxt/rules/vueuse.ts";

test.each([
  [
    "linkcraftstudio/feedlog app/components/help/HelpArticleEditor.vue:250",
    `async function copyUrl() {
    await navigator.clipboard.writeText(\`\${location.origin}\${articleUrl.value}\`)
    toast.success(t('help.admin.editor.copied'))
  }`,
  ],
  [
    "directus/docs app/components/DocsSearchPalette.vue:364",
    `async function copyResultLink() {
    try {
      await navigator.clipboard.writeText(fullUrl)
      toast.add({ title: 'Link copied', icon: 'i-lucide-check', color: 'success' })
    } catch {}
  }`,
  ],
])("%s keeps rejection-dependent control flow", async (_source, script) => {
  const { diagnostics } = await runProjectFixture({
    framework: "nuxt",
    dependencies: { "@vueuse/core": "14.4.0" },
    rules: [preferUseClipboard],
    files: { "app/components/CopyLink.vue": `<script setup lang="ts">\n${script}\n</script>` },
  });
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.why).toContain("copiedDuring");
  expect(diagnostics[0]?.why).not.toContain("navigator.clipboard.writeText");
  expect(diagnostics[0]?.suggestion).toContain("Keep the direct write");
  expect(diagnostics[0]?.suggestion).toContain("rejection");
});
