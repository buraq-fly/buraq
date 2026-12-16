// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions } from '@tanstack/react-query';
import { getBilling, getPaymentConfig } from './billing';
import { accountQueries } from './query';

export const billingQuery = (account: string | undefined) => queryOptions({
  queryKey: [...accountQueries, account, 'billing'],
  queryFn: ({ signal }) => getBilling(signal),
  staleTime: 15_000,
});

export const paymentConfigQuery = queryOptions({
  queryKey: ['billing', 'public-config'],
  queryFn: ({ signal }) => getPaymentConfig(AbortSignal.any([signal, AbortSignal.timeout(20_000)])),
  staleTime: 60_000,
});
