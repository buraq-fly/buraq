// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { Check } from 'lucide-react';
import { Lanternwing, type LanternDrive, type LanternwingMode } from './Lanternwing';
import { FlightEngine, type FlightTarget } from '../lib/flight-engine';
import { humanSize, type TransferProgress } from '../lib/transfers';
import { formatMbps } from '../lib/netSim';
import '../styles/flight.css';

export type FlightState =
  | 'idle'
  | 'preparing'
  | 'uploading'
  | 'ready'
  | 'downloading'
  | 'received'
  | 'expiring'
  | 'expired';


function toLanternMode(state: FlightState): LanternwingMode {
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

/** Shares the width of the workspace and the position of its scenic half with the stylesheet. */
export function useWorkspaceGeometry(
  workspaceRef: RefObject<HTMLDivElement | null>,
  slotRef: RefObject<HTMLDivElement | null>,
) {
  const [geo, setGeo] = useState({ slotLeft: 0, workspaceWidth: 0, ready: false });

  useLayoutEffect(() => {
    const ws = workspaceRef.current;
    const slot = slotRef.current;
    if (!ws || !slot) return;
    const measure = () => {
      const slotLeft = slot.offsetLeft;
      const workspaceWidth = ws.clientWidth;
      if (!workspaceWidth) return;
      setGeo((prev) =>
        prev.slotLeft === slotLeft && prev.workspaceWidth === workspaceWidth && prev.ready
          ? prev
          : { slotLeft, workspaceWidth, ready: true },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(ws);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [workspaceRef, slotRef]);

  return geo.ready
    ? ({
        '--slot-left': `${geo.slotLeft}px`,
        '--workspace-w': `${geo.workspaceWidth}px`,
      } as CSSProperties)
    : undefined;
}

function remaining(telemetry: TransferProgress) {
  const seconds = (telemetry.total - telemetry.transferred) / telemetry.bytesPerSec;
  if (!Number.isFinite(seconds) || seconds < 1) return '';
  if (seconds < 60) return `${Math.ceil(seconds)} s left`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min left`;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

/** Moonlight and the lodge windows, in the coordinates of post-lodge.webp. Two still layers, so brightening only composites. */
function Hearth() {
  return (
    <>
      <svg className="sky-hearth moon" viewBox="0 0 1600 800" preserveAspectRatio="xMidYMid slice">
        <radialGradient id="hearth-moon">
          <stop offset="0" stopColor="#fff6e6" />
          <stop offset="0.215" stopColor="#ffefd2" stopOpacity="0.9" />
          <stop offset="0.235" stopColor="#ffd9c2" stopOpacity="0.3" />
          <stop offset="1" stopColor="#e7a9c8" stopOpacity="0" />
        </radialGradient>
        <circle cx="1331" cy="110" r="128" fill="url(#hearth-moon)" />
      </svg>
      <svg className="sky-hearth fire" viewBox="0 0 1600 800" preserveAspectRatio="xMidYMid slice">
        <radialGradient id="hearth-window">
          <stop offset="0" stopColor="#ffdf9a" />
          <stop offset="0.34" stopColor="#f7a23c" stopOpacity="0.74" />
          <stop offset="1" stopColor="#f08a2c" stopOpacity="0" />
        </radialGradient>
        <g fill="url(#hearth-window)">
          <ellipse cx="1324" cy="538" rx="58" ry="42" opacity="0.85" />
          <ellipse cx="1446" cy="529" rx="42" ry="38" opacity="0.85" />
          <ellipse cx="1515" cy="532" rx="27" ry="33" opacity="0.85" />
          <ellipse cx="1275" cy="457" rx="30" ry="27" opacity="0.85" />
          <ellipse cx="1236" cy="570" rx="52" ry="60" opacity="0.75" />
          <ellipse cx="1300" cy="590" rx="250" ry="130" opacity="0.32" />
          <ellipse cx="1180" cy="742" rx="260" ry="62" opacity="0.26" />
          <ellipse cx="930" cy="730" rx="90" ry="46" opacity="0.2" />
        </g>
      </svg>
    </>
  );
}

export function Flight({
  state,
  progress,
  receive = false,
  journey = false,
  attentive = false,
  telemetry,
  pulseKey = 0,
  expiringFraction,
  statusTitle,
  statusDetail,
  metricText,
  barFraction,
  rightMeta,
  senderEdge,
}: {
  state: FlightState;
  progress: number;
  receive?: boolean;
  journey?: boolean;
  attentive?: boolean;
  telemetry?: TransferProgress | null;
  pulseKey?: number;
  expiringFraction?: number;
  statusTitle: string;
  statusDetail?: string;
  metricText?: string;
  barFraction?: number;
  rightMeta?: string;
  senderEdge?: number;
}) {
  const figure = useRef<HTMLElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    bird = useRef<HTMLDivElement>(null),
    engine = useRef<FlightEngine>(null);
  const drive = useRef<LanternDrive>({ effort: 0, sway: 0 });

  const mode = toLanternMode(state);
  const clamped = Math.min(1, Math.max(0, progress));
  const done = state === 'ready' || state === 'received';
  const expired = state === 'expired';
  const expiring = state === 'expiring';
  const preparing = state === 'preparing';
  const running = state === 'uploading' || state === 'downloading';
  const percent = done ? 100 : expired ? 0 : Math.min(99, Math.floor(clamped * 100));
  const fill = expiring ? (expiringFraction ?? 0.5) : running ? clamped : preparing && journey ? 0.04 : expired ? 0 : 1;

  const target: FlightTarget = {
    state,
    progress: clamped,
    bytesPerSec: telemetry?.bytesPerSec ?? 0,
    journey,
    receive,
    attentive,
  };
  const latest = useRef(target);
  latest.current = target;

  useLayoutEffect(() => {
    const el = figure.current!;
    const workspace = el.parentElement!;
    const card = workspace.querySelector<HTMLElement>('.console');
    const slot = workspace.querySelector<HTMLElement>('.flight-slot');
    const run = new FlightEngine(el, canvas.current!, bird.current!, drive, latest.current);
    engine.current = run;
    const measure = () => {
      const narrow = !slot || slot.offsetParent === null;
      const width = workspace.clientWidth;
      if (!width) return;
      run.measure({
        width,
        height: canvas.current!.clientHeight,
        slotLeft: narrow ? 0 : slot.offsetLeft,
        slotWidth: narrow ? width : slot.offsetWidth,
        narrow,
        card: card
          ? { x: card.offsetLeft + card.offsetWidth, y: card.offsetTop + card.offsetHeight * 0.48 }
          : { x: 0, y: 0 },
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(workspace);
    ro.observe(canvas.current!);
    if (card) ro.observe(card);
    return () => {
      ro.disconnect();
      run.destroy();
    };
  }, []);

  useEffect(() => {
    engine.current?.set(latest.current);
  }, [state, clamped, telemetry?.bytesPerSec, journey, receive, attentive]);

  const speed =
    rightMeta ??
    (running && telemetry && telemetry.bytesPerSec > 0
      ? [formatMbps(telemetry.bytesPerSec), remaining(telemetry)].filter(Boolean).join(' · ')
      : '');
  const detail =
    running && telemetry && telemetry.total > 0
      ? `${humanSize(telemetry.transferred)} of ${humanSize(telemetry.total)}`
      : statusDetail || (receive ? 'Decrypting on this device' : 'End-to-end encrypted');
  const followsBytes = barFraction === undefined;
  const bar = followsBytes ? percent : Math.round(Math.min(1, Math.max(0, barFraction)) * 100);
  // The readout keeps its last words while it leaves.
  const readout = useRef({ done, percent, bar, followsBytes, detail, speed, statusTitle, metricText });
  if (journey) readout.current = { done, percent, bar, followsBytes, detail, speed, statusTitle, metricText };
  const show = readout.current;

  return (
    <figure
      ref={figure}
      className={
        'flight ' + state + (receive ? ' arrival' : '') + (journey ? ' in-journey' : '')
      }
      aria-label="Illustrated transfer progress"
    >
      <div className="viewport">
        <div className="scene" aria-hidden="true">
          <div className="landscape" />
          <div className="sky-sun" />
          <div className="sky-dusk" />
          <div className="sky-night" />
          {receive && <Hearth />}
          <div className="stage-scrim" />
          <svg className="flight-track" viewBox="0 0 600 300" preserveAspectRatio="none">
            <path
              pathLength={1000}
              d="M-45 260 C60 270 130 207 163 178 C210 136 179 113 161 136 C135 183 236 173 299 122 S369 83 389 74"
            />
          </svg>
          <canvas ref={canvas} className="flight-light" />
          <div ref={bird} className="flyer">
            <Lanternwing
              mode={mode}
              fill={fill}
              pulseKey={pulseKey}
              withRing
              withGlow={false}
              drive={drive}
            />
          </div>
        </div>

        <div className="stage-progress" aria-hidden={!journey}>
          <div className="stage-head">
            <span className="stage-status" key={show.statusTitle}>
              {show.done ? (
                <Check size={16} aria-hidden="true" />
              ) : (
                <i className={preparing ? 'pulse' : expired ? 'out' : ''} aria-hidden="true" />
              )}
              {show.statusTitle}
            </span>
            <strong className={'stage-number' + (show.metricText ? ' is-text' : '')}>
              {show.metricText ?? (
                <>
                  {show.percent}
                  <small>%</small>
                </>
              )}
            </strong>
          </div>
          <div
            className={
              'stage-line' +
              (expired ? ' out' : '') +
              (running || preparing ? ' live' : '') +
              (show.followsBytes ? '' : ' fixed')
            }
            style={show.followsBytes ? undefined : ({ '--bar': String(show.bar / 100) } as CSSProperties)}
            role="progressbar"
            aria-label={receive ? 'Download progress' : 'Transfer progress'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={show.bar}
          >
            {senderEdge !== undefined && <span className="sender-edge" style={{ transform: `scaleX(${senderEdge})` }} />}
            <i />
            <b />
          </div>
          <div className="stage-meta">
            <span>{show.detail}</span>
            {show.speed && <span>{show.speed}</span>}
          </div>
        </div>
      </div>
    </figure>
  );
}
