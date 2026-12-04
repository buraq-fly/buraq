// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import '../styles/stage.css';

/** What the page is doing, as the backdrop shows it. */
export type Scene = 'idle' | 'out' | 'in' | 'arrive' | 'closed';

/**
 * The film is one long evening panorama cut into clips. Each clip ends on the exact frame the
 * next one starts with, so moving along it is only a matter of starting the right clip at the
 * right moment; all motion, the camera's included, is in the film itself.
 *
 *   idle     loop at the valley
 *   go       the valley slides away and the camera picks up speed onto the road
 *   travel   loop on the road while something is sent or received
 *   landK    from travel second 4K, the road slides on to a cottage and the sun sets
 *   nightK   loop at the cottage after landK
 *   closed   from the valley, to a shut gate in a grey evening
 */
type Clip = 'idle' | 'go' | 'travel' | 'closed' | `land${0 | 1 | 2}` | `night${0 | 1 | 2}`;

const LOOPS: ReadonlySet<Clip> = new Set<Clip>(['idle', 'travel', 'night0', 'night1', 'night2']);
const TRAVEL_SECONDS = 12;
const LANDINGS = 3;
const FRAME = 1 / 24;
/** A crossfade between clips that do not meet frame for frame. */
const FADE_MS = 800;
/** A handoff between clips that do meet; long enough to hide a frame of timing. */
const MEET_MS = 160;

/** The still that stands for each scene when the film is not playing. */
const STILL: Record<Scene, string> = {
  idle: 'idle',
  out: 'idle',
  in: 'idle',
  arrive: 'arrive-end',
  closed: 'closed-end',
};

/**
 * Every clip and still, by file name. The build names each after its content, so a changed film
 * gets a new address and no cache anywhere can serve the old one in its place.
 */
const FILES = import.meta.glob<string>('../stage/*.{mp4,webp}', { query: '?url', import: 'default', eager: true });
const file = (name: string) => FILES[`../stage/${name}`];

function stillUrl(scene: Scene, wide: boolean) {
  return file(`${STILL[scene]}${wide ? '' : '-1280'}.webp`);
}

/** Whether this screen gets the full-size film and stills. */
function isWide() {
  return innerWidth * Math.min(2, devicePixelRatio || 1) > 1500;
}

/** The first still, for the loading cover to wait on. */
export function firstStill() {
  return stillUrl('idle', isWide());
}

/** Whether to play film at all: not for reduced motion or data saving. */
function filmAllowed() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return !matchMedia('(prefers-reduced-motion: reduce)').matches && !connection?.saveData;
}

type FrameVideo = HTMLVideoElement;
/** Per-frame callbacks on the video itself, where the browser has them (not every one does yet). */
const frameCallbacks = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

/**
 * The evening valley behind sending and receiving. Two video elements take turns: the one in
 * front plays, the other loads what comes next. It is decoration only, so it is hidden from
 * assistive technology, and it never animates anything but the opacity of a handoff.
 */
export function Backdrop({ scene }: { scene: Scene }) {
  const slots = [useRef<FrameVideo>(null), useRef<FrameVideo>(null)];
  const [front, setFront] = useState<0 | 1 | null>(null);
  const [back, setBack] = useState<0 | 1 | null>(null);
  const [fade, setFade] = useState(FADE_MS);
  const [wide] = useState(isWide);
  const [film] = useState(filmAllowed);
  const ctl = useRef<ReturnType<typeof director> | null>(null);

  function director() {
    const state = {
      clip: null as Clip | null,
      front: null as 0 | 1 | null,
      want: scene,
      job: 0,
      swaps: 0,
      /** When the clip behind has finished fading out and its element may load another. */
      freeAt: 0,
      cancels: [] as (() => void)[],
    };
    const video = (slot: 0 | 1) => slots[slot].current;

    /** Stops whatever was scheduled: loads, waits for an end or for a meeting frame. */
    const cancel = () => {
      state.job++;
      for (const c of state.cancels.splice(0)) c();
    };

    const load = (slot: 0 | 1, clip: Clip) =>
      new Promise<FrameVideo | null>((resolve) => {
        const v = video(slot);
        if (!v) return resolve(null);
        const done = (ok: boolean) => () => {
          v.removeEventListener('canplay', yes);
          v.removeEventListener('error', no);
          resolve(ok ? v : null);
        };
        const yes = done(true);
        const no = done(false);
        state.cancels.push(no);
        v.addEventListener('canplay', yes);
        v.addEventListener('error', no);
        v.loop = LOOPS.has(clip);
        v.src = file(`${clip}-${wide ? 1920 : 1280}.mp4`);
        v.load();
      });

    /** Resolves when the video ends, or false when the plan changes first. */
    const ended = (v: FrameVideo) =>
      new Promise<boolean>((resolve) => {
        if (v.ended) return resolve(true);
        const finish = (ok: boolean) => () => {
          v.removeEventListener('ended', yes);
          resolve(ok);
        };
        const yes = finish(true);
        state.cancels.push(finish(false));
        v.addEventListener('ended', yes);
      });

    /** Resolves just before the travel loop, last seen at second `from`, shows second `at`, or false. */
    const reaches = (v: FrameVideo, from: number, at: number) =>
      new Promise<boolean>((resolve) => {
        let last = from;
        let lap = 0;
        let handle = 0;
        let stopped = false;
        const check = (time: number) => {
          if (stopped) return;
          if (time < last - 1) lap += TRAVEL_SECONDS;
          last = time;
          if (lap + time + FRAME >= at - FRAME / 2) {
            stopped = true;
            return resolve(true);
          }
          schedule();
        };
        const schedule = () => {
          if (frameCallbacks) handle = v.requestVideoFrameCallback((_, m) => check(m.mediaTime));
          else handle = requestAnimationFrame(() => check(v.currentTime));
        };
        state.cancels.push(() => {
          stopped = true;
          if (frameCallbacks) v.cancelVideoFrameCallback(handle);
          else cancelAnimationFrame(handle);
          resolve(false);
        });
        schedule();
      });

    /** Loads a clip behind the one in front, waits for its moment, then brings it forward. */
    const show = async (clip: Clip, fadeMs: number, moment?: () => Promise<boolean>) => {
      const job = state.job;
      const slot: 0 | 1 = state.front === 0 ? 1 : 0;
      const busy = state.freeAt - performance.now();
      if (busy > 0) await new Promise((r) => window.setTimeout(r, busy));
      if (job !== state.job) return;
      const v = await load(slot, clip);
      if (!v || job !== state.job) return;
      if (moment && !(await moment())) return;
      if (job !== state.job) return;
      try {
        await v.play();
      } catch {
        return; // Autoplay refused: the still or the last clip stays.
      }
      if (job !== state.job) return void v.pause();
      const old = state.front === null ? null : video(state.front);
      state.front = slot;
      state.clip = clip;
      // The new clip comes in on top; the old one stays whole beneath it until covered.
      const swap = ++state.swaps;
      state.freeAt = performance.now() + fadeMs + 150;
      setFade(fadeMs);
      setBack(old ? (slot === 0 ? 1 : 0) : null);
      setFront(slot);
      window.setTimeout(() => {
        if (state.swaps !== swap) return;
        old?.pause();
        setBack(null);
      }, fadeMs + 120);
      follow();
    };

    /** Schedules what comes after the clip in front, when the film carries on by itself. */
    const follow = () => {
      const c = state.clip;
      const v = state.front === null ? null : video(state.front);
      if (!c || !v) return;
      const want = state.want;
      if (c === 'go' && (want === 'out' || want === 'in' || want === 'arrive')) {
        void show(want === 'arrive' ? 'land0' : 'travel', 0, () => ended(v));
      } else if (c === 'travel' && want === 'arrive') {
        // Land from the next meeting point far enough ahead for the clip to load.
        const now = v.currentTime;
        const step = TRAVEL_SECONDS / LANDINGS;
        const at = Math.ceil((now + 1.2) / step) * step;
        const k = Math.round(at / step) % LANDINGS;
        void show(`land${k}` as Clip, MEET_MS, () => reaches(v, now, at));
      } else if (c.startsWith('land')) {
        void show(`night${c.slice(-1)}` as Clip, 0, () => ended(v));
      }
    };

    /** Decides what to show for the scene the page asks for. */
    const plan = (want: Scene) => {
      state.want = want;
      cancel();
      const c = state.clip;
      if (want === 'idle' || want === 'closed') {
        if (c !== want) void show(want, FADE_MS);
      } else if (want === 'out' || want === 'in') {
        if (c === 'go' || c === 'travel') follow();
        else void show('go', c === null || c === 'idle' ? FADE_MS / 2 : FADE_MS);
      } else if (c === 'go' || c === 'travel' || c?.startsWith('land') || c?.startsWith('night')) {
        follow();
      } else {
        // Arriving with nothing under way: straight to the cottage when the page opens on it.
        void show(c === null ? 'night0' : 'go', FADE_MS);
      }
    };

    const resume = () => {
      const v = state.front === null ? null : video(state.front);
      if (!v) return;
      if (document.hidden) v.pause();
      else if (v.loop || !v.ended) void v.play().catch(() => {});
    };

    return { plan, resume, cancel };
  }

  useEffect(() => {
    if (!film) return;
    if (ctl.current) {
      ctl.current.plan(scene);
      return;
    }
    // The first clip waits until the page has painted and settled, so it never competes with it.
    let started = false;
    const start = () => {
      started = true;
      ctl.current = director();
      ctl.current.plan(scene);
    };
    const idle = 'requestIdleCallback' in window;
    const timer = idle ? requestIdleCallback(start, { timeout: 2500 }) : window.setTimeout(start, 1200);
    return () => {
      if (started) return;
      if (idle) cancelIdleCallback(timer);
      else window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, film]);

  // Nothing plays in a background tab, and nothing is left waiting after the page goes.
  useEffect(() => {
    if (!film) return;
    const sync = () => ctl.current?.resume();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      ctl.current?.cancel();
    };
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
            className={'backdrop-film' + (front === i ? ' front' : back === i ? ' back' : '')}
            style={{ transitionDuration: `${fade}ms` }}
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
