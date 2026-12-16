// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The inbox for the desktop window. The native side holds the device key, opens deliveries
// and talks to the API; this only shows what it reports.
import { desktop, on } from './api';
import { InboxSetupRequired, type InboxSource, type Policy } from '../inbox/model';

export async function desktopInboxPeople() {
  const settings = await desktop.inboxSettings();
  return {
    policy: settings.policy as Policy,
    approved: settings.approved.map((p) => p.handle),
    blocked: settings.blocked.map((p) => p.handle),
  };
}

export function desktopSource(account: string, onReceive: (link: string) => void): InboxSource {
  return {
    account,
    async setup(notice) {
      const stop = await on.inboxApproval(({ code, deviceUrl }) => {
        notice({ code, url: deviceUrl });
      });
      try {
        await desktop.inboxEnroll();
      } finally {
        stop();
      }
    },
    cancelSetup: () => desktop.inboxCancelEnroll(),
    async list() {
      const reply = await desktop.inboxList();
      if ('setupRequired' in reply) throw new InboxSetupRequired();
      return {
        unread: reply.unread,
        requests: reply.requests,
        newDevices: reply.newDevices,
        items: reply.items.map((row) => ({
          id: row.id,
          transferId: row.transferId,
          sender: row.sender,
          self: !!row.self,
          fromHere: !!row.fromHere,
          request: row.request,
          unread: row.unread,
          created: row.created ?? 0,
          expires: row.expires,
          downloadsLeft: row.downloadsLeft ?? 1,
          maxDownloads: row.maxDownloads ?? 1,
          name: row.name,
          size: row.size,
          seal: row.elsewhere ? 'elsewhere' : row.invalid ? 'invalid' : row.locked ? 'locked' : row.link ? 'ready' : 'elsewhere',
          link: row.link,
          trust: row.senderTrust ?? 'unverified',
        })),
      };
    },
    watch(changed) {
      const off = on.inboxChanged(changed);
      return () => void off.then((stop) => stop()).catch(() => {});
    },
    read: (id) => desktop.inboxRead(id),
    accept: (id) => desktop.inboxAccept(id),
    dismiss: (id) => desktop.inboxDismiss(id),
    block: (handle) => desktop.inboxBlock(handle),
    unblock: (handle) => desktop.inboxUnblock(handle),
    forget: (handle) => desktop.inboxRemoveApproved(handle),
    people: desktopInboxPeople,
    setPolicy: (policy) => desktop.inboxPolicy(policy),
    async devices() {
      const reply = await desktop.inboxDevices();
      return reply.devices.map((d) => ({
        id: d.device_id,
        label: d.label,
        fingerprint: d.fingerprint,
        kind: d.client_kind,
        created: d.created_unix,
        lastSeen: d.last_seen_unix,
        unacknowledged: d.unacknowledged,
        current: d.device_id === reply.current,
      }));
    },
    revoke: (id) => desktop.inboxRevoke(id),
    recognize: () => desktop.inboxAck(),
    open(arrival) {
      if (arrival.link) onReceive(arrival.link);
    },
    report(arrival) {
      if (arrival.link) void desktop.openUrl(arrival.link.replace('#', '?report=1#'));
    },
    copy: (text) => desktop.copy(text),
    visible: (shown) => void desktop.inboxVisible(shown),
    async verify(handle) {
      const v = await desktop.verifyPrepare(handle);
      return {
        handle: v.handle,
        myHandle: v.my_handle,
        accountId: v.account_id,
        own: v.own,
        safetyNumber: v.safety_number,
        devices: v.devices.map((d) => ({ id: d.device_id, label: d.label, kind: d.client_kind, created: d.created_unix })),
        myDevices: v.my_devices.length,
        verifiedAt: v.pinned?.verified_unix ?? null,
        added: v.added.length,
        removed: v.removed.length,
      };
    },
    async confirmVerified(v) {
      await desktop.verifyConfirm(v.own ? 'self' : v.handle, v.safetyNumber);
    },
    async unverify(accountId) {
      await desktop.verifyForget(accountId);
    },
    async verified() {
      const pins = await desktop.verifyList();
      return Object.entries(pins)
        .map(([accountId, pin]) => ({ accountId, handle: pin.handle, devices: pin.keys.length, since: pin.verified_unix }))
        .sort((a, b) => a.handle.localeCompare(b.handle));
    },
  };
}
