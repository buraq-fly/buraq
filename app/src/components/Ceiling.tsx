// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';
import { ArrowRight } from 'lucide-react';
import { follow } from '../lib/navigation';
import { Lanternwing, type LanternDrive } from './Lanternwing';
import { gbText, usePlans } from '../lib/plans';

export type Station = 'start' | 'free' | 'pro';

/** Heights in the 1000 × 460 picture. Each station is one rung of transfer size. */
const stations: Record<Station, { x: number; y: number }> = {
  start: { x: 588, y: 336 },
  free: { x: 712, y: 228 },
  pro: { x: 852, y: 96 },
};
const order: Station[] = ['start', 'free', 'pro'];
const route = 'M455 404 C512 404 538 356 588 336 C640 315 660 262 712 228 C770 190 790 134 852 96';

/** The plan as altitude: where this account can fly today, and what is above it. */
export function Ceiling({ here, starter, upgradeHref }: {
  here: Station;
  starter: boolean;
  upgradeHref: string;
}) {
  const plans = usePlans();
  const drive = useRef<LanternDrive>({ effort: 0, sway: 0 });
  const flyer = useRef<HTMLDivElement>(null);
  const at = here;
  const was = useRef(at);

  // The climb follows the drawn route, beating harder on the way up.
  useEffect(() => {
    const el = flyer.current;
    if (!el || was.current === at) return;
    const up = order.indexOf(at) > order.indexOf(was.current);
    was.current = at;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const started = performance.now();
    let frame = 0;
    const beat = (now: number) => {
      const t = Math.min(1, (now - started) / 1150);
      drive.current.effort = Math.sin(Math.PI * t) * (up ? 1 : 0.3);
      drive.current.sway = Math.sin(Math.PI * t) * (up ? 13 : -9);
      if (t < 1) frame = requestAnimationFrame(beat);
    };
    frame = requestAnimationFrame(beat);
    return () => cancelAnimationFrame(frame);
  }, [at]);

  const names: Record<Station, string> = {
    start: starter ? 'First week' : 'Guest',
    free: 'Free',
    pro: 'Pro',
  };
  const start = starter ? plans?.firstWeek : plans?.anonymous;
  const reach = order.indexOf(at);
  if (!plans?.free || !plans.pro || !start) return null;
  const sizes: Record<Station, number> = { start: start.size, free: plans.free.size, pro: plans.pro.size };
  const pro = plans.pro;

  return (
    <div className="ceiling">
      <svg aria-hidden="true" viewBox="0 0 1000 460" preserveAspectRatio="none">
        {order.map((key) => (
          <line
            key={key}
            className={'ceiling-level' + (key === at ? ' on' : '')}
            x1="540"
            x2="1000"
            y1={stations[key].y}
            y2={stations[key].y}
          />
        ))}
        <path className="ceiling-route" d={route} />
      </svg>
      <svg
        aria-hidden="true"
        className="ceiling-flown"
        viewBox="0 0 1000 460"
        preserveAspectRatio="none"
        style={{ clipPath: `inset(0 ${100 - stations[at].x / 10}% 0 0)` }}
      >
        <path d={route} />
      </svg>
      {order.map((key, i) => {
        const className =
          'ceiling-label' + (key === at ? ' on' : '') + (i <= reach ? ' reached' : '');
        const style = { top: `${stations[key].y / 4.6}%` };
        const text = (
          <>
            <strong>{sizes[key]} GB</strong>
            {names[key]}
          </>
        );
        return key === 'pro' && here !== 'pro' ? (
          <a
            key={key}
            className={className + ' is-link'}
            style={style}
            href={upgradeHref}
            aria-label={`Upgrade to Pro for ${gbText(pro.size)} transfers`}
            onClick={(e) => follow(e, upgradeHref)}
          >
            {text}
            <ArrowRight size={15} aria-hidden="true" />
          </a>
        ) : (
          <span key={key} className={className} style={style} aria-hidden="true">
            {text}
          </span>
        );
      })}
      <div
        ref={flyer}
        aria-hidden="true"
        className="ceiling-flyer"
        style={{ left: `${stations[at].x / 10}%`, top: `${stations[at].y / 4.6}%` }}
      >
        <i />
        <Lanternwing mode="idle" withGlow={false} drive={drive} />
      </div>
    </div>
  );
}
