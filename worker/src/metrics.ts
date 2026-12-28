export interface AnalyticsEngineDataPoint {
  indexes?: string[];
  blobs?: string[];
  doubles?: number[];
}

export interface AnalyticsEngineDataset {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

export type MetricEventName =
  | "app_open"
  | "extract_image"
  | "extract_demo"
  | "cs_url_load"
  | "cs_collection_import"
  | "aco_download"
  | "palette_card_png"
  | "copy_hex"
  | "check_art"
  | "save_character"
  | "open_color_bar"
  | "sync_create"
  | "sync_connect";

const ALLOWED_EVENTS: Record<MetricEventName, true> = {
  app_open: true,
  extract_image: true,
  extract_demo: true,
  cs_url_load: true,
  cs_collection_import: true,
  aco_download: true,
  palette_card_png: true,
  copy_hex: true,
  check_art: true,
  save_character: true,
  open_color_bar: true,
  sync_create: true,
  sync_connect: true,
};

const ALLOWED_DEVICES: Record<string, true> = {
  ipad: true,
  iphone: true,
  mobile: true,
  desktop: true,
  unknown: true,
};

const MAX_EVENT_BODY_BYTES = 512;

export function isAllowedMetricEvent(value: unknown): value is MetricEventName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ALLOWED_EVENTS, value);
}

const SAFE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function sanitizeReferrerHost(raw: unknown): string {
  if (typeof raw !== "string") return "direct";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "direct") return "direct";
  if (trimmed.length > 64 || !SAFE_HOSTNAME_RE.test(trimmed)) {
    return "other";
  }
  return trimmed;
}

export function sanitizeDeviceClass(raw: unknown): string {
  if (typeof raw === "string" && Object.prototype.hasOwnProperty.call(ALLOWED_DEVICES, raw)) {
    return raw;
  }
  return "unknown";
}

export function sanitizeEventCount(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(5000, Math.round(raw)));
}

function makeJsonResponse(status: number, body: Record<string, string>, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handleMetricEventRequest(
  request: Request,
  dataset: AnalyticsEngineDataset | undefined,
  cors: Headers,
): Promise<Response> {
  if (request.method !== "POST") {
    return makeJsonResponse(405, { error: "Method not allowed" }, cors);
  }

  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const parsedLen = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_EVENT_BODY_BYTES) {
      return makeJsonResponse(413, { error: "Metric payload too large" }, cors);
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return makeJsonResponse(400, { error: "Could not read metric payload" }, cors);
  }
  if (rawText.length > MAX_EVENT_BODY_BYTES) {
    return makeJsonResponse(413, { error: "Metric payload too large" }, cors);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return makeJsonResponse(400, { error: "Invalid JSON metric payload" }, cors);
  }

  if (!parsed || typeof parsed !== "object") {
    return makeJsonResponse(400, { error: "Metric payload must be an object" }, cors);
  }

  const obj = parsed as Record<string, unknown>;
  if (!isAllowedMetricEvent(obj.event)) {
    return makeJsonResponse(400, { error: "Unknown metric event" }, cors);
  }

  const device = sanitizeDeviceClass(obj.device);
  const refHost = sanitizeReferrerHost(obj.ref);
  const count = sanitizeEventCount(obj.count);
  const pwa = obj.pwa === true ? "pwa" : "web";

  if (dataset) {
    try {
      dataset.writeDataPoint({
        indexes: [obj.event],
        blobs: [obj.event, device, refHost, pwa],
        doubles: [count],
      });
    } catch {
      // Metrics are strictly best-effort and must never fail user requests
    }
  }

  const headers = new Headers(cors);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 204, headers });
}
