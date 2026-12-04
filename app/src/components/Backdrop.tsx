// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import '../styles/stage.css';

/** The parts of the evening film. Loops run while something is under way; the others play once and hold. */
export type Scene = 'idle' | 'out' | 'in' | 'arrive' | 'closed';

const LOOPS: ReadonlySet<Scene> = new Set(['idle', 'out', 'in']);

/** The still that stands for each scene when the film is not playing. */
const STILL: Record<Scene, string> = {
  idle: 'idle',
  out: 'idle',
  in: 'idle',
  arrive: 'arrive-end',
  closed: 'closed-end',
};

function stillUrl(scene: Scene, wide: boolean) {
  return `/stage/${STILL[scene]}${wide ? '' : '-1280'}.webp`;
}

/** Whether this screen gets the full-size film and stills. */
function isWide() {
  return innerWidth * Math.min(2, devicePixelRatio || 1) > 1500;
}

/** The first still, for the loading cover to wait on. */
export function firstStill() {
  return stillUrl('idle', isWide());
}

/** Whether to play film at all: not for reduced motion, data saving or a hidden first load. */
function filmAllowed() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return !matchMedia('(prefers-reduced-motion: reduce)').matches && !connection?.saveData;
}

/**
 * The evening valley behind sending and receiving. Each state plays its own short scene: a calm loop
 * while waiting, weather moving while bytes travel, a sunset when the link is ready or the file is
 * saved, a grey evening when a link has closed. Two video elements trade places so a change of scene
 * crossfades instead of cutting. It is decoration only, so it is hidden from assistive technology.
 */
export function Backdrop({ scene }: { scene: Scene }) {
  const slots = [useRef<HTMLVideoElement>(null), useRef<HTMLVideoElement>(null)];
  const [front, setFront] = useState<0 | 1 | null>(null);
  const [wide] = useState(isWide);
  const [film] = useState(filmAllowed);
  const showing = useRef<Scene | null>(null);
  const frontRef = useRef<0 | 1 | null>(null);
  frontRef.current = front;

  useEffect(() => {
    if (!film || showing.current === scene) return;
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      const next: 0 | 1 = frontRef.current === 0 ? 1 : 0;
      const video = slots[next].current;
      if (!video) return;
      video.loop = LOOPS.has(scene);
      video.src = `/stage/${scene}-${wide ? 1920 : 1280}.mp4`;
      video.currentTime = 0;
      const ready = () => {
        if (cancelled) return;
        void video.play().then(() => {
          if (cancelled) return;
          showing.current = scene;
          setFront(next);
          // The old scene keeps playing under the fade, then rests.
          const old = slots[next === 0 ? 1 : 0].current;
          window.setTimeout(() => {
            if (frontRef.current === next) old?.pause();
          }, 900);
        }).catch(() => {
          /* Autoplay refused: the still stays. */
        });
      };
      video.addEventListener('canplay', ready, { once: true });
      video.load();
    };
    // The first scene waits until the page has painted and settled, so it never competes with it.
    if (showing.current === null) {
      const idle = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      const timer = idle ? idle(start, { timeout: 2500 }) : window.setTimeout(start, 1200);
      return () => {
        cancelled = true;
        if (!idle) window.clearTimeout(timer);
      };
    }
    start();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, film, wide]);

  // Nothing plays in a background tab.
  useEffect(() => {
    if (!film) return;
    const sync = () => {
      const video = frontRef.current === null ? null : slots[frontRef.current].current;
      if (!video) return;
      if (document.hidden) video.pause();
      else if (video.loop || !video.ended) void video.play().catch(() => {});
    };
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [film]);

  return (
    <div className="backdrop" aria-hidden="true">
      <img
        className={'backdrop-still' + (front !== null && film ? ' under' : '')}
        src={stillUrl(film ? 'idle' : scene, wide)}
        alt=""
        width={wide ? 1920 : 1280}
        height={wide ? 1080 : 720}
        decoding="async"
        fetchPriority="high"
      />
      {film &&
        slots.map((ref, i) => (
          <video
            key={i}
            ref={ref}
            className={'backdrop-film' + (front === i ? ' front' : '')}
            muted
            playsInline
            preload="none"
            disablePictureInPicture
            disableRemotePlayback
            controlsList="nodownload noplaybackrate noremoteplayback"
            onContextMenu={(e) => e.preventDefault()}
          />
        ))}
    </div>
  );
}
