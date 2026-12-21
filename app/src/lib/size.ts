// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
/** The unit to show `bytes` in, so rounding never reads as 1000 KB where 1 MB is meant. */
function unit(bytes: number, decimals: number): number {
  let exponent = 0;
  for (let value = bytes; exponent < 4 && Number(value.toFixed(decimals)) >= 1000; value /= 1000) exponent++;
  return exponent;
}

/** Bytes as people read them: 1.5 GB, 250 GB, 1 TB. Kept free of imports so any view can use it. */
export const humanSize = (bytes: number) => {
  if (bytes < 1000) return `${bytes} B`;
  const exponent = unit(bytes, 1);
  return `${Number((bytes / 1000 ** exponent).toFixed(1))} ${['B', 'KB', 'MB', 'GB', 'TB'][exponent]}`;
};

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** What is left, cut rather than rounded, so a used allowance never reads as untouched:
 * 999.95 GB left of 1 TB shows as 999.9 GB, never as 1000 GB. */
export function leftOf(left: number, total: number): [string, string] {
  if (left <= 0) return ['0', 'GB'];
  let exponent = left < 1000 ? 0 : Math.min(4, Math.floor(Math.log(left) / Math.log(1000)));
  const cut = (e: number) => Math.floor((left / 1000 ** e) * 10) / 10;
  // Still reads as the whole allowance though some is used: say it in the unit below.
  if (left < total && cut(exponent) * 1000 ** exponent >= total && exponent > 0) exponent -= 1;
  return [String(cut(exponent)), UNITS[exponent]];
}

/** Live byte counter for an active transfer: steady decimal places so progress ticks up smoothly. */
export const liveSize = (bytes: number) => {
  if (bytes < 1000) return `${bytes} B`;
  const exponent = unit(bytes, 0);
  const value = bytes / 1000 ** exponent;
  const decimals = exponent >= 3 ? 2 : exponent === 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${UNITS[exponent]}`;
};
