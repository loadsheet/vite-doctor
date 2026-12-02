// @ts-nocheck
export async function useWrappedUser() {
  await Promise.resolve();
  return await useAsyncData(() => $fetch("/api/user"));
}
