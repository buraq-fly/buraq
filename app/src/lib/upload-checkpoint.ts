// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Persistent browser checkpoints for resumable uploads.
// Stores the exact plaintext SHA-256 digest of every segment BEFORE its ciphertext may leave
// the browser, guaranteeing changed plaintext can never be encrypted under a reused frame nonce.
// Transfer passphrases are never persisted.
export interface UploadCheckpoint {
  id: string;
  url: string;
  token: string;
  name: string;
  size: number;
  segmentSizeMib: number;
  /** How the segments are cut: 1 even (and checkpoints saved before this field), 2 growing. */
  envelopeVersion?: number;
  parallelUploads: number;
  expires: number;
  maxDownloads: number;
  /** Whether the link needs a passphrase. The passphrase itself is never kept. */
  locked?: boolean;
  archive: boolean;
  /** True when the original upload came from a folder selection (nested webkitRelativePath). */
  folder?: boolean;
  /** Normalized relative paths and sizes so folder resume verifies exact file structure. */
  fileManifest?: Array<{ path: string; size: number }>;
  /** 32-byte derived stream key; deleted on completion, cancel, or expiry. */
  streamKey: number[];
  /** Lowercase hex SHA-256 of each emitted segment's exact plaintext bytes. */
  emittedDigests: Record<number, string>;
  updatedAt: number;
}

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

export function supportsUploadResume(): boolean {
  return !!window.indexedDB && !!navigator.locks;
}

export async function lockUpload(id: string): Promise<() => Promise<void>> {
  if (!supportsUploadResume()) throw new Error('This browser cannot safely resume uploads.');
  let acquired!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  const done = new Promise<void>((resolve) => { release = resolve; });
  const held = navigator.locks.request(`buraq-upload:${id}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('This upload is already open in another tab.');
    acquired();
    await done;
  });
  await Promise.race([ready, held]);
  return async () => {
    release();
    await held;
  };
}

async function openDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    // Older tabs cannot open a newer database: version 2 guarded writes, version 3 added
    // growing segments, which an older tab would cut wrongly. Checkpoints from 2 stay valid.
    const req = indexedDB.open('buraq-uploads', 3);
    req.onupgradeneeded = (event) => {
      if (!req.result.objectStoreNames.contains('uploads')) {
        req.result.createObjectStore('uploads', { keyPath: 'id' });
      } else if (event.oldVersion < 2) {
        // An older tab could have replaced a digest for ciphertext that was already sent.
        req.transaction!.objectStore('uploads').clear();
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('uploads', mode);
      const req = run(tx.objectStore('uploads'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error ?? new Error('Could not save upload progress.'));
    });
  } finally {
    db.close();
  }
}

export async function readUploadCheckpoint(id: string): Promise<UploadCheckpoint | undefined> {
  if (!window.indexedDB) return undefined;
  return transaction('readonly', (store) => store.get(id));
}

export async function listUploadCheckpoints(): Promise<UploadCheckpoint[]> {
  if (!window.indexedDB) return [];
  const now = Date.now();
  const all = await transaction<UploadCheckpoint[]>('readonly', (store) => store.getAll()).catch(
    () => [] as UploadCheckpoint[],
  );
  const kept: UploadCheckpoint[] = [];
  for (const item of all) {
    if ((item.expires > 0 && item.expires <= now) || now - item.updatedAt > STALE_MS) {
      await forgetUploadCheckpoint(item.id).catch(() => {});
    } else {
      kept.push(item);
    }
  }
  return kept.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function storeUploadCheckpoint(value: UploadCheckpoint): Promise<void> {
  await transaction('readwrite', (store) => store.add({ ...value, updatedAt: Date.now() }));
}

export async function recordEmittedSegment(
  id: string,
  segmentIndex: number,
  digestHex: string,
): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('uploads', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('uploads');
      const getReq = store.get(id);
      let failure: Error | undefined;
      getReq.onsuccess = () => {
        const current = getReq.result as UploadCheckpoint | undefined;
        const previous = current?.emittedDigests[segmentIndex];
        if (!current || (previous !== undefined && previous !== digestHex)) {
          failure = new Error('Source files or saved upload progress changed. Start a new upload.');
          tx.abort();
          return;
        }
        current.emittedDigests[segmentIndex] = digestHex;
        current.updatedAt = Date.now();
        store.put(current);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('Could not save upload segment digest.'));
    });
  } finally {
    db.close();
  }
}

export async function forgetUploadCheckpoint(id: string): Promise<void> {
  if (!window.indexedDB) return;
  await transaction('readwrite', (store) => store.delete(id)).catch(() => {});
}
