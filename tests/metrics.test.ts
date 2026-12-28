import { describe, expect, test } from "bun:test";
import {
  buildMetricEndpointUrl,
  buildMetricPayload,
  detectCoarseDevice,
  extractReferrerHost,
  shouldSendTelemetry,
} from "../src/core/telemetry.ts";
import {
  handleMetricEventRequest,
  isAllowedMetricEvent,
  sanitizeDeviceClass,
  sanitizeEventCount,
  sanitizeReferrerHost,
  type AnalyticsEngineDataPoint,
  type AnalyticsEngineDataset,
} from "../worker/src/metrics.ts";

describe("client anonymous telemetry helpers", () => {
  test("detectCoarseDevice identifies iPad (including iPadOS Macintosh+touch), iPhone, Android, and desktop", () => {
    expect(detectCoarseDevice("Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)", 5)).toBe("ipad");
    expect(detectCoarseDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 5)).toBe("ipad");
    expect(detectCoarseDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 0)).toBe("desktop");
    expect(detectCoarseDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", 5)).toBe("iphone");
    expect(detectCoarseDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile", 5)).toBe("mobile");
    expect(detectCoarseDevice("", 0)).toBe("unknown");
  });

  test("extractReferrerHost strips paths/queries and collapses same-host to direct", () => {
    expect(extractReferrerHost("https://www.chickensmoothie.com/Forum/viewtopic.php?t=12345&secret=1", "synchroncity.github.io")).toBe(
      "www.chickensmoothie.com",
    );
    expect(extractReferrerHost("https://synchroncity.github.io/piyosuke/", "synchroncity.github.io")).toBe("direct");
    expect(extractReferrerHost("", "synchroncity.github.io")).toBe("direct");
    expect(extractReferrerHost("not a url", "synchroncity.github.io")).toBe("direct");
  });

  test("shouldSendTelemetry blocks localhost, non-HTTPS, and Do Not Track", () => {
    expect(shouldSendTelemetry("synchroncity.github.io", "https:", null)).toBe(true);
    expect(shouldSendTelemetry("synchroncity.github.io", "https:", "0")).toBe(true);
    expect(shouldSendTelemetry("synchroncity.github.io", "https:", "1")).toBe(false);
    expect(shouldSendTelemetry("synchroncity.github.io", "https:", "yes")).toBe(false);
    expect(shouldSendTelemetry("localhost", "http:", null)).toBe(false);
    expect(shouldSendTelemetry("127.0.0.1", "https:", null)).toBe(false);
    expect(shouldSendTelemetry("", "file:", null)).toBe(false);
  });

  test("buildMetricEndpointUrl and buildMetricPayload produce clean bounded outputs", () => {
    expect(buildMetricEndpointUrl("https://piyosuke-cs-relay.zrbw.workers.dev/")).toBe(
      "https://piyosuke-cs-relay.zrbw.workers.dev/event",
    );
    expect(buildMetricEndpointUrl("javascript:alert(1)")).toBeNull();

    const payload = buildMetricPayload("aco_download", {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      maxTouchPoints: 5,
      referrer: "https://www.chickensmoothie.com/Forum/viewforum.php?f=29",
      currentHost: "synchroncity.github.io",
      isStandalonePwa: true,
      count: 24,
    });
    expect(payload).toEqual({
      event: "aco_download",
      device: "ipad",
      ref: "www.chickensmoothie.com",
      pwa: true,
      count: 24,
    });
  });
});

describe("Worker POST /event privacy-first metrics handler", () => {
  const makeCors = () => new Headers({ "Access-Control-Allow-Origin": "https://synchroncity.github.io" });

  test("records valid events into Analytics Engine and returns 204", async () => {
    const written: AnalyticsEngineDataPoint[] = [];
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint(point) {
        if (point) written.push(point);
      },
    };

    const req = new Request("https://relay.example/event", {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({
        event: "cs_collection_import",
        device: "ipad",
        ref: "www.chickensmoothie.com",
        pwa: true,
        count: 14,
      }),
    });

    const res = await handleMetricEventRequest(req, dataset, makeCors());
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://synchroncity.github.io");
    expect(written).toHaveLength(1);
    expect(written[0]).toEqual({
      indexes: ["cs_collection_import"],
      blobs: ["cs_collection_import", "ipad", "www.chickensmoothie.com", "pwa"],
      doubles: [14],
    });
  });

  test("rejects unknown events, non-POST methods, invalid JSON, and oversized bodies", async () => {
    const getRes = await handleMetricEventRequest(
      new Request("https://relay.example/event", { method: "GET" }),
      undefined,
      makeCors(),
    );
    expect(getRes.status).toBe(405);

    const unknownRes = await handleMetricEventRequest(
      new Request("https://relay.example/event", {
        method: "POST",
        body: JSON.stringify({ event: "custom_pii_leak", device: "ipad" }),
      }),
      undefined,
      makeCors(),
    );
    expect(unknownRes.status).toBe(400);

    const badJsonRes = await handleMetricEventRequest(
      new Request("https://relay.example/event", { method: "POST", body: "{nope" }),
      undefined,
      makeCors(),
    );
    expect(badJsonRes.status).toBe(400);

    const hugeRes = await handleMetricEventRequest(
      new Request("https://relay.example/event", {
        method: "POST",
        body: JSON.stringify({ event: "app_open", pad: "x".repeat(600) }),
      }),
      undefined,
      makeCors(),
    );
    expect(hugeRes.status).toBe(413);
  });

  test("sanitizes referrer hosts, device classes, and counts strictly", () => {
    expect(isAllowedMetricEvent("app_open")).toBe(true);
    expect(isAllowedMetricEvent("__proto__")).toBe(false);
    expect(isAllowedMetricEvent("toString")).toBe(false);
    expect(sanitizeDeviceClass("ipad")).toBe("ipad");
    expect(sanitizeDeviceClass("custom-ua-fingerprint")).toBe("unknown");
    expect(sanitizeReferrerHost("https://evil.com/path?x=1")).toBe("other");
    expect(sanitizeReferrerHost("www.chickensmoothie.com")).toBe("www.chickensmoothie.com");
    expect(sanitizeReferrerHost("..bad..")).toBe("other");
    expect(sanitizeEventCount(-5)).toBe(1);
    expect(sanitizeEventCount(99999)).toBe(5000);
    expect(sanitizeEventCount("nan")).toBe(1);
  });
});
