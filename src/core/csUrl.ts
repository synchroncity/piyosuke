/**
 * Chicken Smoothie image URL / BBCode parser and CORS relay URL helpers.
 */

export interface CsTopicParams {
  t: string;
  f?: string;
}

export interface CsTopicResolveResult {
  title: string;
  artist: string | null;
  oekakiId: string | null;
  imageUrl: string;
  fallbackImageUrl: string | null;
  topicUrl: string;
}

export interface ParsedImageUrl {
  url: string;
  isCsHost: boolean;
  suggestedName: string;
  /** Present when the user pasted a CS forum thread (`Forum/viewtopic.php?t=...`). */
  topicParams?: CsTopicParams;
}

export interface ParsedCsCollectionInput {
  userid: string;
  groupid?: string;
}

export interface CsPetGroup {
  id: string;
  name: string;
  count: number;
}

export interface CsCollectionPet {
  id: string;
  name: string | null;
  adopted: string | null;
  artKey: string | null;
  pngUrl: string;
  fallbackUrl: string | null;
  pageUrl: string;
}

export interface CsGroupPageResult {
  userid: string;
  username: string | null;
  groupId: string;
  groupName: string;
  groups: CsPetGroup[];
  pageStart: number;
  pageSize: number;
  nextPageStart: number | null;
  pets: CsCollectionPet[];
  notice: string | null;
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

/**
 * Parses a Chicken Smoothie User ID or profile / pet-group / wishlist URL into `{ userid, groupid? }`.
 * Accepts:
 * - Bare numeric user ID: `1840`
 * - `viewgroup.php?userid=1840` or `viewgroup.php?groupid=6459341&userid=1840`
 * - `memberlist.php?mode=viewprofile&u=1840`
 * - `/items/collection/1840` or `/archive/wishlist/1840`
 */
export function parseCsCollectionInput(raw: string): ParsedCsCollectionInput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Bare numeric user ID
  if (/^\d{1,12}$/.test(trimmed)) {
    return { userid: trimmed };
  }

  // Extract URL from BBCode [url=...] if pasted that way
  const bbUrlMatch = trimmed.match(/\[url=([^\]]+)\]/i);
  const candidate = bbUrlMatch?.[1] ? bbUrlMatch[1].trim() : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!isAllowedCsHost(parsed.hostname)) return null;

  const qUser = parsed.searchParams.get("userid") ?? parsed.searchParams.get("u");
  const qGroup = parsed.searchParams.get("groupid");
  if (qUser && /^\d{1,12}$/.test(qUser)) {
    return qGroup && /^\d{1,12}$/.test(qGroup)
      ? { userid: qUser, groupid: qGroup }
      : { userid: qUser };
  }

  const pathMatch = parsed.pathname.match(/^\/(?:items\/collection|archive\/wishlist)\/(\d{1,12})(?:\/|$)/i);
  if (pathMatch?.[1]) {
    return { userid: pathMatch[1] };
  }

  return null;
}

/**
 * Builds the Worker URL to fetch a parsed JSON page of a public Chicken Smoothie pet group.
 */
/**
 * Builds the Worker URL to resolve a Chicken Smoothie forum topic (`viewtopic.php?t=...`)
 * into its Oekaki character drawing URL and title.
 */
export function buildCsTopicRelayUrl(
  relayBase: string,
  params: CsTopicParams,
): string | null {
  const normalizedBase = normalizeRelayUrl(relayBase);
  if (!normalizedBase) return null;
  if (!/^\d{1,12}$/.test(params.t)) return null;
  const u = new URL(`${normalizedBase}/cs/topic`);
  u.searchParams.set("t", params.t);
  if (params.f && /^\d{1,12}$/.test(params.f)) {
    u.searchParams.set("f", params.f);
  }
  return u.toString();
}

export function buildCsGroupPageRelayUrl(
  relayBase: string,
  params: { userid: string; groupid?: string; pageStart?: number; pageSize?: number },
): string | null {
  const base = normalizeRelayUrl(relayBase);
  if (!base) return null;
  if (!/^\d{1,12}$/.test(params.userid)) return null;
  if (params.groupid && !/^\d{1,12}$/.test(params.groupid)) return null;

  const url = new URL(`${base}/cs/group-page`);
  url.searchParams.set("userid", params.userid);
  if (params.groupid) url.searchParams.set("groupid", params.groupid);
  if (params.pageStart && params.pageStart > 0) url.searchParams.set("pageStart", String(params.pageStart));
  if (params.pageSize) url.searchParams.set("pageSize", String(Math.max(1, Math.min(100, params.pageSize))));
  return url.toString();
}
