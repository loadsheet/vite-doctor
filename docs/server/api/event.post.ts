import { createError, defineEventHandler, readRawBody, setResponseStatus } from "h3";
import { analyticsEvents } from "../../app/utils/analytics";

interface AnalyticsEngineDataset {
  writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

interface EventBody {
  name?: unknown;
  label?: unknown;
  path?: unknown;
}

function parseBody(raw: string | undefined): EventBody | undefined {
  try {
    return raw ? (JSON.parse(raw) as EventBody) : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : "");

// Copy clicks land in the Workers Analytics Engine dataset `vite_doctor_events`.
export default defineEventHandler(async (event) => {
  // sendBeacon posts the JSON as text/plain, which readBody leaves unparsed.
  const body = parseBody(await readRawBody(event));
  const name = analyticsEvents.find((known) => known === body?.name);
  if (!name) throw createError({ statusCode: 400, statusMessage: "Unknown event" });

  const cloudflare = event.context.cloudflare as
    | { env?: { EVENTS?: AnalyticsEngineDataset }; request?: { cf?: { country?: string } } }
    | undefined;
  cloudflare?.env?.EVENTS?.writeDataPoint({
    indexes: [name],
    blobs: [name, text(body.label), text(body.path), cloudflare.request?.cf?.country ?? ""],
  });

  setResponseStatus(event, 204);
  return null;
});
