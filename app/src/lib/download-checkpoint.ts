// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// File handles, per-frame hashes, and session credentials stay in this origin.
// Each completed IndexedDB transaction describes frames already flushed to disk.
export interface DownloadCheckpoint {
  key: string;
  bytes: number;
  digest: string;
  retry: string;
  token?: string;
  handle: FileSystemFileHandle;
  privateFile: boolean;
  destination?: FileSystemFileHandle;
  /** Per-frame lowercase hex SHA-256 digests for out-of-order verified resume. */
  frameHashes?: Record<number, string>;
  totalSize?: number;
  updatedAt?: number;
}

const STALE_MS = 7 * 24 * 60 * 60 * 1000;

async function openDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('buraq-downloads', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('downloads')) {
        req.result.createObjectStore('downloads', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('downloads', mode);
      const req = run(tx.objectStore('downloads'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error ?? new Error('Could not save download progress.'));
    });
  } finally {
    db.close();
  }
}

export const readCheckpoint = (key: string): Promise<DownloadCheckpoint | undefined> =>
  transaction('readonly', (store) => store.get(key));

export const storeCheckpoint = (value: DownloadCheckpoint) =>
  transaction('readwrite', (store) => store.put({ ...value, updatedAt: Date.now() }));

export const forgetCheckpoint = (key: string) =>
  transaction('readwrite', (store) => store.delete(key));

export const listCheckpoints = (): Promise<DownloadCheckpoint[]> =>
  transaction('readonly', (store) => store.getAll());

/** Removes both the IndexedDB checkpoint and any private OPFS partial file cleanly. */
export async function discardCheckpoint(key: string): Promise<void> {
  let saved: DownloadCheckpoint | undefined;
  try {
    saved = await readCheckpoint(key);
  } catch {
    return;
  }
  if (saved?.privateFile && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(saved.handle.name).catch(() => {});
    } catch {
      /* OPFS may already be empty or unavailable. */
    }
  }
  await forgetCheckpoint(key).catch(() => {});
}

/** Removes stale (>7d) checkpoints and orphaned OPFS buraq-* files not locked by an active tab. */
export async function sweepStaleCheckpoints(): Promise<void> {
  if (!window.indexedDB) return;
  let all: DownloadCheckpoint[];
  try {
    all = await listCheckpoints();
  } catch {
    return;
  }
  const now = Date.now();
  const keptPrivateNames = new Set<string>();
  for (const cp of all) {
    const expired = cp.updatedAt !== undefined && now - cp.updatedAt > STALE_MS;
    if (!expired) {
      if (cp.privateFile) keptPrivateNames.add(cp.handle.name);
      continue;
    }
    const keep = !navigator.locks || await navigator.locks.request(
      cp.key,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return true;
        const current = await readCheckpoint(cp.key);
        if (!current) return false;
        if (current.updatedAt !== undefined && now - current.updatedAt > STALE_MS) {
          await discardCheckpoint(cp.key);
          return false;
        }
        if (current.privateFile) keptPrivateNames.add(current.handle.name);
        return false;
      },
    ).catch(() => true);
    if (keep && cp.privateFile) keptPrivateNames.add(cp.handle.name);
  }
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = (await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
      entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
    };
    if (!root.entries) return;
    for await (const [name, handle] of root.entries()) {
      if (handle.kind !== 'file' || !name.startsWith('buraq-') || keptPrivateNames.has(name)) continue;
      // Only remove orphaned OPFS partial files older than 5 minutes to avoid racing brand-new tabs.
      const file = await (handle as FileSystemFileHandle).getFile().catch(() => null);
      if (file && now - file.lastModified > 5 * 60 * 1000) {
        await root.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    /* Best-effort background cleanup. */
  }
}

export async function lockDownload(key: string): Promise<() => Promise<void>> {
  let acquired!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { acquired = resolve; });
  const done = new Promise<void>((resolve) => { release = resolve; });
  const held = navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('This download is already open in another tab.');
    acquired();
    await done;
  });
  await Promise.race([ready, held]);
  return async () => {
    release();
    await held;
  };
}
