// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect } from 'react';

/**
 * Hands the loading mark over to the header. The bird dips, climbs in an arc and shrinks onto
 * the logo's exact position while the page appears underneath. The page is usable from the
 * first frame of the flight.
 */
function land(cover: HTMLElement) {
  const mark = cover.querySelector<HTMLElement>('.boot-mark');
  const logo = document.querySelector<HTMLElement>('.brand .lanternwing');
  cover.classList.add('boot-done');
  if (!mark || !logo || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    cover.remove();
    return;
  }
  const from = mark.getBoundingClientRect();
  const to = logo.getBoundingClientRect();
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const end = to.width / from.width;
  const steps = 30;
  const frames: Keyframe[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // A short gather, then a long decelerating climb.
    const gather = Math.sin(Math.min(1, t / 0.26) * Math.PI) * 0.045;
    const go = Math.max(0, (t - 0.12) / 0.88);
    const e = 1 - Math.pow(1 - go * go * (3 - 2 * go), 2.1);
    const arc = Math.sin(Math.PI * e) * Math.min(90, Math.abs(dx) * 0.18);
    const x = dx * e;
    const y = dy * e + arc + gather * 260;
    const scale = 1 + (end - 1) * Math.pow(e, 0.85) - gather;
    const tilt = -15 * Math.sin(Math.PI * Math.pow(e, 0.8)) * Math.sign(-dx || 1);
    frames.push({
      transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) rotate(${tilt.toFixed(2)}deg) scale(${scale.toFixed(4)})`,
    });
  }
  const glow = mark.querySelector('.boot-glow');
  glow?.animate({ opacity: [getComputedStyle(glow).opacity, '0'] }, { duration: 620, fill: 'forwards' });
  // Settle every wing to the logo's resting pose before touchdown, so the swap is invisible.
  for (const part of mark.querySelectorAll<HTMLElement>('.boot-body, .boot-open > span, .boot-lamp > span')) {
    part.animate(
      { transform: [getComputedStyle(part).transform, 'none'] },
      { duration: 260, delay: 460, fill: 'forwards', easing: 'ease-in-out' },
    );
  }
  const flight = mark.animate(frames, { duration: 820, fill: 'forwards' });
  const done = () => cover.remove();
  flight.onfinish = done;
  flight.oncancel = done;
}

// The cover is in index.html, so it paints before the JS bundle or fonts arrive.
export function useBootScreen(ready: boolean, art?: string) {
  useEffect(() => {
    const cover = document.getElementById('boot-screen');
    if (!cover || !ready) return;
    let cancelled = false;
    let released = false;
    let frame = 0;
    const picture = art ? Object.assign(new Image(), { src: art }) : null;
    const assets = Promise.allSettled([
      picture?.decode(),
      document.fonts.load('500 16px "Rethink Sans Variable"'),
      document.fonts.load('italic 400 60px "Baskervville"'),
      document.fonts.ready,
    ]);
    const release = () => {
      if (cancelled || released) return;
      released = true;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          const root = document.getElementById('root')!;
          root.inert = false;
          root.removeAttribute('aria-busy');
          // Nothing can take focus while the page is inert.
          root.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true });
          land(cover);
        });
      });
    };
    // The interface remains usable if an optional art or font request stalls.
    const fallback = window.setTimeout(release, 6000);
    void assets.then(() => {
      clearTimeout(fallback);
      release();
    });
    return () => {
      cancelled = true;
      clearTimeout(fallback);
      cancelAnimationFrame(frame);
    };
  }, [ready, art]);
}
