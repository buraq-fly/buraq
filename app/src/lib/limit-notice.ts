// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { ApiClientError } from './api';

export interface LimitNotice {
  title: string;
  detail: string;
  comparePlans?: boolean;
}

export function sendSizeLimit(max: string): LimitNotice {
  return {
    title: 'This transfer is too large',
    detail: `Your current limit is ${max} per transfer. Remove some files or send them in smaller batches.`,
    comparePlans: true,
  };
}

export function limitNotice(error: unknown, action: 'send' | 'receive' | 'account' | 'manage'): LimitNotice | null {
  if (!(error instanceof ApiClientError)) return null;
  const send = action === 'send';
  const seconds = error.retryAfter ?? 0;
  const unit = seconds >= 3600 ? 'hour' : seconds >= 60 ? 'minute' : 'second';
  const delay = unit === 'hour' ? Math.ceil(seconds / 3600) : unit === 'minute' ? Math.ceil(seconds / 60) : seconds;
  const retry = delay
    ? `Try again in about ${delay} ${unit}${delay === 1 ? '' : 's'}.`
    : 'Wait a little before trying again.';

  switch (error.code) {
    case 'transfer_busy':
      return { title: 'This link is busy', detail: retry };
    case 'download_retry_limit':
      return { title: 'Download retry limit reached', detail: 'Ask the sender for a new link to finish downloading.' };
    case 'quota_exceeded':
      if (action === 'receive') {
        return {
          title: 'This download has reached a limit',
          detail: `The link’s download allowance is set by its sender. ${retry}`,
        };
      }
      if (send) {
        return {
          title: 'You’ve reached a sending limit',
          detail: 'Wait for your allowance to refresh. If you’re out of active space, closing an older link can free some up.',
          comparePlans: true,
        };
      }
      return { title: 'You’ve reached a limit', detail: retry };
    case 'anonymous_paused':
      return {
        title: 'Guest uploads are paused',
        detail: 'Try again later, or sign in to send with account allowances.',
        comparePlans: send,
      };
    case 'free_paused':
      return {
        title: 'Free uploads are paused',
        detail: 'Your files are still selected. Try again later.',
        comparePlans: send,
      };
    case 'invalid_envelope':
      return send ? {
        title: 'This transfer exceeds the current limits',
        detail: 'Try a smaller selection, a shorter expiry, or fewer downloads per link.',
        comparePlans: true,
      } : null;
  }
  if (error.code !== 'rate_limited' && error.status !== 429) return null;
  return {
    title: 'Too many requests',
    detail: retry,
    comparePlans: send,
  };
}
