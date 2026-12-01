export const analyticsEvents = ["copy_command"] as const;
export type AnalyticsEvent = (typeof analyticsEvents)[number];
