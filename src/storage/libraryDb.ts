/**
 * IndexedDB persistence for Piyosuke's local Character Library.
 * - `characters` store: lightweight metadata, curated swatches/gradients, and small thumbnail data URL.
 * - `refImages` store: optional full-resolution reference image Blob keyed by character ID so
 *   listing 200+ characters stays instant while opening a character restores full Loupe & Compare Ref.
 * Falls back cleanly to in-memory storage if IndexedDB is unavailable (e.g. restricted private contexts).
 */

import type { SavedCharacter } from "../core/library.ts";

const DB_NAME = "piyosuke-library-v1";
const DB_VERSION = 1;
const STORE_CHARACTERS = "characters";
const STORE_REF_IMAGES = "refImages";

export class LibraryDb {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memCharacters = new Map<string, SavedCharacter>();
  private memRefImages = new Map<string, Blob>();

  private open(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === "undefined") {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_CHARACTERS)) {
            db.createObjectStore(STORE_CHARACTERS, { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains(STORE_REF_IMAGES)) {
            db.createObjectStore(STORE_REF_IMAGES);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async listCharacters(): Promise<SavedCharacter[]> {
    const db = await this.open();
    if (!db) {
      return Array.from(this.memCharacters.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return new Promise<SavedCharacter[]>((resolve) => {
      const tx = db.transaction(STORE_CHARACTERS, "readonly");
      const req = tx.objectStore(STORE_CHARACTERS).getAll();
      req.onsuccess = () => {
        const list = (req.result as SavedCharacter[] | undefined) ?? [];
        list.sort((a, b) => b.updatedAt - a.updatedAt);
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  }

  async saveCharacter(char: SavedCharacter, refImageBlob?: Blob | null): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memCharacters.set(char.id, char);
      if (refImageBlob) this.memRefImages.set(char.id, refImageBlob);
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const stores = refImageBlob ? [STORE_CHARACTERS, STORE_REF_IMAGES] : [STORE_CHARACTERS];
      const tx = db.transaction(stores, "readwrite");
      tx.objectStore(STORE_CHARACTERS).put(char);
      if (refImageBlob) {
        tx.objectStore(STORE_REF_IMAGES).put(refImageBlob, char.id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB save failed"));
    });
  }

  async saveManyCharacters(
    chars: readonly SavedCharacter[],
    refBlobs?: ReadonlyMap<string, Blob>,
  ): Promise<void> {
    if (chars.length === 0 && (!refBlobs || refBlobs.size === 0)) return;
    const db = await this.open();
    if (!db) {
      for (const c of chars) this.memCharacters.set(c.id, c);
      if (refBlobs) {
        for (const [id, blob] of refBlobs.entries()) this.memRefImages.set(id, blob);
      }
      return;
    }

    const hasBlobs = Boolean(refBlobs && refBlobs.size > 0);
    await new Promise<void>((resolve, reject) => {
      const stores = hasBlobs ? [STORE_CHARACTERS, STORE_REF_IMAGES] : [STORE_CHARACTERS];
      const tx = db.transaction(stores, "readwrite");
      const store = tx.objectStore(STORE_CHARACTERS);
      for (const c of chars) store.put(c);
      if (hasBlobs && refBlobs) {
        const refStore = tx.objectStore(STORE_REF_IMAGES);
        for (const [id, blob] of refBlobs.entries()) refStore.put(blob, id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB batch save failed"));
    });
  }

  async saveRefImageBlob(id: string, blob: Blob): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memRefImages.set(id, blob);
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_REF_IMAGES, "readwrite");
      tx.objectStore(STORE_REF_IMAGES).put(blob, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB ref image save failed"));
    });
  }

  async deleteManyCharacters(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.open();
    if (!db) {
      for (const id of ids) {
        this.memCharacters.delete(id);
        this.memRefImages.delete(id);
      }
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CHARACTERS, STORE_REF_IMAGES], "readwrite");
      const cStore = tx.objectStore(STORE_CHARACTERS);
      const rStore = tx.objectStore(STORE_REF_IMAGES);
      for (const id of ids) {
        cStore.delete(id);
        rStore.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB batch delete failed"));
    });
  }

  async deleteCharacter(id: string): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memCharacters.delete(id);
      this.memRefImages.delete(id);
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CHARACTERS, STORE_REF_IMAGES], "readwrite");
      tx.objectStore(STORE_CHARACTERS).delete(id);
      tx.objectStore(STORE_REF_IMAGES).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
    });
  }

  async getRefImageBlob(id: string): Promise<Blob | null> {
    const db = await this.open();
    if (!db) return this.memRefImages.get(id) ?? null;

    return new Promise<Blob | null>((resolve) => {
      const tx = db.transaction(STORE_REF_IMAGES, "readonly");
      const req = tx.objectStore(STORE_REF_IMAGES).get(id);
      req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  }
}
