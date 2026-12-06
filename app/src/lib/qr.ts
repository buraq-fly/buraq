// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Encodes private links into QR SVG paths via the shared Rust WASM module.
import init, { qr_code } from '../wasm/buraq_web';
import type { QrMatrix } from './qr-png';

let ready: Promise<unknown> | null = null;
const cache = new Map<string, QrMatrix>();

export async function encodeQr(text: string): Promise<QrMatrix> {
  const hit = cache.get(text);
  if (hit) return hit;
  ready ??= init();
  await ready;
  const encoded = JSON.parse(qr_code(text)) as QrMatrix;
  if (cache.size >= 32) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(text, encoded);
  return encoded;
}
