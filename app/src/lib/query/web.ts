// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Queries only the web app makes. The desktop window asks its native side instead (desktop/queries).
import { queryOptions, skipToken } from '@tanstack/react-query';
import { ApiClientError, getTransferOptions, listPasskeys, request, type AccountProfile } from '../api';
import { getBilling, getPaymentConfig } from '../billing';
import { listInbox, registeredDevice } from '../inbox';
import { keys, userKeys } from './keys';

/** `signal` plus a deadline, with the deadline reported as the network error it amounts to. */
async function within<T>(ms: number, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await run(AbortSignal.any([signal, AbortSignal.timeout(ms)]));
  } catch (error) {
    if (signal.aborted || error instanceof ApiClientError) throw error;
    throw new ApiClientError(0, 'network_error', 'Couldn’t reach Buraq. Check your connection and try again.');
  }
}

/** Link limits for this sender. Guests and each account have their own entry. */
export const transferOptionsQuery = (accountId: string) =>
  queryOptions({
    queryKey: keys.transferOptions(accountId),
    // The send page waits on these, so they get a deadline rather than hanging on a bad network.
    queryFn: ({ signal }) => within(8_000, signal, (deadline) => getTransferOptions(!!accountId, deadline)),
    // The send page waits on this answer, so a failure is shown at once with Retry, as before,
    // rather than held behind retries. Dropped connections are already retried by `request`.
    retry: false,
    // Shared by the screens that mount together; the send page asks again each time it is shown.
    staleTime: 60_000,
  });

/**
 * The header's unread count. Unlike the inbox screen this opens nothing, so it is cheap to keep
 * fresh. Null when this browser holds no inbox key yet.
 */
export const inboxUnreadQuery = (profile: AccountProfile | null) =>
  queryOptions({
    queryKey: userKeys(profile?.account_id ?? '').inbox.unread,
    queryFn: profile
      ? async (): Promise<number | null> => {
          const device = await registeredDevice(profile);
          if (!device) return null;
          return (await listInbox(device)).unread_count;
        }
      : skipToken,
    staleTime: 0,
  });

/** People this account accepted. The send page offers them; inbox settings lists them. */
export const approvedHandlesQuery = (accountId: string) =>
  queryOptions({
    queryKey: [...userKeys(accountId).inbox.people, 'approved'] as const,
    queryFn: async () =>
      (await request<{ approved: { handle: string }[] }>('/v1/inbox/settings')).approved.map((p) => p.handle),
  });

export const passkeysQuery = (accountId: string) =>
  queryOptions({ queryKey: userKeys(accountId).passkeys, queryFn: () => listPasskeys() });

export const billingQuery = (accountId: string) =>
  queryOptions({
    queryKey: userKeys(accountId).billing,
    queryFn: ({ signal }) => getBilling(signal),
    // Read again on every visit, as before: a card fixed through a payment link or the billing
    // portal must not leave "Payment attention needed" on screen. Screens mounted together share it.
    staleTime: 0,
  });

/** The payment provider's public settings. Fixed for the life of the page. */
export const paymentConfigQuery = () =>
  queryOptions({
    queryKey: keys.paymentConfig,
    queryFn: ({ signal }) => within(20_000, signal, (deadline) => getPaymentConfig(deadline)),
    staleTime: Infinity,
  });
