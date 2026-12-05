// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
/** Bytes as people read them: 1.5 GB, 250 GB, 1 TB. Kept free of imports so any view can use it. */
export const humanSize = (bytes: number) => {
  if (bytes < 1000) return `${bytes} B`;
  const exponent = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1000)));
  return `${Number((bytes / 1000 ** exponent).toFixed(1))} ${['B', 'KB', 'MB', 'GB', 'TB'][exponent]}`;
};

/** Live byte counter for an active transfer: steady decimal places so progress ticks up smoothly. */
export const liveSize = (bytes: number) => {
  if (bytes < 1000) return `${bytes} B`;
  const exponent = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1000)));
  const value = bytes / 1000 ** exponent;
  const decimals = exponent >= 3 ? 2 : exponent === 2 ? 1 : 0;
  return `${value.toFixed(decimals)} ${['B', 'KB', 'MB', 'GB', 'TB'][exponent]}`;
};
