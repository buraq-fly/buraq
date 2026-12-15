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
    // IPC queries don't refetch on reconnect by default; this one should, to recover from offline.
    refetchOnReconnect: true,
  });

export const linkCountQuery = () =>
  queryOptions({ ...ipc, queryKey: keys.desktop.linkCount, queryFn: () => desktop.linkCount(), staleTime: 0 });

export const linksQuery = () =>
  queryOptions({ ...ipc, queryKey: keys.desktop.links, queryFn: () => desktop.links(), staleTime: 0 });

/** An update ready to install, or null. */
export const updateQuery = () =>
  queryOptions({
    ...ipc,
    queryKey: keys.desktop.update,
    queryFn: () => desktop.checkUpdate(),
    staleTime: 0,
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

/** People this account accepted, offered as recipients. Same entry as the inbox's people list. */
export const approvedHandlesQuery = (scope: string) =>
  queryOptions({
    ...ipc,
    queryKey: [...userKeys(scope).inbox.people, 'approved'] as const,
    queryFn: scope ? async () => (await desktop.inboxSettings()).approved.map((p) => p.handle) : skipToken,
  });

/** How many times a link was downloaded, and whether it still works. Null once it is closed. */
export const linkDownloadsQuery = (id: string) =>
  queryOptions({ ...ipc, queryKey: keys.desktop.linkDownloads(id), queryFn: () => desktop.linkDownloads(id), staleTime: 0 });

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
 */
export function useDesktopEvents() {
  const client = useQueryClient();
  useEffect(() => {
    const countLinks = () => void client.invalidateQueries({ queryKey: keys.desktop.links });
    const offs = [
      on.linksChanged(countLinks),
      // A new link, or one that ended, changes the count on the header and the Links list.
      on.job((event) => {
        if (event.type === 'link' || event.type === 'done' || event.type === 'failed') countLinks();
        // A finished upload is a new measurement of the connection.
        if (event.type === 'done') void client.invalidateQueries({ queryKey: keys.desktop.uploadSpeed });
      }),
      on.linkClosed(countLinks),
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
  client.setQueryData(keys.desktop.account, account);
  void forgetOtherAccounts(client, account?.username ?? null);
}
