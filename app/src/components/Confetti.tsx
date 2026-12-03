// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';

/**
 * A short burst of confetti, once, for a new Pro member. One canvas and about a hundred flat
 * pieces, so it holds 60 fps on a weak GPU. Nothing moves when the person prefers less motion.
 */
export function Confetti() {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const width = innerWidth,
      height = innerHeight;
    el.width = width * ratio;
    el.height = height * ratio;
    ctx.scale(ratio, ratio);
    const style = getComputedStyle(document.documentElement);
    const palette = ['--accent', '--warm', '--brand']
      .map((name) => style.getPropertyValue(name).trim())
      .filter(Boolean)
      .concat(['#e9a23b', '#6f9fd8', '#d9637a']);
    const count = width < 600 ? 70 : 110;
    const pieces = Array.from({ length: count }, (_, i) => {
      const left = i % 2 === 0;
      // Two bursts from the bottom corners, aimed in and up so they peak in the upper third.
      const rise = Math.sqrt(2 * 0.32 * height * (0.45 + Math.random() * 0.35)) * 1.2;
      return {
        x: left ? width * 0.06 : width * 0.94,
        y: height + 10,
        vx: (left ? 1 : -1) * (2 + Math.random() * 8) * Math.min(1, width / 900),
        vy: -rise,
        w: 6 + Math.random() * 6,
        h: 3 + Math.random() * 4,
        spin: Math.random() * Math.PI,
        turn: (Math.random() - 0.5) * 0.3,
        color: palette[i % palette.length],
      };
    });
    let frame = 0;
    const started = performance.now();
    const last = { t: started };
    const draw = (now: number) => {
      const step = Math.min((now - last.t) / 16.7, 3);
      last.t = now;
      const age = now - started;
      ctx.clearRect(0, 0, width, height);
      ctx.globalAlpha = age > 2600 ? Math.max(0, 1 - (age - 2600) / 900) : 1;
      for (const p of pieces) {
        p.vy += 0.32 * step;
        p.vx *= 0.985 ** step;
        p.vy *= 0.985 ** step;
        p.x += p.vx * step;
        p.y += p.vy * step;
        p.spin += p.turn * step;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.spin);
        ctx.scale(1, Math.cos(p.spin * 2));
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
      if (age < 3500) frame = requestAnimationFrame(draw);
      else ctx.clearRect(0, 0, width, height);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  return <canvas ref={canvas} className="confetti" aria-hidden="true" />;
}
