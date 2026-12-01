// Only the live site reports, so local dev and preview deployments stay out of the numbers.
export const analyticsHost = "vite-doctor.onmax.me";

// Cloudflare Web Analytics site for vite-doctor.onmax.me. The token is public: it ships in the page.
export const webAnalyticsToken = "03941fb9327848b593ff0e1384f64a57";

export const analyticsEvents = ["copy_command"] as const;
export type AnalyticsEvent = (typeof analyticsEvents)[number];

export function trackEvent(name: AnalyticsEvent, label: string) {
  if (location.hostname !== analyticsHost) return;
  navigator.sendBeacon("/api/event", JSON.stringify({ name, label, path: location.pathname }));
}
