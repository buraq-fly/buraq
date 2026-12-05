// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import '../styles/stage.css';

/** What the page is doing, as the backdrop shows it. */
export type Scene = 'idle' | 'out' | 'in' | 'arrive' | 'closed';

/**
 * One evening panorama, shown as four stills: the valley, the road, the cottage at night and a
 * shut gate. Nothing moves while a scene holds. When the scene changes, the panorama slides on
 * to the next still once, as a single transform the compositor runs, and then stops; going back
 * is a short fade. No video, no frame loop, nothing that keeps the processor or the GPU busy
 * during a long transfer.
 */
const STILL: Record<Scene, string> = {
  idle: 'idle',
  out: 'travel',
  in: 'travel',
  arrive: 'arrive-end',
  closed: 'closed-end',
};
/** How far along the journey each still sits: moving forward slides, moving back fades. */
const PLACE: Record<string, number> = { idle: 0, travel: 1, 'closed-end': 1, 'arrive-end': 2 };
/** Matches `.backdrop-slide` and `.backdrop-fade` in stage.css, plus a little to spare. */
const MOVE_MS = 1300;

/** The build names each still after its content, so no cache can serve an old one in its place. */
const FILES = import.meta.glob<string>('../stage/*.webp', { query: '?url', import: 'default', eager: true });
const url = (still: string, wide: boolean) => FILES[`../stage/${still}${wide ? '' : '-1280'}.webp`];

/** Whether this screen gets the full-size stills. */
function isWide() {
  return innerWidth * Math.min(2, devicePixelRatio || 1) > 1500;
}

/** The first still, for the loading cover to wait on. */
export function firstStill() {
  return url(STILL.idle, isWide());
}

function still() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** The evening valley behind sending and receiving. Decoration only, hidden from assistive technology. */
export function Backdrop({ scene }: { scene: Scene }) {
  const [wide] = useState(isWide);
  const [shown, setShown] = useState(STILL[scene]);
  const [leaving, setLeaving] = useState<{ still: string; how: 'slide' | 'fade' } | null>(null);
  const current = useRef(shown);

  useEffect(() => {
    const next = STILL[scene];
    if (next === current.current) return;
    let live = true;
    let timer = 0;
    const from = current.current;
    current.current = next;
    // Decode the next still before it moves in, so it never arrives half drawn.
    const img = new Image();
    img.src = url(next, wide);
    void img
      .decode()
      .catch(() => {})
      .then(() => {
        if (!live) return;
        setShown(next);
        if (still()) return setLeaving(null);
        setLeaving({ still: from, how: PLACE[next] > PLACE[from] ? 'slide' : 'fade' });
        timer = window.setTimeout(() => live && setLeaving(null), MOVE_MS);
      });
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [scene, wide]);

  const how = leaving?.how;
  return (
    <div className={'backdrop' + (how ? ' backdrop-' + how : '')} aria-hidden="true">
      {leaving && (
        <img key={'from-' + leaving.still} className="backdrop-still from" src={url(leaving.still, wide)} alt="" decoding="async" />
      )}
      <img
        key={'to-' + shown}
        className={'backdrop-still' + (leaving ? ' to' : '')}
        src={url(shown, wide)}
        alt=""
        width={wide ? 1920 : 1280}
        height={wide ? 1080 : 720}
        decoding="async"
        fetchPriority="high"
      />
    </div>
  );
}
