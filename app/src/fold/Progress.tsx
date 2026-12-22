// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';
import { formatMbps } from '../lib/netSim';
import { humanSize, liveSize } from '../lib/size';
import type { TransferProgress } from '../lib/transfers';
import { PIECES } from './director';

export function timeLeft(telemetry: TransferProgress) {
  const seconds = (telemetry.total - telemetry.transferred) / telemetry.bytesPerSec;
  if (!Number.isFinite(seconds) || seconds < 1) return '';
  if (seconds < 60) return `${Math.ceil(seconds)} s left`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min left`;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

/** Pieces that have wholly arrived. */
export const piecesOf = (fraction: number) => Math.floor(Math.min(1, Math.max(0, fraction)) * PIECES + 1e-6);

/** How a transfer is going, in words and numbers. The pieces crossing above it show the same thing. */
export function Progress({ fraction, telemetry, title, label, done, detail, aside, note }: {
  fraction: number;
  telemetry?: TransferProgress | null;
  title: string;
  /** What is being measured, for assistive technology. */
  label: string;
  done?: boolean;
  detail?: string;
  aside?: string;
  note?: string;
}) {
  const percent = done ? 100 : Math.min(99, Math.floor(Math.min(1, Math.max(0, fraction)) * 100));
  const speed =
    aside ??
    (!done && telemetry && telemetry.bytesPerSec > 0
      ? [formatMbps(telemetry.bytesPerSec), timeLeft(telemetry)].filter(Boolean).join(', ')
      : '');
  const said =
    detail ??
    (!done && telemetry && telemetry.total > 0
      ? `${liveSize(telemetry.transferred)} of ${humanSize(telemetry.total)}`
      : '');
  return (
    <div className="going">
      <p
        className="going-now"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <strong>
          {percent}
          <small>%</small>
        </strong>
        <span>{title}</span>
      </p>
      {(said || speed) && <p className="going-more">{[said, speed].filter(Boolean).join(', ')}</p>}
      {note && <p className="going-more">{note}</p>}
    </div>
  );
}

/**
 * The same 24 pieces, landing on the receiver's sheet. Each arrives with one short drop; pieces the
 * sender has not uploaded yet are only outlined.
 */
export function Landing({ fraction, edge }: { fraction: number; edge?: number }) {
  const landed = piecesOf(fraction);
  const known = edge === undefined ? PIECES : Math.max(landed, piecesOf(edge));
  const before = useRef(landed);
  const from = before.current;
  useEffect(() => {
    before.current = landed;
  }, [landed]);
  return (
    <div className="landing" aria-hidden="true">
      {Array.from({ length: PIECES }, (_, i) => (
        <i
          key={i}
          className={i < landed ? 'here' : i < known ? 'ready' : ''}
          style={i >= from && i < landed ? { animationDelay: `${(i - from) * 45}ms` } : undefined}
        />
      ))}
    </div>
  );
}
