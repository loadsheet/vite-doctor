import { computed } from "vue";
import { isFramework } from "../utils/rule-metadata";

/** The framework named by the route's `framework` param, which page validation has already checked. */
export function useRouteFramework() {
  const route = useRoute();
  return computed(() => {
    const framework = String(route.params.framework);
    if (!isFramework(framework)) {
      throw createError({ statusCode: 404, statusMessage: "Framework not found" });
    }
    return framework;
  });
}
