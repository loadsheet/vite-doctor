<script setup lang="ts">
import { isFramework } from "../../../utils/rule-metadata";

definePageMeta({
  layout: "docs",
  validate: (route) => isFramework(String(route.params.framework)),
});

const framework = useRouteFramework();
</script>

<template>
  <FrameworkRulesPage :framework="framework" />
</template>
