/**
 * End-to-end encrypted cross-device sync client for Piyosuke.
 * Handles pull, LWW tombstone merge, encrypted push, and 409 conflict retry cleanly.
 */

import {
  mergeLibraryWithTombstones,
  parseLibraryBundleFull,
  serializeLibraryBundle,
  type SavedCharacter,
} from "./library.ts";
import {
  decryptSyncPayload,
  encryptSyncPayload,
  type EncryptedSyncEnvelope,
  type SyncKeyBundle,
} from "./syncCrypto.ts";

export interface SyncRunInput {
  baseUrl: string;
  keys: SyncKeyBundle;
  localCharacters: readonly SavedCharacter[];
  localDeletedIds: Readonly<Record<string, number>>;
  fetchImpl?: typeof fetch;
}

export interface SyncRunResult {
  rev: number;
  updatedAt: number;
  mergedCharacters: SavedCharacter[];
  mergedDeletedIds: Record<string, number>;
  removedIds: string[];
  addedFromRemote: number;
  updatedFromRemote: number;
  pushed: boolean;
}

function canonicalStateFingerprint(
  chars: readonly SavedCharacter[],
  deletedIds: Readonly<Record<string, number>>,
): string {
  const sortedChars = [...chars].sort((a, b) => a.id.localeCompare(b.id));
  const sortedDel = Object.entries(deletedIds).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ c: sortedChars, d: sortedDel });
}

function buildSyncVaultUrl(baseUrl: string, vaultId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/sync/${vaultId}`;
}

async function readServerError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    if (typeof data?.error === "string" && data.error.trim()) return data.error.trim();
  } catch {
    // non-JSON body
  }
  return `HTTP ${res.status}`;
}

/**
 * Runs a full pull -> decrypt -> LWW tombstone merge -> encrypt -> optimistic-concurrency push cycle.
 * Automatically resolves `409 Conflict` races against another device (up to 3 attempts).
 */
export async function runEncryptedSync(input: SyncRunInput): Promise<SyncRunResult> {
  const fetcher = input.fetchImpl ?? fetch;
  const vaultUrl = buildSyncVaultUrl(input.baseUrl, input.keys.vaultId);
  const authHeaders: Record<string, string> = {
    "X-Sync-Token": input.keys.writeToken,
  };

  let curLocalChars = [...input.localCharacters];
  let curLocalDeleted: Record<string, number> = { ...input.localDeletedIds };

  // Step 1: Fetch current remote vault envelope (or detect 404 new vault)
  let remoteEnvelope: EncryptedSyncEnvelope | null = null;
  const getRes = await fetcher(vaultUrl, {
    method: "GET",
    mode: "cors",
    credentials: "omit",
    headers: authHeaders,
  });

  if (getRes.status === 200) {
    remoteEnvelope = (await getRes.json()) as EncryptedSyncEnvelope;
  } else if (getRes.status !== 404) {
    throw new Error(await readServerError(getRes));
  }

  let totalAdded = 0;
  let totalUpdated = 0;
  const allRemoved = new Set<string>();

  for (let attempt = 0; attempt < 3; attempt++) {
    let expectedRev = 0;
    let nextRev = 1;
    let remoteFingerprint: string | null = null;

    if (remoteEnvelope) {
      expectedRev = remoteEnvelope.rev;
      nextRev = remoteEnvelope.rev + 1;
      const plainJson = await decryptSyncPayload(input.keys, remoteEnvelope);
      const parsedRemote = parseLibraryBundleFull(plainJson);
      remoteFingerprint = canonicalStateFingerprint(parsedRemote.characters, parsedRemote.deletedIds);

      const merged = mergeLibraryWithTombstones(
        curLocalChars,
        curLocalDeleted,
        parsedRemote.characters,
        parsedRemote.deletedIds,
      );
      curLocalChars = merged.merged;
      curLocalDeleted = merged.deletedIds;
      totalAdded += merged.added;
      totalUpdated += merged.updated;
      for (const id of merged.removedIds) allRemoved.add(id);
    }

    const localFingerprint = canonicalStateFingerprint(curLocalChars, curLocalDeleted);
    if (remoteEnvelope && remoteFingerprint === localFingerprint) {
      return {
        rev: remoteEnvelope.rev,
        updatedAt: remoteEnvelope.updatedAt,
        mergedCharacters: curLocalChars,
        mergedDeletedIds: curLocalDeleted,
        removedIds: Array.from(allRemoved),
        addedFromRemote: totalAdded,
        updatedFromRemote: totalUpdated,
        pushed: false,
      };
    }

    // Encrypt and push merged state
    const payloadJson = serializeLibraryBundle(curLocalChars, {
      deletedIds: curLocalDeleted,
      compact: true,
    });
    const nextEnvelope = await encryptSyncPayload(input.keys, nextRev, payloadJson);

    const putRes = await fetcher(vaultUrl, {
      method: "PUT",
      mode: "cors",
      credentials: "omit",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        "If-Match-Rev": String(expectedRev),
      },
      body: JSON.stringify(nextEnvelope),
    });

    if (putRes.ok) {
      return {
        rev: nextEnvelope.rev,
        updatedAt: nextEnvelope.updatedAt,
        mergedCharacters: curLocalChars,
        mergedDeletedIds: curLocalDeleted,
        removedIds: Array.from(allRemoved),
        addedFromRemote: totalAdded,
        updatedFromRemote: totalUpdated,
        pushed: true,
      };
    }

    if (putRes.status === 409) {
      try {
        const conflictBody = (await putRes.json()) as { latest?: EncryptedSyncEnvelope };
        if (conflictBody?.latest) {
          remoteEnvelope = conflictBody.latest;
          continue;
        }
      } catch {
        // Fall through to re-GET
      }
      const retryGet = await fetcher(vaultUrl, {
        method: "GET",
        mode: "cors",
        credentials: "omit",
        headers: authHeaders,
      });
      if (retryGet.ok) {
        remoteEnvelope = (await retryGet.json()) as EncryptedSyncEnvelope;
        continue;
      }
    }

    throw new Error(await readServerError(putRes));
  }

  throw new Error("Another device kept updating at the same time — please tap Sync Now again.");
}
