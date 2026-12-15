// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Every query key in the app, in one place, so a key is never typed twice and invalidation can
// address a whole branch: everything about one account, everything about one inbox.
// See guides/query-keys.md and guides/query-invalidation.md.
import type { QueryClient } from '@tanstack/react-query';

/**
 * Keys of data that belongs to whoever is signed in live under `['user', scope]`: the account id on
 * the web, the handle in the desktop window. Signing out or switching accounts drops the branch of
 * every other account, so nothing one person saw lingers in memory for the next.
 */
export const userKeys = (scope: string) => {
  const all = ['user', scope] as const;
  const inbox = [...all, 'inbox'] as const;
  return {
    all,
    transferOptions: [...all, 'transfer-options'] as const,
    billing: [...all, 'billing'] as const,
    passkeys: [...all, 'passkeys'] as const,
    inbox: {
      all: inbox,
      /** The opened deliveries the inbox screen shows. */
      list: [...inbox, 'list'] as const,
      /** Only the unread count, for the header badge. Cheaper than the list: nothing is opened. */
      unread: [...inbox, 'unread'] as const,
      people: [...inbox, 'people'] as const,
      devices: [...inbox, 'devices'] as const,
      verified: [...inbox, 'verified'] as const,
      verification: (handle: string) => [...inbox, 'verification', handle] as const,
    },
  };
};

export const keys = {
  /** The web app's session: who `GET /v1/me` says is signed in, or null. */
  session: ['session'] as const,
  /** What each plan offers. The same for everyone. */
  plans: ['plans'] as const,
  /** The payment provider's public settings, for checkouts that need no account. */
  paymentConfig: ['payment-config'] as const,
  /** Transfer options for a sender: an account scope, or '' for a guest. */
  transferOptions: (scope: string) => (scope ? userKeys(scope).transferOptions : ['guest', 'transfer-options'] as const),
  /** What the server says about a link this browser is uploading. */
  senderStatus: (id: string) => ['transfer', id, 'sender-status'] as const,
  /** Things only the desktop window has: this computer's account, links and settings. */
  desktop: {
    all: ['desktop'] as const,
    account: ['desktop', 'account'] as const,
    links: ['desktop', 'links'] as const,
    linkCount: ['desktop', 'links', 'count'] as const,
    linkDownloads: (id: string) => ['desktop', 'links', 'downloads', id] as const,
    update: ['desktop', 'update'] as const,
    uploadSpeed: ['desktop', 'upload-speed'] as const,
    downloadsFolder: ['desktop', 'downloads-folder'] as const,
    settings: {
      integration: ['desktop', 'settings', 'integration'] as const,
      autostart: ['desktop', 'settings', 'autostart'] as const,
      nearby: ['desktop', 'settings', 'nearby'] as const,
    },
  },
};

/**
 * Drops every account's data except `keep`'s (or everyone's, when `keep` is null). Queries still on
 * screen refetch under their new keys; in-flight ones are cancelled first so a late answer for the
 * old account cannot land after the switch.
 */
export async function forgetOtherAccounts(client: QueryClient, keep: string | null) {
  const filters = {
    queryKey: ['user'],
    predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey[1] !== keep,
  };
  await client.cancelQueries(filters);
  client.removeQueries(filters);
}
