// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The inbox's server state, shared by the web app and the desktop window. Every query is keyed by
// the source's scope, so a sign-out or account switch never shows one person's inbox to another.
import { queryOptions, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { userKeys } from '../lib/query/keys';
import { shouldRetry } from '../lib/query/client';
import { InboxSetupRequired, type InboxSource, type Snapshot } from './model';

export const inboxKeys = (source: Pick<InboxSource, 'scope'>) => userKeys(source.scope).inbox;

/** Setting up is something the person does; asking again will not change the answer. */
const retryUnlessSetup = (failureCount: number, error: unknown) =>
  !(error instanceof InboxSetupRequired) && shouldRetry(failureCount, error);

export const arrivalsQuery = (source: InboxSource) =>
  queryOptions({
    queryKey: inboxKeys(source).list,
    queryFn: () => source.list(),
    retry: retryUnlessSetup,
    // Refetched on every visit, but a visit shows the list it had at once. Changes arrive through
    // the inbox's own event stream (`useInboxWatch`), so focusing the window adds nothing.
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

export const peopleQuery = (source: InboxSource) =>
  queryOptions({ queryKey: inboxKeys(source).people, queryFn: () => source.people() });

export const devicesQuery = (source: InboxSource) =>
  queryOptions({ queryKey: inboxKeys(source).devices, queryFn: () => source.devices() });

export const verifiedQuery = (source: InboxSource) =>
  queryOptions({
    queryKey: inboxKeys(source).verified,
    // Kept on this device; a failure to read the pins should not hide the rest of the page.
    queryFn: () => source.verified().catch(() => []),
    retry: false,
  });

/** A safety number is worked out fresh each time the sheet opens and forgotten when it closes. */
export const verificationQuery = (source: InboxSource, handle: string) =>
  queryOptions({
    queryKey: inboxKeys(source).verification(handle),
    queryFn: () => source.verify(handle),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/**
 * Marks everything about this inbox stale and refetches what is on screen. A safety number being
 * compared is left alone: it must not change under the person reading it out.
 */
export const refreshInbox = (client: QueryClient, source: Pick<InboxSource, 'scope'>) =>
  client.invalidateQueries({
    queryKey: inboxKeys(source).all,
    predicate: (query) => query.queryKey[3] !== 'verification',
  });

/** Applies a change to the cached arrivals, if there are any. */
export const updateArrivals = (client: QueryClient, source: InboxSource, change: (snap: Snapshot) => Snapshot) =>
  client.setQueryData<Snapshot>(inboxKeys(source).list, (snap) => (snap ? change(snap) : snap));

/** Follows the inbox's event stream while mounted: something arrived or changed elsewhere. */
export function useInboxWatch(source: InboxSource) {
  const client = useQueryClient();
  useEffect(() => source.watch(() => void refreshInbox(client, source)), [client, source]);
}
