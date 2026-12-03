// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';
import { Lanternwing, type LanternDrive } from './Lanternwing';

/**
 * Covers the page while files are held over it. The Lanternwing hovers above the pointer with its
 * lamp out, and lights it when they are let go. It only exists, and only animates, during a drag.
 */
export function DropSky({ taken, more, limit }: { taken: boolean; more: boolean; limit?: string }) {
  const bird = useRef<HTMLDivElement>(null);
  const drive = useRef<LanternDrive>({ effort: 0.3, sway: 0 });
  const leaving = useRef(taken);
  leaving.current = taken;

  useEffect(() => {
    const el = bird.current!;
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const aim = { x: innerWidth / 2, y: innerHeight * 0.36 };
    const at = { ...aim, y: innerHeight + 120 };
    const v = { x: 0, y: 0 };
    let frame = 0;
    let last = performance.now();
    const place = (tilt: number) => {
      el.style.transform = `translate3d(${at.x.toFixed(1)}px,${at.y.toFixed(1)}px,0) rotate(${tilt.toFixed(2)}deg)`;
    };
    if (still) {
      at.y = aim.y;
      place(0);
      return;
    }
    const follow = (e: DragEvent) => {
      aim.x = e.clientX;
      aim.y = Math.max(90, e.clientY - 92);
    };
    const step = (now: number) => {
      const dt = Math.min(0.032, (now - last) / 1000);
      last = now;
      // Taking the parcel, it dips under the weight and climbs away.
      const goalY = leaving.current ? -160 : aim.y + Math.sin(now / 420) * 5;
      const pull = leaving.current ? 26 : 70;
      const ax = (aim.x - at.x) * pull - v.x * 13;
      v.x += ax * dt;
      v.y += ((goalY - at.y) * pull - v.y * (leaving.current ? 5 : 13)) * dt;
      at.x += v.x * dt;
      at.y += v.y * dt;
      drive.current.effort = Math.min(1, 0.25 + Math.hypot(v.x, v.y) / 700);
      drive.current.sway = Math.max(-20, Math.min(20, -ax * 0.006));
      place(Math.max(-24, Math.min(24, v.x * 0.03)));
      frame = requestAnimationFrame(step);
    };
    window.addEventListener('dragover', follow);
    frame = requestAnimationFrame(step);
    return () => {
      window.removeEventListener('dragover', follow);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className={'drop-sky' + (taken ? ' taken' : '')} aria-hidden="true">
      <div className="drop-words">
        <strong>
          {more ? 'Add' : 'Let'} <em>{more ? 'these too.' : 'go.'}</em>
        </strong>
        <span>Anywhere on this page. {limit && `Up to ${limit}. `}Encrypted before it leaves.</span>
      </div>
      <div className="drop-bird" ref={bird}>
        <i />
        <Lanternwing mode={taken ? 'ready' : 'sending'} fill={0.06} drive={drive} withGlow={false} />
      </div>
    </div>
  );
}
