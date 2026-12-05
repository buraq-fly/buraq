// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Warnings when a link's expiry is too short for the transfer size at the sender's upload speed.
import { humanSize } from './size';
import { formatMbps } from './netSim';
import { roughly } from './following';

/** Cautious fallback upload speed (5 MiB/s) when this device has not measured one yet. */
export const CONSERVATIVE_UPLOAD_BYTES_PER_SEC = 5 * 1024 * 1024;

export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? '1 day' : `${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return `${hours} h ${rem} min`;
}

export interface ExpiryWarning {
  message: string;
  /** A longer expiry (in minutes) that gives comfortable headroom, if the plan allows one. */
  suggestedMinutes?: number;
}

/**
 * Checks before sending whether the chosen expiry leaves enough time to upload and download.
 * Non-blocking: returns null when there is plenty of headroom.
 */
export function expiryWarning({
  bytes,
  ttlMinutes,
  knownBytesPerSec,
  ttlChoices,
  maxTtlMinutes,
}: {
  bytes: number;
  ttlMinutes: number;
  knownBytesPerSec?: number | null;
  ttlChoices: number[];
  maxTtlMinutes: number;
}): ExpiryWarning | null {
  if (!(bytes > 0) || !(ttlMinutes > 0)) return null;
  const known = knownBytesPerSec && knownBytesPerSec > 0 ? knownBytesPerSec : 0;
  const rate = known || CONSERVATIVE_UPLOAD_BYTES_PER_SEC;
  const estimatedSeconds = bytes / rate;
  const ttlSeconds = ttlMinutes * 60;
  if (estimatedSeconds < ttlSeconds * 0.75) return null;

  const targetSeconds = Math.max(estimatedSeconds * 2.5, ttlSeconds * 2);
  const sorted = [...ttlChoices].filter((m) => m > ttlMinutes && m <= maxTtlMinutes).sort((a, b) => a - b);
  let suggestedMinutes = sorted.find((m) => m * 60 >= targetSeconds);
  if (!suggestedMinutes && maxTtlMinutes > ttlMinutes && maxTtlMinutes * 60 >= estimatedSeconds * 1.25) {
    suggestedMinutes = sorted[sorted.length - 1] ?? maxTtlMinutes;
  }

  const span = formatMinutes(ttlMinutes);
  const size = humanSize(bytes);
  if (estimatedSeconds >= ttlSeconds) {
    const message = known
      ? `At your recent upload speed (${formatMbps(rate)}), ${size} takes ${roughly(estimatedSeconds)}, longer than this ${span} link. If the link expires before the upload finishes, the upload stops and recipients lose access.`
      : `${size} may take longer than ${span} to upload. If the link expires before the upload finishes, the upload stops and recipients lose access.`;
    return { message, suggestedMinutes };
  }
  return {
    message: `Uploading ${size} may use most of this ${span} link, leaving little time to download before it expires and stops working.`,
    suggestedMinutes,
  };
}

/**
 * Checks during an active upload whether the current upload speed will beat the link's expiry.
 * Waits 6 seconds for the speed estimate to settle so initial ramp-up does not flash false alarms.
 */
export function liveExpiryWarning({
  remainingBytes,
  bytesPerSec,
  expiresAtMs,
  elapsedMs,
  nowMs = Date.now(),
}: {
  remainingBytes: number;
  bytesPerSec: number;
  expiresAtMs: number | null;
  elapsedMs: number;
  nowMs?: number;
}): string | null {
  if (!expiresAtMs || elapsedMs < 6000 || !(bytesPerSec > 0) || !(remainingBytes > 0)) return null;
  const secondsLeft = (expiresAtMs - nowMs) / 1000;
  if (secondsLeft <= 0) return null;
  const secondsNeeded = remainingBytes / bytesPerSec;
  if (secondsNeeded <= secondsLeft * 1.05) return null;
  const left = roughly(secondsLeft);
  return `At this speed, the upload will not finish before the link expires${left ? ` in ${left}` : ''}. When time runs out, the upload stops and the link closes.`;
}
