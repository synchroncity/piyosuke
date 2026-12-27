import { parseCsCollectionHtml } from "./csCollection";
import { parseCsTopicHtml } from "./csTopic";
import {
  WORKER_MAX_IMAGE_BYTES,
  WORKER_MAX_REDIRECTS,
  isAllowedImageContentType,
  resolveAllowedOrigin,
  validateTargetUrl,
} from "./policy";
import { handleSyncVaultRequest, type SyncKvNamespace } from "./syncVault";

export interface Env {
  ALLOWED_ORIGINS?: string;
  SYNC_KV?: SyncKvNamespace;
}

const DEFAULT_ALLOWED_ORIGINS = "https://synchroncity.github.io,http://localhost:*,http://127.0.0.1:*";

function corsHeaders(allowedOrigin: string | null): Headers {
  const headers = new Headers();
  if (allowedOrigin) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, PUT, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, X-Sync-Token, If-Match-Rev");
  headers.set("Access-Control-Max-Age", "86400");
  return headers;
}

function jsonError(status: number, error: string, allowedOrigin: string | null): Response {
  const headers = corsHeaders(allowedOrigin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify({ error }), { status, headers });
}

function createByteLimitStream(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new Error("Upstream image exceeded maximum size"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const configuredOrigins = env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS;
    const reqOrigin = request.headers.get("Origin");
    const allowedOrigin = resolveAllowedOrigin(reqOrigin, configuredOrigins);

    if (reqOrigin && !allowedOrigin) {
      return jsonError(403, "Origin not allowed", null);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }

    const reqUrl = new URL(request.url);

    // End-to-end encrypted cross-device sync vault endpoint (server only ever sees ciphertext)
    if (reqUrl.pathname.startsWith("/sync/")) {
      return handleSyncVaultRequest(request, reqUrl.pathname, env.SYNC_KV, corsHeaders(allowedOrigin));
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "Method not allowed", allowedOrigin);
    }

    // Public Chicken Smoothie pet collection / group listing endpoint
    if (reqUrl.pathname === "/cs/group-page") {
      if (request.method !== "GET") {
        return jsonError(405, "Method not allowed", allowedOrigin);
      }
      const userid = (reqUrl.searchParams.get("userid") ?? "").trim();
      const groupid = (reqUrl.searchParams.get("groupid") ?? "").trim();
      const pageStartRaw = (reqUrl.searchParams.get("pageStart") ?? "0").trim();
      const pageSizeRaw = (reqUrl.searchParams.get("pageSize") ?? "100").trim();

      if (!/^\d{1,12}$/.test(userid)) {
        return jsonError(400, "Invalid Chicken Smoothie userid", allowedOrigin);
      }
      if (groupid !== "" && !/^\d{1,12}$/.test(groupid)) {
        return jsonError(400, "Invalid Chicken Smoothie groupid", allowedOrigin);
      }
      if (!/^\d{1,8}$/.test(pageStartRaw) || !/^\d{1,3}$/.test(pageSizeRaw)) {
        return jsonError(400, "Invalid pagination parameters", allowedOrigin);
      }
      const pageStart = Number.parseInt(pageStartRaw, 10);
      const pageSize = Math.max(1, Math.min(100, Number.parseInt(pageSizeRaw, 10)));

      const csUrl = new URL("https://www.chickensmoothie.com/accounts/viewgroup.php");
      csUrl.searchParams.set("userid", userid);
      if (groupid !== "") csUrl.searchParams.set("groupid", groupid);
      csUrl.searchParams.set("pageSize", String(pageSize));
      if (pageStart > 0) csUrl.searchParams.set("pageStart", String(pageStart));

      let htmlRes: Response;
      try {
        htmlRes = await fetch(csUrl.toString(), {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            "User-Agent": "PiyosukeRelay/1.0 (+https://synchroncity.github.io/piyosuke/)",
          },
        });
      } catch {
        return jsonError(502, "Failed to reach Chicken Smoothie", allowedOrigin);
      }

      if (htmlRes.status >= 300 && htmlRes.status < 400) {
        return jsonError(403, "That Chicken Smoothie pet group requires login or is private", allowedOrigin);
      }
      if (!htmlRes.ok) {
        return jsonError(htmlRes.status === 404 ? 404 : 502, `Chicken Smoothie returned HTTP ${htmlRes.status}`, allowedOrigin);
      }

      const html = await htmlRes.text();
      const parsed = parseCsCollectionHtml(html, userid, groupid, pageStart);
      const headers = corsHeaders(allowedOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      headers.set("Cache-Control", "public, max-age=120");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(JSON.stringify(parsed), { status: 200, headers });
    }

    // Public Chicken Smoothie Oekaki / Reference Sheet forum topic resolver
    if (reqUrl.pathname === "/cs/topic") {
      if (request.method !== "GET") {
        return jsonError(405, "Method not allowed", allowedOrigin);
      }
      const topicId = (reqUrl.searchParams.get("t") ?? "").trim();
      const forumId = (reqUrl.searchParams.get("f") ?? "").trim();
      if (!/^\d{1,12}$/.test(topicId)) {
        return jsonError(400, "Invalid Chicken Smoothie topic id", allowedOrigin);
      }
      if (forumId !== "" && !/^\d{1,12}$/.test(forumId)) {
        return jsonError(400, "Invalid Chicken Smoothie forum id", allowedOrigin);
      }

      const topicUrl = new URL("https://www.chickensmoothie.com/Forum/viewtopic.php");
      if (forumId !== "") topicUrl.searchParams.set("f", forumId);
      topicUrl.searchParams.set("t", topicId);

      let htmlRes: Response;
      try {
        htmlRes = await fetch(topicUrl.toString(), {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            "User-Agent": "PiyosukeRelay/1.0 (+https://synchroncity.github.io/piyosuke/)",
          },
        });
      } catch {
        return jsonError(502, "Failed to reach Chicken Smoothie", allowedOrigin);
      }

      if (htmlRes.status >= 300 && htmlRes.status < 400) {
        return jsonError(403, "That Chicken Smoothie thread requires login or is private", allowedOrigin);
      }
      if (!htmlRes.ok) {
        return jsonError(
          htmlRes.status === 404 ? 404 : 502,
          `Chicken Smoothie returned HTTP ${htmlRes.status}`,
          allowedOrigin,
        );
      }

      const html = await htmlRes.text();
      const resolved = parseCsTopicHtml(html, topicUrl.toString());
      if (!resolved) {
        return jsonError(
          422,
          "No Oekaki drawing or Chicken Smoothie pet image found on that thread",
          allowedOrigin,
        );
      }

      const headers = corsHeaders(allowedOrigin);
      headers.set("Content-Type", "application/json; charset=utf-8");
      headers.set("Cache-Control", "public, max-age=300");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(JSON.stringify(resolved), { status: 200, headers });
    }

    const initialCheck = validateTargetUrl(reqUrl.searchParams.get("url"));
    if (!initialCheck.ok) {
      return jsonError(initialCheck.status, initialCheck.error, allowedOrigin);
    }

    let currentUrl = initialCheck.url;
    let upstream: Response | null = null;

    for (let hop = 0; hop <= WORKER_MAX_REDIRECTS; hop++) {
      upstream = await fetch(currentUrl.toString(), {
        method: request.method,
        redirect: "manual",
        headers: {
          Accept: "image/png,image/webp,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
          "User-Agent": "PiyosukeRelay/1.0 (+https://synchroncity.github.io/piyosuke/)",
        },
      });

      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get("Location");
        if (!location || hop === WORKER_MAX_REDIRECTS) {
          return jsonError(502, "Too many redirects from upstream host", allowedOrigin);
        }
        let nextResolved: string;
        try {
          nextResolved = new URL(location, currentUrl).toString();
        } catch {
          return jsonError(502, "Invalid redirect target from upstream host", allowedOrigin);
        }
        // Chicken Smoothie's Oekaki endpoint issues 302 Location: http://www.chickensmoothie.com/...
        // Safely upgrade verified CS redirect hops from http:// to https://.
        const hopCheck = validateTargetUrl(nextResolved, true);
        if (!hopCheck.ok) {
          return jsonError(403, "Redirect target is not an allowed Chicken Smoothie host", allowedOrigin);
        }
        currentUrl = hopCheck.url;
        continue;
      }

      break;
    }

    if (!upstream) {
      return jsonError(502, "Failed to reach upstream host", allowedOrigin);
    }

    if (!upstream.ok) {
      return jsonError(
        upstream.status === 404 ? 404 : 502,
        `Chicken Smoothie returned HTTP ${upstream.status}`,
        allowedOrigin,
      );
    }

    const contentType = upstream.headers.get("Content-Type");
    if (!isAllowedImageContentType(contentType)) {
      return jsonError(
        415,
        "URL did not return a raster image (it may be a forum page or require Chicken Smoothie login)",
        allowedOrigin,
      );
    }

    const contentLengthHeader = upstream.headers.get("Content-Length");
    if (contentLengthHeader) {
      const length = Number(contentLengthHeader);
      if (Number.isFinite(length) && length > WORKER_MAX_IMAGE_BYTES) {
        return jsonError(413, "Image exceeds 15 MiB relay limit", allowedOrigin);
      }
    }

    const outHeaders = corsHeaders(allowedOrigin);
    outHeaders.set("Content-Type", contentType!);
    outHeaders.set("Cache-Control", "public, max-age=3600");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    outHeaders.set("Content-Disposition", "inline");

    if (request.method === "HEAD" || !upstream.body) {
      return new Response(null, { status: 200, headers: outHeaders });
    }

    const guardedBody = upstream.body.pipeThrough(createByteLimitStream(WORKER_MAX_IMAGE_BYTES));
    return new Response(guardedBody, { status: 200, headers: outHeaders });
  },
};
