// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Verified contacts for the web app. The numbers and every decision come from the shared Rust
// code in the crypto worker; this file fetches keys and keeps pins in the browser.
import type { AccountProfile } from './api';
import { request } from './api';
import { CryptoStream } from './crypto';
import { deviceStore, ownerStore, pinStore, type Pin, type Pins } from './inbox-store';
import type { Verification, VerifiedContact } from '../inbox/model';

interface ContactKeys {
  handle: string;
  account_id: string;
  devices: { device_id: string; public_key: string; label: string; client_kind: string; created_unix: number }[];
}

const keysOf = (handle: string, signal?: AbortSignal) =>
  request<ContactKeys>('/v1/inbox/keys', { method: 'POST', body: JSON.stringify({ handle }), signal });

/**
 * Everyone verified in this browser by the signed-in account. A store that cannot be read is an
 * error, never an empty list: carrying on as if nobody were verified would skip their checks.
 */
export async function pins(me: AccountProfile): Promise<Pins> {
  return (await pinStore(me.account_id)) ?? {};
}

/** Fails when contacts were verified here under this handle for another account. */
async function checkOwner(me: AccountProfile) {
  const key = me.username.toLowerCase();
  const owners = (await ownerStore()) ?? {};
  const owner = owners[key];
  if (owner && owner !== me.account_id) {
    throw new Error(
      `The service now names a different account for @${me.username} than when you verified contacts in this browser. Nothing was sent.`,
    );
  }
  if (!owner) {
    const existing = await pinStore(me.account_id);
    const hasPins = existing && Object.keys(existing).length > 0;
    const hasDevice = Boolean(await deviceStore(me.account_id));
    if (hasPins || hasDevice) {
      await ownerStore({ ...owners, [key]: me.account_id });
    }
  }
}

/** {@link pins} for sending, once the service's account for this handle is the one verified under. */
export async function deliveryPins(me: AccountProfile): Promise<Pins> {
  await checkOwner(me);
  return pins(me);
}

/** A verification with the keys it was computed from, which only this module reads. */
type Prepared = Verification & { keys: string[] };

export async function prepare(me: AccountProfile, handle: string, signal?: AbortSignal): Promise<Prepared> {
  const wanted = (handle === 'self' ? me.username : handle.trim().replace(/^@/, '')).toLowerCase();
  const verified = await deliveryPins(me);
  const theirs = await keysOf(wanted, signal);
  if (theirs.handle.toLowerCase() !== wanted) throw new Error(`The service answered for @${theirs.handle} instead of @${wanted}.`);
  const own = theirs.account_id === me.account_id;
  if (own !== (wanted === me.username.toLowerCase())) throw new Error(`The service gave a different account for @${theirs.handle}.`);
  const mine = own ? theirs : await keysOf(me.username, signal);
  if (mine.account_id !== me.account_id || mine.handle.toLowerCase() !== me.username.toLowerCase()) {
    throw new Error('The service gave a different account for you.');
  }
  // A number that leaves out this browser's own key would not describe what senders seal to.
  const here = await deviceStore(me.account_id);
  if (here?.deviceId && !mine.devices.some((d) => d.public_key === here.public_key)) {
    throw new Error('This browser’s inbox key is missing from your devices. Open your inbox here to add it again, then verify.');
  }
  signal?.throwIfAborted();
  const pin = verified[theirs.account_id];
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
    const all = await deliveryPins(me);
    const pin: Pin = { handle: fresh.handle, keys: fresh.keys, verified_unix: Math.floor(Date.now() / 1000) };
    await ownerStore({ ...(await ownerStore()), [me.username.toLowerCase()]: me.account_id });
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
