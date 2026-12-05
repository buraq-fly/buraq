// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// How much of this device a transfer may use, sized from its processor threads and memory, so
// an old laptop or phone stays quiet and responsive while a large workstation goes full speed.
// The same rules as the native apps (`crates/client/src/host.rs`).

const MIB = 1024 * 1024;

export interface HostBudget {
  /** Decryption workers while receiving, each with its own download lane. */
  decryptWorkers: number;
  /** Encrypted upload pieces held in memory at once, in bytes, across parallel uploads. */
  uploadBytesInFlight: number;
  /** Received files up to this size are gathered in memory before saving, where no file picker exists. */
  bufferedSaveBytes: number;
}

/**
 * The sizing rules. `memoryGiB` is what the browser reports: Chromium rounds it and caps it at
 * 8, other browsers say nothing, and unknown counts as 8 GiB.
 */
export function planHost(threads: number, memoryGiB?: number): HostBudget {
  const memory = memoryGiB ?? 8;
  const small = threads <= 2 || memory < 4;
  const large = threads >= 8 && memory >= 8;
  return {
    decryptWorkers: Math.min(large ? 4 : 2, Math.max(1, Math.floor(threads / 2))),
    // Pieces grow with the file, up to 256 MiB; one always fits, more only where memory allows.
    uploadBytesInFlight: (small ? 64 : large ? 1024 : 256) * MIB,
    bufferedSaveBytes: (small ? 16 : 64) * MIB,
  };
}

let cached: HostBudget | undefined;

/** The budget for this device, worked out once. */
export function hostBudget(): HostBudget {
  if (!cached) {
    const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number });
    cached = planHost(nav?.hardwareConcurrency || 2, nav?.deviceMemory);
  }
  return cached;
}
