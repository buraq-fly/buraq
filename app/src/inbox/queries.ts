// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { accountQueries } from '../lib/query';
import type { InboxSource } from './model';

export const inboxKey = (account: string | undefined) => [...accountQueries, account, 'inbox'] as const;
const liveKey = (account: string | undefined) => [...inboxKey(account), 'live'] as const;
export const inboxCountKey = (account: string | undefined) => [...liveKey(account), 'count'] as const;

export function inboxPeople(account: string | undefined, read: InboxSource['people']) {
  return queryOptions({
    queryKey: [...inboxKey(account), 'people'],
    queryFn: (context) => read(context.signal),
    staleTime: 30_000,
  });
}

export function inboxArrivals(source: Pick<InboxSource, 'account' | 'list'>) {
  return queryOptions({
    queryKey: [...liveKey(source.account), 'arrivals'],
    queryFn: (context) => source.list(context.signal),
    gcTime: 0,
  });
}

/** Keep one subscription per session, not one per screen watching the inbox. */
export function subscribeInbox(client: QueryClient, source: Pick<InboxSource, 'account' | 'watch'>) {
  const filter = { queryKey: liveKey(source.account) };
  // If an event arrives during the first load, that load may still describe the old state.
  // Let it settle and run one trailing read instead of losing the event or restarting it.
  let active = true;
  let running = false;
  let again = false;
  const refresh = async () => {
    if (!active) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const inFlight = client.isFetching(filter) > 0;
        await client.invalidateQueries(filter, { cancelRefetch: false });
        if (active && inFlight && !again) await client.invalidateQueries(filter);
      } while (active && again);
    } finally {
      running = false;
    }
  };
  const stop = source.watch((unread) => {
    if (!active) return;
    if (unread !== undefined) client.setQueryData(inboxCountKey(source.account), unread);
    void refresh();
  });
  return () => {
    active = false;
    stop();
  };
}

export function useInboxEvents(source: InboxSource | null) {
  const client = useQueryClient();
  useEffect(() => source ? subscribeInbox(client, source) : undefined, [client, source]);
}
