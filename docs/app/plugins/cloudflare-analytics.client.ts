import { defineNuxtPlugin } from "nuxt/app";
import { analyticsHost, webAnalyticsToken } from "../utils/analytics";

// The onmax.me zone injects its beacon only outside the EU, so this site loads its own.
export default defineNuxtPlugin(() => {
  if (location.hostname !== analyticsHost) return;
  const script = document.createElement("script");
  script.defer = true;
  script.src = "https://static.cloudflareinsights.com/beacon.min.js";
  script.dataset.cfBeacon = JSON.stringify({ token: webAnalyticsToken });
  document.head.append(script);
});
