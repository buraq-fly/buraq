// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// A backup of this browser's active transfers, for a new computer or a cleared browser. It holds
// every link's key and the token that closes it, so it is always encrypted with a passphrase the
// person chooses, by crates/crypto-core's vault (Argon2id, then XChaCha20-Poly1305), the same Rust
// as every other Buraq client. All of it happens in this browser; nothing reaches the servers.

import { receiveOrigin } from './origins';
import { MAX_BACKUP_BYTES } from '../components/LinksBackup';

const FORMAT = 'buraq-links';
const VERSION = 1;

/** What one saved transfer looks like; only these fields are kept or restored. */
export interface Saved {
  id: string;
  url: string;
  token: string;
  name: string;
  expires: number;
  size?: number;
  created?: number;
  maxDownloads?: number;
  downloadsRemaining?: number;
  locked?: boolean;
}

export class WrongPassphrase extends Error {
  constructor() {
    super('That passphrase does not open this backup.');
  }
}
export class NotABackup extends Error {
  constructor() {
    super('This is not a Buraq links backup.');
  }
}

/** What a backup holds: the links, and the account signed in when it was made, if any. */
export interface Backup {
  links: Saved[];
  account: string | null;
  invalid: number;
}

/** Runs one sealing or opening in a short-lived worker, with crates/crypto-core's vault. */
function vault<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.ok) resolve(data as T);
      else reject(new Error(data.error));
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error('worker'));
    };
    worker.postMessage(message, transfer);
  });
}

/** The encrypted backup file. */
export async function seal(items: Saved[], passphrase: string, account: string | null): Promise<Blob> {
  const plain = JSON.stringify({ format: FORMAT, version: VERSION, links: items.map((item) => ({ ...only(item), token: item.token || undefined })), account, origin: receiveOrigin });
  const { sealed } = await vault<{ sealed: Uint8Array }>({ op: 'seal', plain, passphrase });
  if (sealed.byteLength > MAX_BACKUP_BYTES) throw new Error('This links backup is too large.');
  return new Blob([sealed as BlobPart], { type: 'application/octet-stream' });
}

/** Opens a backup. Keeps only well-formed links to this Buraq, ended ones included. */
export async function unseal(file: File, passphrase: string): Promise<Backup> {
  if (file.size > MAX_BACKUP_BYTES) throw new NotABackup();
  const sealed = new Uint8Array(await file.arrayBuffer());
  let plain: string;
  try {
    ({ plain } = await vault<{ plain: string }>({ op: 'open', sealed, passphrase }, [sealed.buffer]));
  } catch (error) {
    // crypto-core: Authentication is a wrong passphrase or a changed file; anything else is no backup.
    if (error instanceof Error && error.message === 'Authentication') throw new WrongPassphrase();
    throw new NotABackup();
  }
  let body: { format?: unknown; version?: unknown; links?: unknown; account?: unknown; origin?: unknown };
  try {
    body = JSON.parse(plain);
  } catch {
    throw new NotABackup();
  }
  if (!body || body.version !== VERSION || !Array.isArray(body.links)) throw new NotABackup();
  const legacyAndroid = body.format === undefined && body.origin === receiveOrigin;
  if (!legacyAndroid && body.format !== FORMAT) throw new NotABackup();
  if (body.origin !== undefined && body.origin !== receiveOrigin) throw new NotABackup();
  const links: Saved[] = [];
  for (const raw of body.links) {
    const item = legacyAndroid && raw && typeof raw === 'object'
      ? { id: raw.id, url: raw.link, token: '', expires: 0, name: 'Recovered link' }
      : raw;
    if (valid(item)) links.push(only({ ...item, token: item.token ?? '' }));
  }
  return {
    links,
    invalid: body.links.length - links.length,
    account: typeof body.account === 'string' && /^[a-z0-9._-]{3,32}$/i.test(body.account) ? body.account : null,
  };
}

function valid(item: unknown): item is Saved {
  if (!item || typeof item !== 'object') return false;
  const i = item as Record<string, unknown>;
  if (typeof i.id !== 'string' || !/^[\w-]{22}$/.test(i.id)) return false;
  if (i.token != null && (typeof i.token !== 'string' || !/^[!-~]{0,512}$/.test(i.token))) return false;
  if (typeof i.name !== 'string' || i.name.length > 1024) return false;
  if (typeof i.expires !== 'number' || !Number.isSafeInteger(i.expires) || i.expires < 0) return false;
  if (typeof i.url !== 'string') return false;
  try {
    const url = new URL(i.url);
    return url.origin === receiveOrigin && !url.username && !url.password && !url.search
      && url.pathname === `/t/${i.id}` && /^#[\w-]{43}$/.test(url.hash);
  } catch {
    return false;
  }
}

function only(item: Saved): Saved {
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  return {
    id: item.id,
    url: item.url,
    token: item.token,
    name: item.name || 'Recovered link',
    expires: item.expires,
    size: number(item.size),
    created: number(item.created),
    maxDownloads: number(item.maxDownloads),
    downloadsRemaining: number(item.downloadsRemaining),
    locked: typeof item.locked === 'boolean' ? item.locked : undefined,
  };
}
