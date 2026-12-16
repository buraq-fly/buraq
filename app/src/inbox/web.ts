// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The inbox for the web app: the device key lives in this browser's IndexedDB and every
// delivery is opened in the crypto worker. Links open on the separate receiving site.
import type { AccountProfile } from '../lib/api';
import { ApiClientError, request } from '../lib/api';
import { CryptoStream } from '../lib/crypto';
import { deviceStore } from '../lib/inbox-store';
import {
  clearDevice,
  ensureDevice,
  itemLink,
  listInbox,
  mutate,
  openItem,
  pathId,
  registeredDevice,
  watchInbox,
  type DeviceInfo,
  type OpenItem,
  type Settings,
} from '../lib/inbox';
import * as verification from '../lib/verify';
import { InboxSetupRequired, type Arrival, type InboxSource, type Trust } from './model';

export async function webInboxPeople(signal?: AbortSignal) {
  const settings = await request<Settings>('/v1/inbox/settings', { signal });
  return {
    policy: settings.policy,
    approved: settings.approved.map((p) => p.handle),
    blocked: settings.blocked.map((p) => p.handle),
  };
}

export function webSource(profile: AccountProfile): InboxSource {
  // Opening a delivery is a little crypto work, so each one is opened once per envelope.
  let opened = new Map<string, { key: string; detail: OpenItem | null }>();
  const handle = encodeURIComponent;
  return {
    account: profile.account_id,
    async setup() { await ensureDevice(profile); },
    async list(signal) {
      const device = await registeredDevice(profile);
      if (!device) throw new InboxSetupRequired();
      const reply = await listInbox(device, signal).catch((error: unknown) => {
        if (error instanceof ApiClientError && error.status === 404) throw new InboxSetupRequired();
        throw error;
      });
      const next = new Map<string, { key: string; detail: OpenItem | null }>();
      // Pins that cannot be read show as an error, never as everyone unverified.
      const pins = await verification.pins(profile);
      const anyPins = Object.keys(pins).length > 0;
      let crypto: CryptoStream | undefined;
      const items: Arrival[] = [];
      try {
        for (const item of reply.items) {
          signal?.throwIfAborted();
          // Everything the opened result depends on, so a changed field is opened again.
          const key = JSON.stringify([
            item.ciphertext ?? '',
            item.envelope,
            item.transfer_id,
            item.sender_account_id,
            item.sender_device_key ?? '',
          ]);
          let detail = opened.get(item.delivery_id)?.key === key ? opened.get(item.delivery_id)!.detail : undefined;
          if (detail === undefined && item.ciphertext) {
            try {
              crypto ??= new CryptoStream();
              detail = await openItem(device, item, crypto);
            } catch {
              detail = null;
            }
          }
          next.set(item.delivery_id, { key, detail: detail ?? null });
          let trust: Trust = 'unverified';
          if (anyPins) {
            try {
              crypto ??= new CryptoStream();
              trust = await crypto.call<Trust>('inboxDeliveryTrust', {
                pins,
                senderId: item.sender_account_id,
                senderHandle: item.sender_handle,
                senderKey: item.sender_device_key,
                confirmed: !!detail?.sender_confirmed,
              });
            } catch {
              // One odd delivery must not hide the rest; if either the sender account or handle
              // is pinned, never downgrade it to merely unverified.
              const senderHandle = item.sender_handle.toLowerCase();
              const matched =
                Boolean(pins[item.sender_account_id]) ||
                Object.values(pins).some((p) => p.handle.toLowerCase() === senderHandle);
              trust = matched ? 'unconfirmed' : 'unverified';
            }
          }
          const senderKey = item.sender_device_key;
          const ownAccount = item.sender_account_id === device.accountId;
          const confirmedOwn = ownAccount && !!detail?.sender_confirmed && !!senderKey;
          const fromHere = confirmedOwn && senderKey === device.public_key;
          const fromOwnDevice = fromHere || (
            confirmedOwn && (pins[device.accountId]?.keys.includes(senderKey) ?? false)
          );
          items.push({
            id: item.delivery_id,
            transferId: item.transfer_id,
            sender: !fromOwnDevice && (ownAccount || item.is_self) ? '' : item.sender_handle,
            self: fromOwnDevice,
            fromHere,
            request: item.state === 'request',
            unread: item.read_unix === null,
            created: item.created_unix,
            expires: item.expires_unix,
            downloadsLeft: Math.max(0, item.max_downloads - item.download_count),
            maxDownloads: item.max_downloads,
            name: detail?.filename ?? null,
            size: detail?.metadata?.total_plaintext_size ?? null,
            seal: !item.ciphertext ? 'elsewhere' : !detail ? 'invalid' : detail.passphrase_required ? 'locked' : 'ready',
            link: detail ? itemLink(item, detail) : null,
            trust,
          });
        }
      } finally {
        crypto?.close();
      }
      signal?.throwIfAborted();
      opened = next;
      return {
        items,
        unread: reply.unread_count,
        requests: reply.requests_count,
        newDevices: reply.unacknowledged_devices,
      };
    },
    watch: (changed) => watchInbox(changed),
    read: (id) => mutate(`/v1/inbox/${pathId(id)}/read`),
    accept: (id) => mutate(`/v1/inbox/${pathId(id)}/accept`),
    dismiss: (id) => mutate(`/v1/inbox/${pathId(id)}`, 'DELETE'),
    block: (who) => mutate('/v1/inbox/blocks', 'POST', { handle: who }),
    unblock: (who) => mutate(`/v1/inbox/blocks/${handle(who)}`, 'DELETE'),
    forget: (who) => mutate(`/v1/inbox/approved/${handle(who)}`, 'DELETE'),
    people: webInboxPeople,
    setPolicy: (policy) => mutate('/v1/inbox/settings', 'PUT', { policy }),
    async devices(signal) {
      const [listed, here] = await Promise.all([
        request<{ devices: DeviceInfo[] }>('/v1/inbox/devices', { signal }),
        deviceStore(profile.account_id).catch(() => undefined),
      ]);
      return listed.devices.map((d) => ({
        id: d.device_id,
        label: d.label,
        fingerprint: d.fingerprint,
        kind: d.client_kind,
        created: d.created_unix,
        lastSeen: d.last_seen_unix,
        unacknowledged: d.unacknowledged,
        current: here?.deviceId === d.device_id,
      }));
    },
    async revoke(id) {
      const here = await deviceStore(profile.account_id).catch(() => undefined);
      if (here?.deviceId === id) await clearDevice(profile.account_id);
      else await mutate(`/v1/inbox/devices/${pathId(id)}`, 'DELETE');
    },
    recognize: () => mutate('/v1/inbox/devices/acknowledge', 'POST'),
    open(arrival) {
      if (arrival.link) window.open(arrival.link, '_blank', 'noopener');
    },
    report(arrival) {
      if (arrival.link) window.open(arrival.link.replace('#', '?report=1#'), '_blank', 'noopener');
    },
    copy: (text) => navigator.clipboard.writeText(text),
    async verify(who, signal) {
      const { keys: _keys, ...shown } = await verification.prepare(profile, who, signal);
      return shown;
    },
    confirmVerified: (shown) => verification.confirm(profile, shown),
    unverify: (accountId) => verification.forget(profile, accountId),
    verified: () => verification.list(profile),
  };
}
