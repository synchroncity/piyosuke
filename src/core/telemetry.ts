import type { MetricEventName } from "../../worker/src/metrics.ts";

export type { MetricEventName };

export type CoarseDeviceClass = "ipad" | "iphone" | "mobile" | "desktop" | "unknown";

export interface MetricPayload {
  event: MetricEventName;
  device: CoarseDeviceClass;
  ref: string;
  pwa: boolean;
  count: number;
}

export function detectCoarseDevice(userAgent: string, maxTouchPoints = 0): CoarseDeviceClass {
  const ua = userAgent || "";
  if (/\biPad\b/i.test(ua)) return "ipad";
  // iPadOS 13+ Safari reports a desktop Macintosh UA while exposing multi-touch
  if (/\bMacintosh\b/i.test(ua) && maxTouchPoints > 1) return "ipad";
  if (/\biPhone\b|\biPod\b/i.test(ua)) return "iphone";
  if (/\bAndroid\b|\bMobile\b/i.test(ua)) return "mobile";
  if (ua.length > 0) return "desktop";
  return "unknown";
}

export function extractReferrerHost(referrer: string, currentHost: string): string {
  const trimmed = referrer.trim();
  if (!trimmed) return "direct";
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (!host || host === currentHost.toLowerCase()) return "direct";
    return host.slice(0, 64);
  } catch {
    return "direct";
  }
}

export function shouldSendTelemetry(hostname: string, protocol: string, doNotTrack?: string | null): boolean {
  if (protocol !== "https:") return false;
  const host = hostname.toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
  if (doNotTrack === "1" || doNotTrack === "yes") return false;
  return true;
}

export function buildMetricPayload(
  event: MetricEventName,
  opts: {
    userAgent?: string;
    maxTouchPoints?: number;
    referrer?: string;
    currentHost?: string;
    isStandalonePwa?: boolean;
    count?: number;
  } = {},
): MetricPayload {
  const rawCount = opts.count ?? 1;
  const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(5000, Math.round(rawCount))) : 1;
  return {
    event,
    device: detectCoarseDevice(opts.userAgent ?? "", opts.maxTouchPoints ?? 0),
    ref: extractReferrerHost(opts.referrer ?? "", opts.currentHost ?? ""),
    pwa: Boolean(opts.isStandalonePwa),
    count,
  };
}

export function buildMetricEndpointUrl(relayBaseUrl: string): string | null {
  const trimmed = relayBaseUrl.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.pathname = `${u.pathname.replace(/\/+$/, "")}/event`;
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

export function sendAnonymousMetric(
  relayBaseUrl: string,
  event: MetricEventName,
  count = 1,
): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  const windowDnt =
    "doNotTrack" in window && typeof window.doNotTrack === "string" ? window.doNotTrack : null;
  const dnt = navigator.doNotTrack ?? windowDnt;
  if (!shouldSendTelemetry(window.location.hostname, window.location.protocol, dnt)) return;

  const endpoint = buildMetricEndpointUrl(relayBaseUrl);
  if (!endpoint) return;

  const iosStandalone = "standalone" in navigator && navigator.standalone === true;
  const isStandalonePwa =
    Boolean(window.matchMedia?.("(display-mode: standalone)").matches) || iosStandalone;

  const payload = buildMetricPayload(event, {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    referrer: document.referrer,
    currentHost: window.location.hostname,
    isStandalonePwa,
    count,
  });

  // Use text/plain so browsers treat it as a CORS simple request with zero OPTIONS preflight
  void fetch(endpoint, {
    method: "POST",
    mode: "cors",
    keepalive: true,
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify(payload),
  }).catch(() => {
    // Strictly fire-and-forget: offline mode or content blockers must never surface errors
  });
}
