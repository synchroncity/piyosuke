/**
 * Chicken Smoothie image URL / BBCode parser and CORS relay URL helpers.
 */

export interface CsTopicParams {
  t: string;
  f?: string;
}

export interface ParsedImageUrl {
  url: string;
  isCsHost: boolean;
  suggestedName: string;
  /** Present when the user pasted a CS forum thread (`Forum/viewtopic.php?t=...`). */
  topicParams?: CsTopicParams;
}

export const DEFAULT_RELAY_URL = "https://piyosuke-cs-relay.zrbw.workers.dev";

const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const BBCODE_IMG_RE = /\[img\]([\s\S]*?)\[\/img\]/i;
const BBCODE_URL_RE = /\[url=(https?:\/\/[^\]\s]+)\]/i;

/**
 * Returns true strictly for chickensmoothie.com and its subdomains.
 */
export function isAllowedCsHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host || !HOSTNAME_RE.test(host)) return false;
  return host === "chickensmoothie.com" || host.endsWith(".chickensmoothie.com");
}

function deriveSuggestedName(u: URL): string {
  const pathParts = u.pathname.split("/").filter(Boolean);
  const last = pathParts[pathParts.length - 1] ?? "";

  // Chicken Smoothie Oekaki dynamic image endpoint: /oekaki/image/image.php?id=12345&format=png
  if (last.toLowerCase() === "image.php") {
    const id = u.searchParams.get("id")?.replace(/[^a-zA-Z0-9_-]/g, "");
    const fmt = u.searchParams.get("format")?.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
    const ext = fmt === "jpg" || fmt === "jpeg" || fmt === "gif" || fmt === "webp" ? fmt : "png";
    if (id) return `oekaki-${id}.${ext}`;
    return `oekaki.${ext}`;
  }

  // phpBB attachment endpoint: /Forum/download/file.php?id=12345
  if (last.toLowerCase() === "file.php") {
    const id = u.searchParams.get("id")?.replace(/[^a-zA-Z0-9_-]/g, "");
    return id ? `cs-file-${id}` : "cs-attachment";
  }

  const cleaned = last.replace(/[^a-zA-Z0-9._-]/g, "");
  if (cleaned && cleaned.length <= 80) return cleaned;
  return "cs-artwork";
}

/**
 * Parses a pasted image URL or Chicken Smoothie BBCode snippet (`[url=...][img]...[/img][/url]`).
 * Upgrades `http://*.chickensmoothie.com` to `https://` to avoid mixed-content failures.
 */
export function parseImageInputUrl(raw: string): ParsedImageUrl | null {
  let candidate = raw.trim();
  if (!candidate) return null;

  const bbMatch = BBCODE_IMG_RE.exec(candidate);
  if (bbMatch && bbMatch[1]) {
    candidate = bbMatch[1].trim();
  } else {
    const bbUrl = BBCODE_URL_RE.exec(candidate);
    if (bbUrl && bbUrl[1]) {
      candidate = bbUrl[1].trim();
    }
  }

  // Strip optional angle brackets or quotes around pasted URLs
  candidate = candidate.replace(/^[<"']+|[>"']+$/g, "").trim();
  if (!candidate) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  const isCsHost = isAllowedCsHost(parsed.hostname);
  if (isCsHost && parsed.protocol === "http:") {
    parsed.protocol = "https:";
  }

  if (isCsHost) {
    // CS individual pet page: /viewpet.php?id=12345 -> lossless transparent pet PNG
    if (/^\/viewpet\.php$/i.test(parsed.pathname)) {
      const petId = (parsed.searchParams.get("id") ?? "").trim();
      if (/^\d{1,12}$/.test(petId)) {
        return {
          url: `https://www.chickensmoothie.com/pet/${petId}&trans=1.jpg`,
          isCsHost: true,
          suggestedName: `cs-pet-${petId}.png`,
        };
      }
    }

    // CS Oekaki / Reference Sheet / Adoptables forum thread: /Forum/viewtopic.php?t=12345
    if (/^\/forum\/viewtopic\.php$/i.test(parsed.pathname)) {
      const topicId = (parsed.searchParams.get("t") ?? "").trim();
      const forumId = (parsed.searchParams.get("f") ?? "").trim();
      if (/^\d{1,12}$/.test(topicId)) {
        const cleanTopic = new URL("https://www.chickensmoothie.com/Forum/viewtopic.php");
        const topicParams: CsTopicParams = { t: topicId };
        if (/^\d{1,12}$/.test(forumId)) {
          cleanTopic.searchParams.set("f", forumId);
          topicParams.f = forumId;
        }
        cleanTopic.searchParams.set("t", topicId);
        return {
          url: cleanTopic.toString(),
          isCsHost: true,
          suggestedName: `cs-topic-${topicId}`,
          topicParams,
        };
      }
    }

    // CS Oekaki direct image URL: upgrade format=auto to lossless PNG for exact hex codes
    if (/\/oekaki\/image\/image\.php$/i.test(parsed.pathname)) {
      const fmt = (parsed.searchParams.get("format") ?? "").toLowerCase();
      if (!fmt || fmt === "auto") {
        parsed.searchParams.set("format", "png");
      }
    }
  }

  return {
    url: parsed.toString(),
    isCsHost,
    suggestedName: deriveSuggestedName(parsed),
  };
}

/**
 * Validates and normalizes a Cloudflare Worker CORS relay base URL.
 * Allows https:// anywhere, or http://localhost / http://127.0.0.1 for local dev.
 */
export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;

  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    return null;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Builds the relay fetch URL for a validated target image URL.
 */
/**
 * Resolves the effective CORS relay URL from persisted storage:
 * - `"none"` explicitly disables the relay
 * - Any valid custom URL overrides the built-in default
 * - Missing/empty falls back to `DEFAULT_RELAY_URL`
 */
export function resolveEffectiveRelayUrl(
  stored: string | null | undefined,
  defaultRelay: string = DEFAULT_RELAY_URL,
): string | null {
  if (stored === "none") return null;
  const custom = stored ? normalizeRelayUrl(stored) : null;
  if (custom) return custom;
  return normalizeRelayUrl(defaultRelay);
}

export function buildRelayFetchUrl(relayBase: string, targetUrl: string): string | null {
  const base = normalizeRelayUrl(relayBase);
  if (!base) return null;
  const parsedTarget = parseImageInputUrl(targetUrl);
  if (!parsedTarget) return null;
  return `${base}/?url=${encodeURIComponent(parsedTarget.url)}`;
}


