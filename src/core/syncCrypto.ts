/**
 * End-to-end zero-knowledge encryption for Piyosuke Cross-Device Sync.
 *
 * Security model:
 * - Sync code: 6 random words from a 256-word nature/color/animal list (48 bits entropy).
 * - Key derivation: PBKDF2-SHA256 (210,000 iterations) -> HKDF-SHA256 domain separation:
 *     1. `vaultId`    (16 bytes hex)      — server URL lookup key
 *     2. `writeToken` (32 bytes b64url)   — proves vault ownership on GET & PUT (server stores SHA-256 hash only)
 *     3. `aesKey`     (AES-256-GCM key)   — never leaves the browser
 * - Authenticated encryption: AES-256-GCM with fresh 96-bit IV and AAD = `${vaultId}:${rev}`
 *   so ciphertext cannot be tampered with, replayed to another revision, or swapped across vaults.
 */

export const SYNC_PBKDF2_ITERATIONS = 210_000;
const PBKDF2_SALT = new TextEncoder().encode("piyosuke-sync-v1-salt-2026");

// Exactly 256 short, friendly, unambiguous lowercase words (Chicken Smoothie / nature / color theme)
export const SYNC_WORDLIST: readonly string[] = [
  "acorn", "agate", "alder", "almond", "amber", "apple", "apricot", "aspen",
  "aster", "aurora", "autumn", "azure", "badger", "bamboo", "barley", "basil",
  "beaver", "beech", "berry", "birch", "bliss", "bloom", "blush", "bobcat",
  "breeze", "briar", "brook", "budgie", "bunny", "butter", "cactus", "canary",
  "canyon", "caramel", "cedar", "chalk", "cherry", "chick", "cider", "cinder",
  "citrus", "clam", "clay", "cloud", "clover", "cobalt", "cocoa", "comet",
  "conch", "cookie", "copper", "coral", "cosmos", "cotton", "cougar", "coyote",
  "crane", "cream", "creek", "crest", "cricket", "crocus", "crow", "crystal",
  "cypress", "dahlia", "daisy", "dawn", "deer", "dewdrop", "dingo", "dolphin",
  "dove", "dragon", "drift", "drizzle", "duck", "dune", "dusk", "eagle",
  "eclipse", "egret", "elder", "elm", "ember", "emerald", "ermine", "falcon",
  "fawn", "feather", "fennel", "fern", "ferret", "fig", "finch", "firefly",
  "flame", "flax", "fleece", "flint", "flora", "flurry", "forest", "fossil",
  "fox", "frost", "galaxy", "garden", "garnet", "gazelle", "gecko", "gerbil",
  "ginger", "glacier", "glade", "glint", "glow", "gold", "goose", "gopher",
  "grape", "grove", "gull", "harbor", "hare", "hawk", "hazel", "heather",
  "hedge", "heron", "hibiscus", "hollow", "holly", "honey", "horizon", "husky",
  "ibis", "icicle", "indigo", "iris", "island", "ivory", "ivy", "jackal",
  "jade", "jaguar", "jasper", "jay", "jelly", "juniper", "kestrel", "kitten",
  "kiwi", "koala", "koi", "lagoon", "lamb", "larch", "lark", "laurel",
  "lava", "lemon", "lemur", "leopard", "lichen", "lilac", "lily", "linen",
  "lion", "lizard", "llama", "locket", "lotus", "luna", "lupine", "lynx",
  "magpie", "mallow", "mango", "maple", "marble", "marigold", "marten", "meadow",
  "melon", "merlin", "mink", "minnow", "mint", "mist", "mocha", "moon",
  "moose", "moss", "moth", "muffin", "mulberry", "nectar", "newt", "nimbus",
  "nutmeg", "oak", "oasis", "oat", "ocean", "ochre", "olive", "onyx",
  "opal", "orange", "orchid", "oriole", "osprey", "otter", "owl", "panda",
  "pansy", "papaya", "parrot", "pastel", "peach", "peacock", "peanut", "pear",
  "pearl", "pebble", "pecan", "pelican", "penguin", "peony", "pepper", "perch",
  "petal", "pheasant", "pigeon", "pine", "pixie", "plum", "plush", "pollen",
  "pond", "pony", "poppy", "prairie", "prism", "puffin", "puma", "pumpkin",
  "puppy", "quartz", "quail", "quince", "rabbit", "rain", "raven", "wren",
];

export interface SyncKeyBundle {
  normalizedCode: string;
  vaultId: string;
  writeToken: string;
  aesKey: CryptoKey;
}

export interface EncryptedSyncEnvelope {
  v: 1;
  rev: number;
  updatedAt: number;
  encoding: "gzip" | "utf8";
  iv: string;
  ct: string;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    bin += String.fromCharCode(...slice);
  }
  return btoa(bin);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Generates a 6-word sync code with 48 bits of cryptographic entropy (256^6).
 */
export function generateSyncCode(): string {
  const rand = new Uint8Array(6);
  crypto.getRandomValues(rand);
  const words: string[] = [];
  for (let i = 0; i < 6; i++) {
    words.push(SYNC_WORDLIST[rand[i]! % SYNC_WORDLIST.length]!);
  }
  return words.join("-");
}

/**
 * Normalizes a user-typed sync code so spacing, capitalization, or punctuation quirks still match.
 */
export function normalizeSyncCode(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Validates that a sync code has sufficient length/word segments before deriving keys.
 */
export function isValidSyncCode(raw: string): boolean {
  const norm = normalizeSyncCode(raw);
  if (norm.length < 16 || norm.length > 160) return false;
  const parts = norm.split("-").filter(Boolean);
  return parts.length >= 4;
}

async function hkdfBytes(hkdfKey: CryptoKey, info: string, lengthBytes: number): Promise<Uint8Array> {
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(info),
    },
    hkdfKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Derives independent `vaultId`, `writeToken`, and non-extractable `AES-256-GCM` key from a sync code.
 */
export async function deriveSyncKeys(
  rawCode: string,
  iterations: number = SYNC_PBKDF2_ITERATIONS,
): Promise<SyncKeyBundle> {
  const normalizedCode = normalizeSyncCode(rawCode);
  if (!isValidSyncCode(normalizedCode)) {
    throw new Error("Sync code must have at least 4 words (16+ characters)");
  }

  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(normalizedCode),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const masterBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: PBKDF2_SALT,
      iterations,
    },
    baseKey,
    256,
  );

  const hkdfKey = await crypto.subtle.importKey("raw", masterBits, "HKDF", false, ["deriveBits", "deriveKey"]);

  const [vaultBytes, tokenBytes, aesKey] = await Promise.all([
    hkdfBytes(hkdfKey, "piyosuke-vault-id-v1", 16),
    hkdfBytes(hkdfKey, "piyosuke-write-token-v1", 32),
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(32),
        info: new TextEncoder().encode("piyosuke-aes-gcm-v1"),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);

  return {
    normalizedCode,
    vaultId: bytesToHex(vaultBytes),
    writeToken: bytesToBase64Url(tokenBytes),
    aesKey,
  };
}

async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const cs = new CompressionStream("gzip");
    const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(cs);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function gzipDecompress(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("Browser does not support gzip decompression");
  }
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Compresses and encrypts a JSON string into an authenticated envelope bound to `vaultId` + `revision`.
 */
export async function encryptSyncPayload(
  keys: SyncKeyBundle,
  revision: number,
  plaintextJson: string,
): Promise<EncryptedSyncEnvelope> {
  const rawBytes = new TextEncoder().encode(plaintextJson);
  const compressed = await gzipCompress(rawBytes);
  const useGzip = compressed !== null && compressed.byteLength < rawBytes.byteLength;
  const payloadBytes = useGzip ? compressed : rawBytes;

  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const aad = new TextEncoder().encode(`${keys.vaultId}:${revision}`);

  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
    },
    keys.aesKey,
    toArrayBuffer(payloadBytes),
  );

  return {
    v: 1,
    rev: revision,
    updatedAt: Date.now(),
    encoding: useGzip ? "gzip" : "utf8",
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  };
}

/**
 * Validates, authenticates, decrypts, and decompresses a sync envelope.
 */
export async function decryptSyncPayload(
  keys: SyncKeyBundle,
  envelope: EncryptedSyncEnvelope,
): Promise<string> {
  if (!envelope || envelope.v !== 1 || !Number.isInteger(envelope.rev) || envelope.rev < 1) {
    throw new Error("Invalid sync envelope format");
  }
  const iv = base64ToBytes(envelope.iv);
  if (iv.byteLength !== 12) {
    throw new Error("Invalid sync envelope IV length");
  }
  const ct = base64ToBytes(envelope.ct);
  const aad = new TextEncoder().encode(`${keys.vaultId}:${envelope.rev}`);

  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: aad,
      },
      keys.aesKey,
      toArrayBuffer(ct),
    );
  } catch {
    throw new Error("Could not decrypt synced pets (wrong sync code or corrupted data)");
  }

  const plainBytes = new Uint8Array(plainBuf);
  const utf8Bytes = envelope.encoding === "gzip" ? await gzipDecompress(plainBytes) : plainBytes;
  return new TextDecoder().decode(utf8Bytes);
}
