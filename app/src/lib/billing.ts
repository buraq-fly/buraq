// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { request } from './api';

export type BillingPeriod = 'monthly' | 'yearly';
export const upgradePath = '/account/upgrade';
export const giftPath = '/gift';

export interface SentGift {
  id: number;
  recipient_handle: string;
  period: BillingPeriod;
  state: 'pending' | 'active' | 'ended' | 'canceled' | 'revoked';
  show_sender: boolean;
  note: string;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
}

export interface ReceivedGift {
  id: number;
  period: BillingPeriod;
  state: 'pending' | 'active';
  from_handle: string | null;
  note: string;
  starts_at: string | null;
  ends_at: string | null;
  acknowledged: boolean;
}

export interface BillingStatus {
  enabled: boolean;
  gifts_enabled?: boolean;
  environment: 'sandbox' | 'live' | null;
  client_token: string | null;
  can_manage: boolean;
  checkout: {
    transaction_id: string;
    period: BillingPeriod;
    state: 'checkout' | 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled';
    changes_at: string | null;
  } | null;
  gifts_sent?: SentGift[];
  gifts_received?: ReceivedGift[];
}

export interface GiftCheckResult {
  eligible: boolean;
  reason?: 'self' | 'not_found' | 'already_subscribed';
  handle?: string;
  stacks?: boolean;
}

export interface GiftCheckoutCreated {
  transaction_id: string;
  receipt_token: string;
  recipient_handle: string;
}

export interface GiftRefreshResult {
  state: 'checkout' | 'pending' | 'active' | 'ended' | 'canceled' | 'revoked';
  payment_pending: boolean;
  recipient_handle: string;
  period: BillingPeriod;
  starts_at: string | null;
  ends_at: string | null;
}

export function getPaymentConfig(signal?: AbortSignal) {
  return request<{ environment: 'sandbox' | 'live'; client_token: string; gifts_enabled?: boolean }>(
    '/v1/billing/config',
    {
      signal,
      credentials: 'omit',
    },
  );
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

export function checkGiftRecipient(
  handle: string,
  options: { signedIn: boolean; turnstile?: string; signal?: AbortSignal },
) {
  const headers: Record<string, string> = {};
  if (options.turnstile) headers['cf-turnstile-response'] = options.turnstile;
  return request<GiftCheckResult>('/v1/billing/gifts/check', {
    method: 'POST',
    credentials: options.signedIn ? 'include' : 'omit',
    headers,
    body: JSON.stringify({ handle }),
    signal: options.signal,
  });
}

export function startGiftBilling(
  payload: { handle: string; period: BillingPeriod; show_sender: boolean; note: string },
  options: { signedIn: boolean; turnstile?: string; signal?: AbortSignal },
) {
  const headers: Record<string, string> = {};
  if (options.turnstile) headers['cf-turnstile-response'] = options.turnstile;
  return request<GiftCheckoutCreated>('/v1/billing/gifts/checkout', {
    method: 'POST',
    credentials: options.signedIn ? 'include' : 'omit',
    headers,
    body: JSON.stringify(payload),
    signal: options.signal,
  });
}

export function refreshGiftBilling(
  transactionId: string,
  receiptToken: string | null,
  options: { signedIn: boolean; signal?: AbortSignal },
) {
  return request<GiftRefreshResult>('/v1/billing/gifts/refresh', {
    method: 'POST',
    credentials: options.signedIn ? 'include' : 'omit',
    body: JSON.stringify({
      transaction_id: transactionId,
      receipt_token: receiptToken || undefined,
    }),
    signal: options.signal,
  });
}

export function acknowledgeGift(giftId: number) {
  return request<void>(`/v1/billing/gifts/${giftId}/acknowledge`, { method: 'POST' });
}
