// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { request } from './api';

export type BillingPeriod = 'monthly' | 'yearly';
export const upgradePath = '/account/upgrade';

export interface BillingStatus {
  enabled: boolean;
  environment: 'sandbox' | 'live' | null;
  client_token: string | null;
  can_manage: boolean;
  checkout: {
    transaction_id: string;
    period: BillingPeriod;
    state: 'checkout' | 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled';
    changes_at: string | null;
  } | null;
}

export function getPaymentConfig(signal?: AbortSignal) {
  return request<{ environment: 'sandbox' | 'live'; client_token: string }>('/v1/billing/config', {
    signal,
    credentials: 'omit',
  });
}

export function getBilling(signal?: AbortSignal) {
  return request<BillingStatus>('/v1/billing', { signal });
}

export function startBilling(period: BillingPeriod, signal: AbortSignal) {
  return request<{ transaction_id: string | null }>('/v1/billing/checkout', {
    method: 'POST',
    body: JSON.stringify({ period }),
    signal,
  });
}

export function refreshBilling(signal: AbortSignal) {
  return request<BillingStatus & { payment_pending: boolean }>('/v1/billing/refresh', { method: 'POST', signal });
}

export function billingPortal(signal: AbortSignal) {
  return request<{ url: string }>('/v1/billing/portal', { method: 'POST', signal });
}
