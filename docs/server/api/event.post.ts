import { createError, defineEventHandler, readRawBody, setResponseStatus } from "h3";
import { z } from "zod";
import { analyticsEvents } from "../../shared/analytics";

interface AnalyticsEngineDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

interface CloudflareContext {
  env?: { EVENTS?: AnalyticsEngineDataset };
  request?: { cf?: { country?: string } };
}

const eventBodySchema = z.object({
  name: z.enum(analyticsEvents),
  label: z.string().refine((label) => label.trim().length > 0),
  path: z.unknown().optional(),
});

function parseBody(raw: string | undefined): unknown {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : "");

// Copy clicks land in the Workers Analytics Engine dataset `vite_doctor_events`.
export default defineEventHandler(async (event) => {
  // sendBeacon posts the JSON as text/plain, which readBody leaves unparsed.
  const body = eventBodySchema.safeParse(parseBody(await readRawBody(event)));
  if (!body.success) throw createError({ statusCode: 400, statusMessage: "Invalid event" });
  const { name, label, path } = body.data;

  const cloudflare: CloudflareContext | undefined = event.context.cloudflare;
  cloudflare?.env?.EVENTS?.writeDataPoint({
    indexes: [name],
    blobs: [name, label.slice(0, 200), text(path), cloudflare.request?.cf?.country ?? ""],
  });

  setResponseStatus(event, 204);
  return null;
});
