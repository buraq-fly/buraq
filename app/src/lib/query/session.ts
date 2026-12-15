// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Who is signed in to the web app. `GET /v1/me` answers with the account, or 401 for nobody; both
// are a known session. Anything else (offline, a timeout, a server error) means the session is
// unknown, which is never shown as signed out.
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiClientError, getMe, type AccountProfile } from '../api';
import { forgetOtherAccounts, keys } from './keys';

/** The first check holds the loading screen, so it gets less time than later ones. */
const FIRST_CHECK_MS = 5_000;

export const sessionQuery = () =>
  queryOptions({
    queryKey: keys.session,
    queryFn: async ({ signal, client }): Promise<AccountProfile | null> => {
      const first = client.getQueryState(keys.session)?.dataUpdatedAt === 0;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(first ? FIRST_CHECK_MS : 10_000)]);
      try {
        return await getMe(deadline);
      } catch (error) {
        // Cancelled by the cache (unmount, sign-out): let the query library see its own abort.
        if (signal.aborted) throw error;
        if (error instanceof ApiClientError) throw error;
        throw new ApiClientError(0, 'network_error', 'Couldn’t reach Buraq. Check your connection and try again.');
      }
    },
    // Not retried: the page waits on this answer. A failed check is answered by the banner's
    // Try again, and by refetching when the browser comes back online or the tab is shown again.
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });

export interface Session {
  /** The signed-in account, or null for a guest or while the session is unknown. */
  profile: AccountProfile | null;
  /** The server has answered at least once, or the first check failed. Either way, show the page. */
  settled: boolean;
  /** The first check failed, so nobody knows yet whether someone is signed in. */
  unknown: boolean;
  /** Set when `unknown`: why. */
  error: unknown;
  checking: boolean;
  retry: () => void;
}

/** `enabled: false` on the receive site, which never asks who is signed in. */
export function useSession({ enabled = true }: { enabled?: boolean } = {}): Session {
  const query = useQuery({ ...sessionQuery(), enabled });
  const unknown = query.data === undefined && query.isError;
  return {
    profile: query.data ?? null,
    settled: !query.isPending,
    unknown,
    error: unknown ? query.error : null,
    checking: query.isFetching,
    retry: () => void query.refetch(),
  };
}

/**
 * Changes to the session that the page makes itself. Every change drops other accounts' cached
 * data, so a sign-out or switch never leaves the last person's inbox or billing in memory.
 */
export function useSessionActions() {
  const client = useQueryClient();
  /** Records who is signed in now (null after a sign-out). */
  const setProfile = useCallback(
    (profile: AccountProfile | null) => {
      client.setQueryData(keys.session, profile);
      void forgetOtherAccounts(client, profile?.account_id ?? null);
    },
    [client],
  );
  /** Asks the server again, for example after a passkey or plan change. Resolves with the answer. */
  const refresh = useCallback(async () => {
    const profile = await client.fetchQuery({ ...sessionQuery(), staleTime: 0 });
    void forgetOtherAccounts(client, profile?.account_id ?? null);
    return profile;
  }, [client]);
  /** Applies a change the page already knows about, without waiting for the server. */
  const patchProfile = useCallback(
    (change: (profile: AccountProfile) => AccountProfile) => {
      client.setQueryData<AccountProfile | null>(keys.session, (current) => (current ? change(current) : current));
    },
    [client],
  );
  return { setProfile, refresh, patchProfile };
}
