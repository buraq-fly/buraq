// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.

/**
 * The download count that means a link has no limit. The server sends it in a plan's limits and
 * a link's status, and accepts it back as a choice. It mirrors `buraq_protocol::UNLIMITED_DOWNLOADS`,
 * which a test in `crates/web` keeps equal.
 */
export const UNLIMITED_DOWNLOADS = 32767;

const number = new Intl.NumberFormat();

export const isUnlimited = (count: number | null | undefined): boolean => count === UNLIMITED_DOWNLOADS;

/** A plan or link limit, such as "1 download", "500 downloads" or "No limit". */
export function downloadsLabel(count: number): string {
  if (isUnlimited(count)) return 'No limit';
  return count === 1 ? '1 download' : `${number.format(count)} downloads`;
}

/** Just the number, or "Unlimited", for tables that already say what is counted. */
export function downloadsCount(count: number): string {
  return isUnlimited(count) ? 'Unlimited' : number.format(count);
}

/** What is left on a link: "3 of 5 left", or "No limit" when it has none. */
export function downloadsLeft(left: number, max: number | null | undefined): string {
  if (isUnlimited(max)) return 'No limit';
  return max ? `${number.format(left)} of ${number.format(max)} left` : `${number.format(left)} left`;
}

/** Downloads used so far on a limited link: "2 of 4 downloads used", or undefined when unlimited or none. */
export function downloadsUsed(used: number, max: number | null | undefined): string | undefined {
  if (!max || isUnlimited(max) || used <= 0) return undefined;
  const shown = Math.min(used, max);
  return `${number.format(shown)} of ${number.format(max)} ${max === 1 ? 'download' : 'downloads'} used`;
}
