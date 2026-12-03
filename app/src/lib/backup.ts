// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// A backup of this browser's active transfers, for a new computer or a cleared browser. It holds
// every link's key and the token that closes it, so it is always encrypted with a passphrase the
// person chooses, by crates/crypto-core's vault (Argon2id, then XChaCha20-Poly1305), the same Rust
// as every other Buraq client. All of it happens in this browser; nothing reaches the servers.

import { receiveOrigin } from './origins';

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
  const plain = JSON.stringify({ format: FORMAT, version: VERSION, links: items.map(only), account });
  const { sealed } = await vault<{ sealed: Uint8Array }>({ op: 'seal', plain, passphrase });
  return new Blob([sealed as BlobPart], { type: 'application/octet-stream' });
}

/** Opens a backup. Keeps only well-formed links to this Buraq, ended ones included. */
export async function unseal(file: File, passphrase: string): Promise<Backup> {
  if (file.size > 4_000_000) throw new NotABackup();
  const sealed = new Uint8Array(await file.arrayBuffer());
  let plain: string;
  try {
    ({ plain } = await vault<{ plain: string }>({ op: 'open', sealed, passphrase }, [sealed.buffer]));
  } catch (error) {
    // crypto-core: Authentication is a wrong passphrase or a changed file; anything else is no backup.
    if (error instanceof Error && error.message === 'Authentication') throw new WrongPassphrase();
    throw new NotABackup();
  }
  let body: { format?: unknown; version?: unknown; links?: unknown; account?: unknown };
  try {
    body = JSON.parse(plain);
  } catch {
    throw new NotABackup();
  }
  if (body.format !== FORMAT || body.version !== VERSION || !Array.isArray(body.links)) throw new NotABackup();
  return {
    links: body.links.filter(valid).map(only),
    account: typeof body.account === 'string' && /^[a-z0-9._-]{3,32}$/i.test(body.account) ? body.account : null,
  };
}

/** A link this Buraq made: an ID, its receiving address with the key, and a token. */
function valid(item: unknown): item is Saved {
  if (!item || typeof item !== 'object') return false;
  const i = item as Record<string, unknown>;
  if (typeof i.id !== 'string' || !/^[\w-]{22}$/.test(i.id)) return false;
  if (typeof i.token !== 'string' || !i.token || i.token.length > 512) return false;
  if (typeof i.name !== 'string' || i.name.length > 1024) return false;
  if (typeof i.expires !== 'number' || !Number.isFinite(i.expires)) return false;
  if (typeof i.url !== 'string') return false;
  try {
    const url = new URL(i.url);
    return url.origin === receiveOrigin && url.pathname === `/t/${i.id}` && /^#[\w-]{43}$/.test(url.hash);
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
    name: item.name,
    expires: item.expires,
    size: number(item.size),
    created: number(item.created),
    maxDownloads: number(item.maxDownloads),
    downloadsRemaining: number(item.downloadsRemaining),
  };
}

/** A file name with today's date, like buraq-links-2026-11-27.buraq */
export function backupName(): string {
  return `buraq-links-${new Date().toISOString().slice(0, 10)}.buraq`;
}
