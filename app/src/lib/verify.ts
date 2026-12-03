// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Verified contacts for the web app. The numbers and every decision come from the shared Rust
// code in the crypto worker; this file fetches keys and keeps pins in the browser.
import type { AccountProfile } from './api';
import { request } from './api';
import { CryptoStream } from './crypto';
import { pinStore, type Pin, type Pins } from './inbox-store';
import type { Verification, VerifiedContact } from '../inbox/model';

interface ContactKeys {
  handle: string;
  account_id: string;
  devices: { device_id: string; public_key: string; label: string; client_kind: string; created_unix: number }[];
}

const keysOf = (handle: string) =>
  request<ContactKeys>('/v1/inbox/keys', { method: 'POST', body: JSON.stringify({ handle }) });

export async function pins(me: AccountProfile): Promise<Pins> {
  return (await pinStore(me.account_id).catch(() => undefined)) ?? {};
}

/** A verification with the keys it was computed from, which only this module reads. */
type Prepared = Verification & { keys: string[] };

export async function prepare(me: AccountProfile, handle: string): Promise<Prepared> {
  const wanted = handle === 'self' ? me.username : handle.trim().replace(/^@/, '');
  const theirs = await keysOf(wanted);
  const own = theirs.account_id === me.account_id;
  const mine = own ? theirs : await keysOf(me.username);
  const pin = (await pins(me))[theirs.account_id];
  const current = theirs.devices.map((d) => d.public_key);
  const crypto = new CryptoStream();
  try {
    const safetyNumber = await crypto.call<string>('inboxSafetyNumber', {
      me: me.account_id,
      myKeys: mine.devices.map((d) => d.public_key),
      them: theirs.account_id,
      theirKeys: current,
    });
    const changes = pin
      ? await crypto.call<{ added: string[]; removed: string[] }>('inboxPinChanges', { pinned: pin.keys, current })
      : { added: [], removed: [] };
    return {
      handle: theirs.handle,
      myHandle: me.username,
      accountId: theirs.account_id,
      own,
      safetyNumber,
      devices: theirs.devices.map((d) => ({ id: d.device_id, label: d.label, kind: d.client_kind, created: d.created_unix })),
      myDevices: mine.devices.length,
      verifiedAt: pin?.verified_unix ?? null,
      added: changes.added.length,
      removed: changes.removed.length,
      keys: current,
    };
  } finally {
    crypto.close();
  }
}

export async function confirm(me: AccountProfile, shown: Verification) {
  // Recompute, so a key list that changed while people compared is never pinned.
  const fresh = await prepare(me, shown.own ? 'self' : shown.handle);
  if (fresh.safetyNumber !== shown.safetyNumber) {
    throw new Error('Their devices changed while you were comparing. Compare the new number.');
  }
  await navigator.locks.request('buraq-inbox-verified', async () => {
    const all = await pins(me);
    const pin: Pin = { handle: fresh.handle, keys: fresh.keys, verified_unix: Math.floor(Date.now() / 1000) };
    await pinStore(me.account_id, { ...all, [fresh.accountId]: pin });
  });
}

export async function forget(me: AccountProfile, accountId: string): Promise<void> {
  await navigator.locks.request('buraq-inbox-verified', async () => {
    const all = await pins(me);
    delete all[accountId];
    await pinStore(me.account_id, all);
  });
}

export async function list(me: AccountProfile): Promise<VerifiedContact[]> {
  return Object.entries(await pins(me))
    .map(([accountId, pin]) => ({ accountId, handle: pin.handle, devices: pin.keys.length, since: pin.verified_unix }))
    .sort((a, b) => a.handle.localeCompare(b.handle));
}
