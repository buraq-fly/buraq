// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The desktop window's server state. Everything here comes over IPC from the native side, which
// talks to the API itself and already retries where it makes sense. So these queries run whatever
// the browser thinks of the network ('always'), and are never retried by the cache.
import { queryOptions, skipToken, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { forgetOtherAccounts, keys, userKeys } from '../lib/query/keys';
import { desktop, on, type Account } from './api';

/** Shared by every desktop query. See guides/network-mode.md, "Network Mode: always". */
const ipc = { networkMode: 'always', retry: false } as const;
/**
 * What the window refreshed whenever it was focused before React Query: the account, the link
 * count, the update check, the Links list and a live link's downloads. Nothing else refetches on
 * focus, so switching windows costs the backend no more than it did.
 */
const onFocus = { refetchOnWindowFocus: true } as const;

/**
 * This computer's account: null when signed out. A failure (offline, the API down) is an error,
 * never null: someone whose session is saved is still signed in, the window just can't say more.
 * A failed refresh keeps the account it had.
 */
export const accountQuery = () =>
  queryOptions({
    ...ipc,
    queryKey: keys.desktop.account,
    queryFn: () => desktop.account(),
    staleTime: 0,
    ...onFocus,
    // IPC queries don't refetch on reconnect by default; this one should, to recover from offline.
    refetchOnReconnect: true,
  });

export const linkCountQuery = () =>
  queryOptions({ ...ipc, ...onFocus, queryKey: keys.desktop.linkCount, queryFn: () => desktop.linkCount(), staleTime: 0 });

export const linksQuery = () =>
  queryOptions({ ...ipc, ...onFocus, queryKey: keys.desktop.links, queryFn: () => desktop.links(), staleTime: 0 });

/** An update ready to install, or null. */
export const updateQuery = () =>
  queryOptions({
    ...ipc,
    queryKey: keys.desktop.update,
    queryFn: () => desktop.checkUpdate(),
    staleTime: 0,
    ...onFocus,
    refetchOnReconnect: true,
  });

/** Link limits for this computer's account, or a guest's when `scope` is ''. */
export const transferOptionsQuery = (scope: string) =>
  queryOptions({
    ...ipc,
    queryKey: [...keys.transferOptions(scope), 'desktop'] as const,
    queryFn: () => desktop.transferOptions(!!scope),
    staleTime: 60_000,
  });

/**
 * People this account accepted, offered as recipients. Read once per account, as before; the inbox
 * refreshes it after something that can change who is accepted (an action or a settings change).
 */
export const approvedHandlesQuery = (scope: string) =>
  queryOptions({
    ...ipc,
    staleTime: Infinity,
    queryKey: [...userKeys(scope).inbox.people, 'approved'] as const,
    queryFn: scope ? async () => (await desktop.inboxSettings()).approved.map((p) => p.handle) : skipToken,
  });

/**
 * How many times a link was downloaded, and whether it still works. Null once it is closed.
 * Polled while a link is live (SendPane), also while the window sits unfocused behind another app,
 * as it was before: someone who sent a link and switched to paste it still sees downloads arrive.
 */
export const linkDownloadsQuery = (id: string) =>
  queryOptions({
    ...ipc,
    ...onFocus,
    queryKey: keys.desktop.linkDownloads(id),
    queryFn: () => desktop.linkDownloads(id),
    staleTime: 0,
    refetchIntervalInBackground: true,
  });

export const uploadSpeedQuery = () =>
  queryOptions({ ...ipc, queryKey: keys.desktop.uploadSpeed, queryFn: () => desktop.uploadSpeed(), staleTime: Infinity });

export const downloadsFolderQuery = () =>
  queryOptions({
    ...ipc,
    queryKey: keys.desktop.downloadsFolder,
    queryFn: () => desktop.downloadsFolder(),
    staleTime: Infinity,
  });

/** Settings for this computer. They change only from this window, so they are never refetched. */
export const settingsQueries = {
  integration: () =>
    queryOptions({ ...ipc, queryKey: keys.desktop.settings.integration, queryFn: () => desktop.integration(), staleTime: Infinity }),
  autostart: () =>
    queryOptions({ ...ipc, queryKey: keys.desktop.settings.autostart, queryFn: () => desktop.autostartSetting(), staleTime: Infinity }),
  nearby: () =>
    queryOptions({ ...ipc, queryKey: keys.desktop.settings.nearby, queryFn: () => desktop.nearbySetting(), staleTime: Infinity }),
};

/**
 * Native events that change server state, turned into cache updates. Mounted once, by the window.
 * Focus refetching is the query client's job (refetchOnWindowFocus plus followWindowFocus).
 * Each event refreshes exactly what it refreshed before, by exact key, so a live link's download
 * count (a server call) is not refetched on every unrelated event.
 */
export function useDesktopEvents() {
  const client = useQueryClient();
  useEffect(() => {
    const countLinks = () => void client.invalidateQueries({ queryKey: keys.desktop.linkCount, exact: true });
    // The Links list refetches only while it is shown (its query is disabled otherwise).
    const listLinks = () => {
      countLinks();
      void client.invalidateQueries({ queryKey: keys.desktop.links, exact: true });
    };
    const offs = [
      on.linksChanged(listLinks),
      // A new link, or one that ended, changes the count on the header.
      on.job((event) => {
        if (event.type === 'link' || event.type === 'done' || event.type === 'failed') countLinks();
        // A finished upload is a new measurement of the connection.
        if (event.type === 'done') void client.invalidateQueries({ queryKey: keys.desktop.uploadSpeed });
      }),
      on.linkClosed(listLinks),
      on.account((event) => {
        if (event.type === 'signedIn') setAccount(client, event.account);
      }),
    ];
    return () => {
      for (const off of offs) void off.then((stop) => stop()).catch(() => {});
    };
  }, [client]);
}

/**
 * Records who is signed in on this computer and drops what belonged to anyone else, so a sign-out
 * or a different account never sees the last one's inbox, people or limits.
 */
export function setAccount(client: QueryClient, account: Account | null) {
  // A focus refresh already in flight was asked before this change and must not undo it.
  void client.cancelQueries({ queryKey: keys.desktop.account, exact: true });
  client.setQueryData(keys.desktop.account, account);
  void forgetOtherAccounts(client, account?.username ?? null);
}
