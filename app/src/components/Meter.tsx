// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { LanternwingMode } from './Lanternwing';
import { StageMark } from './StageMark';
import { humanSize, liveSize } from '../lib/size';
import type { TransferProgress } from '../lib/transfers';
import { formatMbps } from '../lib/netSim';

/** Where a transfer stands. The number and bar say it in words; the Lanternwing over the stage shows it. */
export type MeterState = 'idle' | 'preparing' | 'uploading' | 'ready' | 'downloading' | 'received' | 'expiring' | 'expired';

export function lanternMode(state: MeterState): LanternwingMode {
  switch (state) {
    case 'preparing':
      return 'preparing';
    case 'uploading':
    case 'downloading':
      return 'sending';
    case 'ready':
    case 'received':
      return 'ready';
    case 'expiring':
      return 'expiring';
    case 'expired':
      return 'expired';
    default:
      return 'idle';
  }
}

export function timeLeft(telemetry: TransferProgress) {
  const seconds = (telemetry.total - telemetry.transferred) / telemetry.bytesPerSec;
  if (!Number.isFinite(seconds) || seconds < 1) return '';
  if (seconds < 60) return `${Math.ceil(seconds)} s left`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min left`;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

export function Meter({
  state,
  progress,
  telemetry,
  title,
  label,
  metric,
  bar,
  detail,
  aside,
  note,
  senderEdge,
  pulseKey = 0,
  expiringFraction,
}: {
  state: MeterState;
  progress: number;
  telemetry?: TransferProgress | null;
  title: string;
  /** What the bar measures, for assistive technology. */
  label: string;
  /** Replaces the percentage, such as "2 days left" for a live link. */
  metric?: string;
  /** Replaces the byte fraction for the bar, such as downloads left. */
  bar?: number;
  detail?: string;
  aside?: string;
  /** Extra status shown below the byte line so transferred and total bytes stay visible. */
  note?: string;
  /** How much of the file exists yet while the sender is still uploading. */
  senderEdge?: number;
  pulseKey?: number;
  expiringFraction?: number;
}) {
  const clamped = Math.min(1, Math.max(0, progress));
  const running = state === 'uploading' || state === 'downloading';
  const done = state === 'ready' || state === 'received';
  const percent = done ? 100 : state === 'expired' ? 0 : Math.min(99, Math.floor(clamped * 100));
  const fraction = bar === undefined ? percent / 100 : Math.min(1, Math.max(0, bar));
  const fill = state === 'expiring' ? (expiringFraction ?? 0.5) : running ? clamped : state === 'preparing' ? 0.04 : state === 'expired' ? 0 : 1;
  const speed =
    aside ??
    (running && telemetry && telemetry.bytesPerSec > 0
      ? [formatMbps(telemetry.bytesPerSec), timeLeft(telemetry)].filter(Boolean).join(' · ')
      : '');
  const said =
    detail ??
    (running && telemetry && telemetry.total > 0
      ? `${liveSize(telemetry.transferred)} of ${humanSize(telemetry.total)}`
      : '');
  return (
    <div className={'meter is-' + state}>
      <div className="meter-head">
        <StageMark mode={lanternMode(state)} fill={fill} pulseKey={pulseKey} />
        <span className="meter-title">{title}</span>
        <strong className={'meter-number' + (metric ? ' is-text' : '')}>
          {metric ?? (
            <>
              {percent}
              <small>%</small>
            </>
          )}
        </strong>
      </div>
      <div
        className="meter-bar"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fraction * 100)}
        aria-valuetext={metric}
      >
        {senderEdge !== undefined && <span className="meter-edge" style={{ transform: `scaleX(${senderEdge})` }} />}
        <i style={{ transform: `scaleX(${fraction})` }} />
      </div>
      {(said || speed) && (
        <p className="meter-meta">
          <span>{said}</span>
          {speed && <span>{speed}</span>}
        </p>
      )}
      {note && <p className="meter-note">{note}</p>}
    </div>
  );
}
