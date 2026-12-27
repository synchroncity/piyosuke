import { describe, expect, test } from "bun:test";
import {
  mergeLibraryWithTombstones,
  parseLibraryBundleFull,
  serializeLibraryBundle,
  type SavedCharacter,
} from "../src/core/library.ts";
import { rgbToHex, rgbToOklab } from "../src/core/oklab.ts";
import { runEncryptedSync } from "../src/core/syncClient.ts";
import {
  SYNC_WORDLIST,
  decryptSyncPayload,
  deriveSyncKeys,
  encryptSyncPayload,
  generateSyncCode,
  isValidSyncCode,
  normalizeSyncCode,
} from "../src/core/syncCrypto.ts";
import {
  WORKER_MAX_SYNC_BYTES,
  handleSyncVaultRequest,
  timingSafeEqualHex,
  type SyncKvNamespace,
} from "../worker/src/syncVault.ts";

function makeChar(id: string, name: string, updatedAt: number, tags: string[] = []): SavedCharacter {
  const rgb = { r: 217, g: 107, b: 39 };
  return {
    id,
    name,
    tags,
    notes: `Notes for ${name}`,
    swatches: [
      {
        id: "sw-1",
        rgb,
        hex: rgbToHex(rgb),
        lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
        pixelCount: 100,
        coverage: 0.5,
        role: "fill",
        included: true,
      },
    ],
    gradients: [],
    mergeTolerance: 0.022,
    createdAt: updatedAt - 1000,
    updatedAt,
  };
}

function createMemoryKv(): SyncKvNamespace & { rawStore: Map<string, string> } {
  const rawStore = new Map<string, string>();
  return {
    rawStore,
    async get(key: string) {
      return rawStore.get(key) ?? null;
    },
    async put(key: string, value: string) {
      rawStore.set(key, value);
    },
  };
}

describe("syncCrypto — zero-knowledge E2E key derivation & AES-GCM", () => {
  test("wordlist has 256 unique lowercase words and generateSyncCode emits 6 valid words", () => {
    expect(SYNC_WORDLIST.length).toBe(256);
    expect(new Set(SYNC_WORDLIST).size).toBe(256);
    const code = generateSyncCode();
    expect(code.split("-").length).toBe(6);
    expect(isValidSyncCode(code)).toBe(true);
    expect(normalizeSyncCode("  Amber  FOX_Clover--Mist  Peach Wren ")).toBe(
      "amber-fox-clover-mist-peach-wren",
    );
    expect(isValidSyncCode("short-code")).toBe(false);
    expect(isValidSyncCode("one-two-three")).toBe(false);
  });

  test("encrypt/decrypt round-trip uses gzip and rejects wrong code or tampered AAD/ciphertext", async () => {
    const keysA = await deriveSyncKeys("amber-fox-clover-mist-peach-wren", 10_000);
    const keysA2 = await deriveSyncKeys("  AMBER fox clover mist peach wren ", 10_000);
    const keysB = await deriveSyncKeys("sunny-otter-maple-cloud-jade-lark", 10_000);

    expect(keysA.vaultId).toBe(keysA2.vaultId);
    expect(keysA.writeToken).toBe(keysA2.writeToken);
    expect(keysA.vaultId).not.toBe(keysB.vaultId);
    expect(keysA.writeToken).not.toBe(keysB.writeToken);
    expect(keysA.vaultId).toMatch(/^[a-f0-9]{32}$/);

    // Repetitive JSON payload should compress cleanly with gzip
    const chars = Array.from({ length: 12 }, (_, i) => makeChar(`pet-${i}`, `Buttercup ${i}`, 1000 + i, ["Dreamies"]));
    const json = serializeLibraryBundle(chars, { compact: true });
    const env = await encryptSyncPayload(keysA, 1, json);
    expect(env.v).toBe(1);
    expect(env.rev).toBe(1);
    expect(env.encoding).toBe("gzip");
    expect(env.ct).not.toContain("Buttercup");

    const plain = await decryptSyncPayload(keysA2, env);
    expect(plain).toBe(json);

    // Wrong key must fail
    await expect(decryptSyncPayload(keysB, env)).rejects.toThrow(/decrypt/i);

    // Tampered revision (AAD binding) must fail
    await expect(decryptSyncPayload(keysA, { ...env, rev: 2 })).rejects.toThrow(/decrypt/i);

    // Tampered ciphertext must fail GCM tag verification
    const flipped = env.ct.slice(0, -4) + (env.ct.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(decryptSyncPayload(keysA, { ...env, ct: flipped })).rejects.toThrow(/decrypt/i);
  });
});

describe("Library full-ref backups & deletion-tombstone CRDT merge", () => {
  test("serializeLibraryBundle + parseLibraryBundleFull preserve valid refImages and deletedIds", () => {
    const c = makeChar("c1", "Kailash", 5000, ["Dreamies"]);
    const fakePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const raw = serializeLibraryBundle([c], {
      refImages: { c1: fakePng },
      deletedIds: { c2: 4500 },
    });

    const parsed = parseLibraryBundleFull(raw);
    expect(parsed.characters.length).toBe(1);
    expect(parsed.characters[0]!.name).toBe("Kailash");
    expect(parsed.refImages.c1).toBe(fakePng);
    expect(parsed.deletedIds.c2).toBe(4500);

    // Non-image data URLs must be rejected safely
    const poisoned = JSON.parse(raw);
    poisoned.refImages.evil = "javascript:alert(1)";
    const sanitized = parseLibraryBundleFull(JSON.stringify(poisoned));
    expect(sanitized.refImages.evil).toBeUndefined();
  });

  test("mergeLibraryWithTombstones propagates deletions and allows newer Undo/re-save to resurrect", () => {
    const petA = makeChar("a", "Luna", 1000);
    const petB = makeChar("b", "Boreas", 2000);
    const petBNewer = makeChar("b", "Boreas (Winter)", 3500);
    const petC = makeChar("c", "Aurelius", 2500);

    // Remote deleted petA at t=1500 (>= 1000), updated petB to t=3500, and added petC
    const res = mergeLibraryWithTombstones([petA, petB], {}, [petBNewer, petC], { a: 1500 });
    expect(res.merged.map((x) => x.id)).toEqual(["b", "c"]);
    expect(res.merged[0]!.name).toBe("Boreas (Winter)");
    expect(res.removedIds).toEqual(["a"]);
    expect(res.deletedIds.a).toBe(1500);

    // Resurrecting petA with updatedAt=4000 (> 1500) clears tombstone
    const petARestored = makeChar("a", "Luna", 4000);
    const res2 = mergeLibraryWithTombstones([petARestored, petBNewer], res.deletedIds, [petBNewer, petC], { a: 1500 });
    expect(res2.merged.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(res2.deletedIds.a).toBeUndefined();
  });
});

describe("Worker /sync/:vaultId security, concurrency, and multi-device E2E sync", () => {
  test("enforces auth token on GET & PUT, constant-time compare, vaultId format, and 2 MiB limit", async () => {
    expect(timingSafeEqualHex("abcd", "abcd")).toBe(true);
    expect(timingSafeEqualHex("abcd", "abce")).toBe(false);
    expect(timingSafeEqualHex("abcd", "abc")).toBe(false);

    const kv = createMemoryKv();
    const hdrs = new Headers();

    // Missing KV binding -> 503
    const noKvRes = await handleSyncVaultRequest(
      new Request("https://relay.example/sync/0123456789abcdef0123456789abcdef"),
      "/sync/0123456789abcdef0123456789abcdef",
      undefined,
      hdrs,
    );
    expect(noKvRes.status).toBe(503);

    // Bad vaultId -> 400
    const badId = await handleSyncVaultRequest(
      new Request("https://relay.example/sync/not-a-vault", {
        headers: { "X-Sync-Token": "a".repeat(32) },
      }),
      "/sync/not-a-vault",
      kv,
      hdrs,
    );
    expect(badId.status).toBe(400);

    // Missing token -> 401
    const noTok = await handleSyncVaultRequest(
      new Request("https://relay.example/sync/0123456789abcdef0123456789abcdef"),
      "/sync/0123456789abcdef0123456789abcdef",
      kv,
      hdrs,
    );
    expect(noTok.status).toBe(401);

    // Oversized payload -> 413
    const bigRes = await handleSyncVaultRequest(
      new Request("https://relay.example/sync/0123456789abcdef0123456789abcdef", {
        method: "PUT",
        headers: {
          "X-Sync-Token": "a".repeat(32),
          "If-Match-Rev": "0",
          "Content-Length": String(WORKER_MAX_SYNC_BYTES + 10),
        },
        body: "{}",
      }),
      "/sync/0123456789abcdef0123456789abcdef",
      kv,
      hdrs,
    );
    expect(bigRes.status).toBe(413);

    // Valid PUT followed by wrong-token GET & PUT -> 403
    const vaultPath = "/sync/0123456789abcdef0123456789abcdef";
    const validEnv = JSON.stringify({
      v: 1,
      rev: 1,
      updatedAt: Date.now(),
      encoding: "utf8",
      iv: "MTIzNDU2Nzg5MDEy",
      ct: "MTIzNDU2Nzg5MDEyMzQ1Njc4OTA=",
    });
    const putOk = await handleSyncVaultRequest(
      new Request(`https://relay.example${vaultPath}`, {
        method: "PUT",
        headers: { "X-Sync-Token": "token-owner-12345678901234567890", "If-Match-Rev": "0" },
        body: validEnv,
      }),
      vaultPath,
      kv,
      hdrs,
    );
    expect(putOk.status).toBe(200);

    const wrongGet = await handleSyncVaultRequest(
      new Request(`https://relay.example${vaultPath}`, {
        method: "GET",
        headers: { "X-Sync-Token": "token-attacker-99999999999999999" },
      }),
      vaultPath,
      kv,
      hdrs,
    );
    expect(wrongGet.status).toBe(403);

    const wrongPut = await handleSyncVaultRequest(
      new Request(`https://relay.example${vaultPath}`, {
        method: "PUT",
        headers: { "X-Sync-Token": "token-attacker-99999999999999999", "If-Match-Rev": "1" },
        body: validEnv.replace('"rev":1', '"rev":2'),
      }),
      vaultPath,
      kv,
      hdrs,
    );
    expect(wrongPut.status).toBe(403);

    // Stale If-Match-Rev from valid owner -> 409 Conflict returning latest envelope without overwriting
    const stalePut = await handleSyncVaultRequest(
      new Request(`https://relay.example${vaultPath}`, {
        method: "PUT",
        headers: { "X-Sync-Token": "token-owner-12345678901234567890", "If-Match-Rev": "0" },
        body: validEnv.replace('"rev":1', '"rev":2'),
      }),
      vaultPath,
      kv,
      hdrs,
    );
    expect(stalePut.status).toBe(409);
    const conflictJson = (await stalePut.json()) as { latest?: { rev: number } };
    expect(conflictJson.latest?.rev).toBe(1);
  });

  test("Mac and iPad sync with 409 conflict resolution and zero plaintext stored in KV", async () => {
    const kv = createMemoryKv();
    const keys = await deriveSyncKeys("amber-fox-clover-mist-peach-wren", 10_000);

    let simulateStaleConflict = false;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const reqUrl = new URL(urlStr);
      // Force one stale PUT to verify client automatically resolves 409 Conflict!
      if (simulateStaleConflict && init?.method === "PUT") {
        simulateStaleConflict = false;
        const headers = new Headers(init.headers);
        headers.set("If-Match-Rev", "0");
        return handleSyncVaultRequest(
          new Request(urlStr, { ...init, headers }),
          reqUrl.pathname,
          kv,
          new Headers(),
        );
      }
      return handleSyncVaultRequest(new Request(urlStr, init), reqUrl.pathname, kv, new Headers());
    }) as typeof fetch;

    // 1. Mac creates vault with Pet A
    const petA = makeChar("pet-a", "Kailash", 1000, ["Dreamies"]);
    const macSync1 = await runEncryptedSync({
      baseUrl: "https://relay.example",
      keys,
      localCharacters: [petA],
      localDeletedIds: {},
      fetchImpl: mockFetch,
    });
    expect(macSync1.rev).toBe(1);
    expect(macSync1.pushed).toBe(true);

    // Prove KV holds zero plaintext pet names or hexes!
    const storedRaw = kv.rawStore.get(`vault:${keys.vaultId}`) ?? "";
    expect(storedRaw.length).toBeGreaterThan(50);
    expect(storedRaw).not.toContain("Kailash");
    expect(storedRaw).not.toContain("Dreamies");
    expect(storedRaw).not.toContain("#D96B27");

    // 2. iPad connects fresh, pulls Pet A, adds Pet B -> rev 2
    const petB = makeChar("pet-b", "Boreas", 2000, ["Favorites"]);
    const ipadSync1 = await runEncryptedSync({
      baseUrl: "https://relay.example",
      keys,
      localCharacters: [petB],
      localDeletedIds: {},
      fetchImpl: mockFetch,
    });
    expect(ipadSync1.rev).toBe(2);
    expect(ipadSync1.addedFromRemote).toBe(1);
    expect(ipadSync1.mergedCharacters.map((c) => c.id)).toEqual(["pet-b", "pet-a"]);

    // 3. Mac adds Pet C and deletes Pet A (at t=3000), encountering a 409 conflict mid-PUT -> resolves to rev 3!
    const petC = makeChar("pet-c", "Aurelius", 3000, ["Dreamies"]);
    simulateStaleConflict = true;
    const macSync2 = await runEncryptedSync({
      baseUrl: "https://relay.example",
      keys,
      localCharacters: [petC],
      localDeletedIds: { "pet-a": 3000 },
      fetchImpl: mockFetch,
    });
    expect(macSync2.rev).toBe(3);
    expect(macSync2.mergedCharacters.map((c) => c.id)).toEqual(["pet-c", "pet-b"]);

    // 4. iPad syncs again -> pulls Pet C, removes Pet A via tombstone, zero redundant push!
    const ipadSync2 = await runEncryptedSync({
      baseUrl: "https://relay.example",
      keys,
      localCharacters: ipadSync1.mergedCharacters,
      localDeletedIds: ipadSync1.mergedDeletedIds,
      fetchImpl: mockFetch,
    });
    expect(ipadSync2.rev).toBe(3);
    expect(ipadSync2.pushed).toBe(false);
    expect(ipadSync2.removedIds).toEqual(["pet-a"]);
    expect(ipadSync2.mergedCharacters.map((c) => c.id)).toEqual(["pet-c", "pet-b"]);
  });
});
