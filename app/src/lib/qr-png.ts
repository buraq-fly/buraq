// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Renders an encoded QR SVG path onto an offscreen canvas as a crisp, high-contrast PNG card.

export interface QrMatrix {
  size: number;
  path: string;
}

/**
 * Draws a QR matrix as a crisp 1024x1024 PNG card suitable for slides, handouts or chat.
 * Parses the `M<x>,<y>h1v1h-1z` path produced by Rust's qrcodegen so modules align to whole pixels.
 */
export async function renderQrPng(qr: QrMatrix, title?: string): Promise<Uint8Array> {
  const width = 1024;
  const height = 1140;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not prepare the QR image.');

  // Warm parchment card background
  ctx.fillStyle = '#fcfaf7';
  ctx.fillRect(0, 0, width, height);

  // Subtle top border accent
  ctx.fillStyle = '#44283f';
  ctx.fillRect(0, 0, width, 12);

  // Crisp pure-white QR plate with generous quiet zone
  const plateMargin = 72;
  const plateSize = width - plateMargin * 2;
  const plateY = 76;
  const radius = 36;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(plateMargin, plateY, plateSize, plateSize, radius);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#e4dcd8';
  ctx.stroke();
  ctx.restore();

  // Compute integer module pixel size so every module lands on crisp pixel edges
  const quiet = 4;
  const totalModules = qr.size + quiet * 2;
  const innerMax = plateSize - 64;
  const cell = Math.max(4, Math.floor(innerMax / totalModules));
  const gridPx = cell * totalModules;
  const originX = Math.floor(plateMargin + (plateSize - gridPx) / 2) + quiet * cell;
  const originY = Math.floor(plateY + (plateSize - gridPx) / 2) + quiet * cell;

  ctx.fillStyle = '#241428';
  const moduleRe = /M(\d+),(\d+)h1v1h-1z/g;
  let match: RegExpExecArray | null;
  while ((match = moduleRe.exec(qr.path)) !== null) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    ctx.fillRect(originX + x * cell, originY + y * cell, cell, cell);
  }

  // Clean editorial footer
  const label = (title || 'Private encrypted link').trim();
  const display = label.length > 44 ? label.slice(0, 43) + '…' : label;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#44283f';
  ctx.font = '600 32px system-ui, -apple-system, sans-serif';
  ctx.fillText(display, width / 2, plateY + plateSize + 72);

  ctx.fillStyle = '#a74d20';
  ctx.font = '700 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('BURAQ  ·  SCAN TO RECEIVE', width / 2, plateY + plateSize + 114);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Could not export PNG.'))),
      'image/png',
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Triggers a browser download of a QR PNG. */
export function downloadQrPng(bytes: Uint8Array, name?: string) {
  const stem = (name || 'buraq')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const filename = `${stem || 'buraq'}-qr.png`;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: 'image/png' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}
