// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useId, useRef, type RefObject } from 'react';

export type LanternwingMode =
  | 'static'
  | 'idle'
  | 'preparing'
  | 'sending'
  | 'ready'
  | 'expiring'
  | 'expired';

const CAP =
  'M80 88 C83 101 94 109 94 121 C94 132 86 140 80 147 C74 140 66 132 66 121 C66 109 77 101 80 88 Z';
const LW = 'M73 82 C59 79 32 69 23 48 C17 35 20 24 24 15 C45 27 67 46 73 82 Z';
const RW = 'M87 82 C101 79 128 69 137 48 C143 35 140 24 136 15 C115 27 93 46 87 82 Z';
const HD = 'M80 44 C89 44 91 54 87 61 L80 73 L73 61 C69 54 71 44 80 44 Z';
const LC = 'M72 89 C68 103 56.333 114.333 37 123 C35 108 48 85 64 83 Z';
const RC = 'M88 89 C92 103 103.667 114.333 123 123 C125 108 112 85 96 83 Z';

const ORANGE = '#db6e0b';
const CAP_TOP = 88;
const CAP_BOTTOM = 147;

/** Motion fed in by whatever is carrying the mark. `effort` speeds up the beat, `sway` swings the parcel. */
export interface LanternDrive {
  effort: number;
  sway: number;
}

/** Fast downstroke, slower recovery. Returns 1 at the top of the stroke, -1 at the bottom. */
function wingbeat(phase: number) {
  return -(Math.sin(phase) + 0.26 * Math.sin(2 * phase)) / 1.1;
}

/** The surface of the light inside the parcel, tilted by the swing and rippling while it fills. */
function surface(level: number, phase: number, ripple: number, tilt: number) {
  const y = CAP_BOTTOM + 1 - level * (CAP_BOTTOM - CAP_TOP + 2);
  let d = 'M60 150';
  for (let x = 60; x <= 100; x += 5) {
    const wave = Math.sin(x * 0.24 + phase) * ripple + (x - 80) * tilt;
    d += `L${x} ${(y + wave).toFixed(2)}`;
  }
  return d + 'L100 150Z';
}

/**
 * How long the mark moves after something happens, then it settles and stops drawing frames:
 * a long transfer should cost nothing between progress updates. The last second winds down.
 */
const BUSY_MS = 4000;
const FLASH_BURST_MS = 1700;
const WIND_DOWN_MS = 900;

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v));
}

export interface LanternwingProps {
  mode?: LanternwingMode;
  moving?: boolean;
  fill?: number;
  pulseKey?: number;
  withRing?: boolean;
  withGlow?: boolean;
  drive?: RefObject<LanternDrive>;
  className?: string;
}

export function Lanternwing({
  mode,
  moving = false,
  fill = 1,
  pulseKey = 0,
  withRing = false,
  withGlow = true,
  drive,
  className = '',
}: LanternwingProps) {
  const effectiveMode: LanternwingMode = mode ?? (moving ? 'sending' : 'static');
  const id = useId();
  const clipId = `lw-clip-${id}`;
  const blurId = `lw-blur-${id}`;
  const lightId = `lw-light-${id}`;

  const allRef = useRef<SVGGElement>(null);
  const glowRef = useRef<SVGPathElement>(null);
  const lwRef = useRef<SVGPathElement>(null);
  const rwRef = useRef<SVGPathElement>(null);
  const hdRef = useRef<SVGPathElement>(null);
  const lcRef = useRef<SVGPathElement>(null);
  const rcRef = useRef<SVGPathElement>(null);
  const capgRef = useRef<SVGGElement>(null);
  const dimRef = useRef<SVGPathElement>(null);
  const clipRef = useRef<SVGPathElement>(null);
  const ringRef = useRef<SVGCircleElement>(null);

  const targetRef = useRef({
    mode: effectiveMode,
    fill: clamp01(fill),
    pulseKey,
  });
  const stateRef = useRef({
    cur: {
      fill: effectiveMode === 'expired' ? 0 : effectiveMode === 'sending' ? clamp01(fill) : 1,
      glow: effectiveMode === 'expired' ? 0 : 0.45,
      amp: effectiveMode === 'expired' ? 0 : 3.5,
      speed: 2.4,
      fold: effectiveMode === 'expired' ? 26 : 0,
      bob: 0,
      dim: effectiveMode === 'expired' ? 0.12 : 0.22,
    },
    time: 0,
    phase: 0,
    flash: 1,
    prevMode: effectiveMode,
    prevPulseKey: pulseKey,
  });
  /** The frame loop, while it runs: `kick` keeps it going a while longer, or wakes it. */
  const loopRef = useRef({ running: false, kick: (_ms: number) => {} });

  useEffect(() => {
    const prevMode = targetRef.current.mode;
    const prevPulse = targetRef.current.pulseKey;
    targetRef.current = { mode: effectiveMode, fill: clamp01(fill), pulseKey };
    const reduce =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (
      (effectiveMode === 'ready' && prevMode !== 'ready') ||
      (pulseKey !== prevPulse && pulseKey > 0)
    ) {
      stateRef.current.flash = reduce ? 1 : 0;
      loopRef.current.kick(FLASH_BURST_MS);
    }
    // At rest, progress only moves the level of the light: one attribute, no frame loop.
    if (!loopRef.current.running && clipRef.current && effectiveMode !== 'static') {
      const level = effectiveMode === 'expired' ? 0 : clamp01(fill);
      stateRef.current.cur.fill = level;
      clipRef.current.setAttribute('d', surface(level, 0, 0, 0));
    }
  }, [effectiveMode, fill, pulseKey]);

  useEffect(() => {
    if (effectiveMode === 'static') return;

    let rafId = 0;
    let last = performance.now();
    let until = last + (effectiveMode === 'ready' ? FLASH_BURST_MS : BUSY_MS);
    const loop = loopRef.current;
    loop.running = true;
    loop.kick = (ms) => {
      until = Math.max(until, performance.now() + ms);
      if (!loop.running) {
        loop.running = true;
        last = performance.now();
        rafId = requestAnimationFrame(frame);
      }
    };
    const mql =
      typeof window !== 'undefined'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const approach = (
      cur: typeof stateRef.current.cur,
      key: keyof typeof stateRef.current.cur,
      target: number,
      k: number,
      dt: number,
    ) => {
      cur[key] += (target - cur[key]) * (1 - Math.exp(-k * dt));
    };

    const frame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;

      const s = stateRef.current;
      const cur = s.cur;
      const { mode: m, fill: p } = targetRef.current;
      const reduce = !!mql?.matches;
      s.time += dt;

      const settling = now > until - WIND_DOWN_MS;
      const effort = reduce || settling ? 0 : (drive?.current?.effort ?? 0);
      const sway = reduce || settling ? 0 : (drive?.current?.sway ?? 0);

      const breathe = reduce ? 0 : Math.sin(s.time * 1.8);
      const tg = {
        fill: 1,
        glow: 0.45 + 0.15 * breathe,
        amp: 4.2,
        speed: 2.6,
        fold: 0,
        bob: 1.1,
        dim: 0.22,
      };

      let scale = 1;
      let ringT = -1;

      if (m === 'preparing') {
        tg.fill = Math.max(p, 0.04);
        tg.glow = 0.22 + 0.1 * (reduce ? 0 : Math.sin(s.time * 4.2));
        tg.amp = 11;
        tg.speed = 10.5;
        tg.bob = 2.6;
      } else if (m === 'sending') {
        tg.fill = p;
        tg.glow = 0.2 + 0.58 * p;
        tg.amp = 12;
        tg.speed = 9.6;
        tg.bob = 2.8;
      } else if (m === 'ready') {
        if (s.flash < 1) s.flash = Math.min(1, s.flash + dt / 1.15);
        const pulse = Math.sin(Math.PI * s.flash);
        scale = 1 + 0.14 * pulse;
        tg.glow += 0.55 * pulse;
        tg.amp = 5.5 + 10 * pulse;
        tg.speed = 3.4 + 9 * pulse;
        tg.bob = 1.6;
        if (s.flash < 1) ringT = s.flash;
      } else if (m === 'expiring') {
        tg.fill = p;
        tg.glow =
          (0.05 + 0.5 * p) * (1 + (reduce ? 0 : 0.12 * Math.sin(s.time * 11) * (1 - p)));
        tg.amp = 1.5 + 5 * p;
        tg.speed = 2.4 + 3 * p;
        tg.fold = (1 - p) * 20;
        tg.bob = 1;
      } else if (m === 'expired') {
        tg.fill = 0;
        tg.glow = 0;
        tg.amp = 0;
        tg.speed = 1;
        tg.fold = 26;
        tg.bob = 0;
        tg.dim = 0.12;
      }
      tg.amp += effort * 9;
      tg.speed += effort * 8;
      if (settling) {
        // Wings come to rest and the body stops bobbing before the loop ends.
        tg.amp = 0;
        tg.bob = 0;
        tg.glow = 0.2 + 0.58 * tg.fill;
      }

      if (reduce) {
        tg.amp = 0;
        tg.bob = 0;
        cur.fill = tg.fill;
        cur.glow = tg.glow;
        cur.amp = 0;
        cur.bob = 0;
        cur.fold = tg.fold;
        cur.dim = tg.dim;
      } else {
        approach(cur, 'fill', tg.fill, 7, dt);
        approach(cur, 'glow', tg.glow, 6, dt);
        approach(cur, 'amp', tg.amp, 5, dt);
        approach(cur, 'speed', tg.speed, 5, dt);
        approach(cur, 'fold', tg.fold, 3.2, dt);
        approach(cur, 'bob', tg.bob, 5, dt);
        approach(cur, 'dim', tg.dim, 6, dt);
        s.phase += cur.speed * dt;
      }

      // The lower wings answer late, and the body is thrown up by each downstroke.
      const beat = wingbeat(s.phase);
      const trail = wingbeat(s.phase - 0.85);
      const wing = -3 + cur.fold + cur.amp * beat;
      const cover = -(cur.fold * 0.5) + 0.62 * cur.amp * trail + effort * 5;
      const near = 1 - Math.min(0.3, cur.amp * 0.0125) * (0.5 + 0.5 * beat) - cur.fold * 0.004;
      const coverNear = 1 - Math.min(0.2, cur.amp * 0.008) * (0.5 + 0.5 * trail);
      const head = 0.1 * cur.amp * Math.sin(s.phase * 0.5) - sway * 0.25;
      const lift = cur.bob * Math.sin(s.phase - 0.5) * (1 + effort * 0.5);

      if (lwRef.current) lwRef.current.style.transform = `rotate(${wing}deg) scaleX(${near})`;
      if (rwRef.current) rwRef.current.style.transform = `rotate(${-wing}deg) scaleX(${near})`;
      if (lcRef.current) lcRef.current.style.transform = `rotate(${cover}deg) scaleX(${coverNear})`;
      if (rcRef.current) rcRef.current.style.transform = `rotate(${-cover}deg) scaleX(${coverNear})`;
      if (hdRef.current) hdRef.current.style.transform = `rotate(${head}deg)`;
      if (allRef.current) allRef.current.style.transform = `translateY(${lift}px)`;
      if (capgRef.current) {
        capgRef.current.style.transform = `rotate(${sway}deg) translateY(${-lift * 0.35}px) scale(${scale})`;
      }
      if (glowRef.current) {
        glowRef.current.setAttribute('opacity', String(Math.max(0, Math.min(1, cur.glow))));
      }
      if (dimRef.current) dimRef.current.setAttribute('opacity', String(cur.dim));
      if (clipRef.current) {
        const filling = cur.fill > 0.02 && cur.fill < 0.985 && !reduce && !settling;
        clipRef.current.setAttribute(
          'd',
          surface(
            Math.max(0, cur.fill),
            s.time * 5.2,
            filling ? 0.9 + effort : 0,
            filling ? -sway * 0.014 : 0,
          ),
        );
      }
      if (ringRef.current) {
        if (ringT >= 0) {
          ringRef.current.setAttribute('r', String(8 + 30 * ringT));
          ringRef.current.setAttribute('opacity', String(0.75 * (1 - ringT)));
        } else {
          ringRef.current.setAttribute('opacity', '0');
        }
      }

      if (now >= until) {
        loop.running = false;
        return;
      }
      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(rafId);
      loop.running = false;
      loop.kick = () => {};
    };
  }, [effectiveMode, drive]);

  const initialLevel = effectiveMode === 'expired' ? 0 : clamp01(fill);

  return (
    <svg
      className={'lanternwing' + (className ? ' ' + className : '')}
      viewBox="0 0 160 160"
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <path ref={clipRef} d={surface(initialLevel, 0, 0, 0)} />
        </clipPath>
        <linearGradient id={lightId} gradientUnits="userSpaceOnUse" x1="80" y1="88" x2="80" y2="147">
          <stop offset="0" stopColor="#f59a3c" />
          <stop offset="0.6" stopColor="#ea7a13" />
          <stop offset="1" stopColor="#d9690a" />
        </linearGradient>
        {withGlow && effectiveMode !== 'static' && (
          <filter id={blurId} x="-120%" y="-120%" width="340%" height="340%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        )}
      </defs>
      <g
        ref={allRef}
        fill="currentColor"
        style={{ transformBox: 'view-box', transformOrigin: '80px 88px' }}
      >
        {withGlow && effectiveMode !== 'static' && (
          <path
            ref={glowRef}
            d={CAP}
            fill={ORANGE}
            filter={`url(#${blurId})`}
            opacity={effectiveMode === 'expired' ? 0 : 0.4}
          />
        )}
        <path
          ref={lwRef}
          d={LW}
          style={{ transformBox: 'view-box', transformOrigin: '73px 82px' }}
        />
        <path
          ref={rwRef}
          d={RW}
          style={{ transformBox: 'view-box', transformOrigin: '87px 82px' }}
        />
        <path
          ref={hdRef}
          d={HD}
          style={{ transformBox: 'view-box', transformOrigin: '80px 73px' }}
        />
        <path
          ref={lcRef}
          d={LC}
          style={{ transformBox: 'view-box', transformOrigin: '72px 89px' }}
        />
        <path
          ref={rcRef}
          d={RC}
          style={{ transformBox: 'view-box', transformOrigin: '88px 89px' }}
        />
        <g
          ref={capgRef}
          style={{ transformBox: 'view-box', transformOrigin: '80px 88px' }}
        >
          <path
            ref={dimRef}
            d={CAP}
            fill={ORANGE}
            opacity={effectiveMode === 'expired' ? 0.12 : 0.22}
          />
          <path d={CAP} fill={effectiveMode === 'static' ? '#eb7c15' : `url(#${lightId})`} clipPath={`url(#${clipId})`} />
        </g>
        {withRing && (
          <circle
            ref={ringRef}
            cx="80"
            cy="118"
            r="8"
            fill="none"
            stroke="#f49533"
            strokeWidth="2.2"
            opacity="0"
          />
        )}
      </g>
    </svg>
  );
}
