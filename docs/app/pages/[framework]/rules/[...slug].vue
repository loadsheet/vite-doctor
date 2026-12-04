<script setup lang="ts">
import { FRAMEWORK_META, isFramework } from "../../../utils/rule-metadata";

definePageMeta({
  layout: "docs",
  validate: (route) => isFramework(String(route.params.framework)),
});

const route = useRoute();
const path = computed(() => route.path);
const framework = useRouteFramework();
const meta = computed(() => FRAMEWORK_META[framework.value]);

const { data: rule } = await useRuleContent(path);

if (!rule.value) {
  throw createError({ statusCode: 404, statusMessage: "Rule not found" });
}

const headline = computed(() =>
  [meta.value.label, ...(rule.value?.diagnosticCodes ?? [])].join(" · "),
);

useSeoMeta({
  title: () => rule.value?.title || "Rule",
  description: () => rule.value?.description || `${meta.value.label} Doctor rule reference.`,
});
</script>

<template>
  <UPage v-if="rule">
    <UPageHeader
      :title="rule.title"
      :description="rule.description"
      :headline="headline"
      :ui="{ wrapper: 'flex-row items-center flex-wrap justify-between' }"
    >
      <template #links>
        <UButton
          :to="`/${framework}/rules`"
          color="neutral"
          variant="outline"
          icon="i-lucide-arrow-left"
        >
          {{ meta.label }} rules
        </UButton>
      </template>
    </UPageHeader>

    <UPageBody>
      <RuleContent :rule="rule" />
    </UPageBody>

    <template #right>
      <DocsAsideRight :page="rule" />
    </template>
  </UPage>
</template>
