/**
 * Authenticated, zero-knowledge encrypted sync vault handler for Cloudflare Workers KV.
 *
 * Security invariants:
 * - Strict vaultId format (`^[a-f0-9]{32}$`).
 * - `X-Sync-Token` is SHA-256 hashed and compared in constant time on BOTH GET and PUT;
 *   knowing `vaultId` alone never grants read or write access.
 * - Optimistic concurrency via `If-Match-Rev` prevents silent clobbering across devices:
 *   stale writes get `409 Conflict` + the latest encrypted envelope so the client merges and retries.
 * - Hard 2 MiB payload cap + 2-year sliding TTL keeps free-tier storage safe from abuse.
 */

export const WORKER_MAX_SYNC_BYTES = 2 * 1024 * 1024;
export const WORKER_SYNC_TTL_SECONDS = 60 * 60 * 24 * 730; // 2 years sliding expiration

export interface SyncKvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface StoredSyncEnvelope {
  v: 1;
  rev: number;
  updatedAt: number;
  encoding: "gzip" | "utf8";
  iv: string;
  ct: string;
}

interface StoredVaultRecord {
  tokenHash: string;
  envelope: StoredSyncEnvelope;
}

const VAULT_ID_RE = /^[a-f0-9]{32}$/;

function jsonResponse(status: number, body: unknown, baseHeaders: Headers): Response {
  const headers = new Headers(baseHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(body), { status, headers });
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function validateEnvelope(raw: unknown): StoredSyncEnvelope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return null;
  if (typeof obj.rev !== "number" || !Number.isInteger(obj.rev) || obj.rev < 1 || obj.rev > 1_000_000) {
    return null;
  }
  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt) || obj.updatedAt <= 0) {
    return null;
  }
  if (obj.encoding !== "gzip" && obj.encoding !== "utf8") return null;
  if (typeof obj.iv !== "string" || obj.iv.length < 12 || obj.iv.length > 32) return null;
  if (typeof obj.ct !== "string" || obj.ct.length < 16) return null;

  return {
    v: 1,
    rev: obj.rev,
    updatedAt: Math.round(obj.updatedAt),
    encoding: obj.encoding,
    iv: obj.iv,
    ct: obj.ct,
  };
}

export async function handleSyncVaultRequest(
  request: Request,
  pathname: string,
  kv: SyncKvNamespace | undefined,
  baseHeaders: Headers,
): Promise<Response> {
  if (!kv) {
    return jsonResponse(503, { error: "Cross-device sync storage is not configured yet" }, baseHeaders);
  }

  if (request.method !== "GET" && request.method !== "PUT") {
    return jsonResponse(405, { error: "Method not allowed" }, baseHeaders);
  }

  const vaultId = pathname.slice("/sync/".length).trim();
  if (!VAULT_ID_RE.test(vaultId)) {
    return jsonResponse(400, { error: "Invalid sync vault identifier" }, baseHeaders);
  }

  const rawToken = (request.headers.get("X-Sync-Token") ?? "").trim();
  if (rawToken.length < 20 || rawToken.length > 128) {
    return jsonResponse(401, { error: "Missing or invalid sync token" }, baseHeaders);
  }

  const tokenHash = await sha256Hex(rawToken);
  const kvKey = `vault:${vaultId}`;

  if (request.method === "GET") {
    const rawStored = await kv.get(kvKey);
    if (!rawStored) {
      return jsonResponse(404, { error: "No synced pets found for this sync code yet" }, baseHeaders);
    }
    let stored: StoredVaultRecord;
    try {
      stored = JSON.parse(rawStored) as StoredVaultRecord;
    } catch {
      return jsonResponse(500, { error: "Stored sync record is corrupted" }, baseHeaders);
    }
    if (!stored.tokenHash || !timingSafeEqualHex(tokenHash, stored.tokenHash)) {
      return jsonResponse(403, { error: "Sync token rejected" }, baseHeaders);
    }
    return jsonResponse(200, stored.envelope, baseHeaders);
  }

  // PUT: read & size-cap encrypted payload
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > WORKER_MAX_SYNC_BYTES) {
      return jsonResponse(413, { error: "Synced collection exceeds 2 MiB limit" }, baseHeaders);
    }
  }

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).byteLength > WORKER_MAX_SYNC_BYTES) {
    return jsonResponse(413, { error: "Synced collection exceeds 2 MiB limit" }, baseHeaders);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" }, baseHeaders);
  }

  const envelope = validateEnvelope(parsedBody);
  if (!envelope) {
    return jsonResponse(400, { error: "Invalid encrypted sync envelope" }, baseHeaders);
  }

  const ifMatchRaw = (request.headers.get("If-Match-Rev") ?? "0").trim();
  if (!/^\d{1,7}$/.test(ifMatchRaw)) {
    return jsonResponse(400, { error: "Invalid If-Match-Rev header" }, baseHeaders);
  }
  const expectedRev = Number.parseInt(ifMatchRaw, 10);

  const rawStored = await kv.get(kvKey);
  if (rawStored) {
    let existing: StoredVaultRecord;
    try {
      existing = JSON.parse(rawStored) as StoredVaultRecord;
    } catch {
      return jsonResponse(500, { error: "Stored sync record is corrupted" }, baseHeaders);
    }
    if (!existing.tokenHash || !timingSafeEqualHex(tokenHash, existing.tokenHash)) {
      return jsonResponse(403, { error: "Sync token rejected" }, baseHeaders);
    }
    if (expectedRev !== existing.envelope.rev || envelope.rev !== existing.envelope.rev + 1) {
      return jsonResponse(
        409,
        { error: "Newer changes exist on another device", latest: existing.envelope },
        baseHeaders,
      );
    }
  } else if (expectedRev !== 0 || envelope.rev !== 1) {
    return jsonResponse(
      409,
      { error: "Vault does not exist yet (expected initial revision 1)" },
      baseHeaders,
    );
  }

  const nextRecord: StoredVaultRecord = { tokenHash, envelope };
  await kv.put(kvKey, JSON.stringify(nextRecord), { expirationTtl: WORKER_SYNC_TTL_SECONDS });
  return jsonResponse(200, { ok: true, rev: envelope.rev, updatedAt: envelope.updatedAt }, baseHeaders);
}
