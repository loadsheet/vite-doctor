<template>
  <p>wrapper issue</p>
</template>

<script setup lang="ts">
async function useWrappedUser() {
  await Promise.resolve();
  return await useAsyncData(() => $fetch("/api/user"));
}

console.log(useWrappedUser);
</script>
