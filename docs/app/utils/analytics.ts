// Only the live site reports, so local dev and preview deployments stay out of the numbers.
// Page views come from the Web Analytics beacon the onmax.me zone injects.
export const analyticsHost = "vite-doctor.onmax.me";

export const analyticsEvents = ["copy_command"] as const;
export type AnalyticsEvent = (typeof analyticsEvents)[number];

export function trackEvent(name: AnalyticsEvent, label: string) {
  if (location.hostname !== analyticsHost) return;
  navigator.sendBeacon("/api/event", JSON.stringify({ name, label, path: location.pathname }));
}
