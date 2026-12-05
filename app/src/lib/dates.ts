// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.

const DAY_MS = 86_400_000;
const WARN_DAYS = 7;

/** Formats an ISO timestamp as a calendar date in the user's locale, or null when missing/invalid. */
export function formatProDate(
  iso: string | null | undefined,
  dateStyle: 'long' | 'medium' = 'long',
): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, { dateStyle });
}

/**
 * When a fixed-term Pro period ends within 7 days, returns a short phrase like "in 3 days" or
 * "within a day". Null when it is further out, already past, or missing.
 */
export function proEndingSoon(
  iso: string | null | undefined,
  now = Date.now(),
): { days: number; phrase: string } | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0 || ms > WARN_DAYS * DAY_MS) return null;
  const days = Math.ceil(ms / DAY_MS);
  const phrase = ms < DAY_MS ? 'within a day' : `in ${days} day${days === 1 ? '' : 's'}`;
  return { days, phrase };
}
