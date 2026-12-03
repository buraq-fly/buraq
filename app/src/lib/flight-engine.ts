// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { RefObject } from 'react';
import type { LanternDrive } from '../components/Lanternwing';
import type { FlightState } from '../components/Flight';

/**
 * Choreographs one transfer. The same Lanternwing leaves its perch, flies to the stage and
 * comes home. Pages lift off the card, pass the point where they are sealed and arrive as
 * light. A recipient sees the reverse. Every moving part follows the bytes: when they stop,
 * the pages stop.
 */

export interface FlightGeometry {
  width: number;
  height: number;
  slotLeft: number;
  slotWidth: number;
  narrow: boolean;
  card: { x: number; y: number };
}

export interface FlightTarget {
  state: FlightState;
  progress: number;
  bytesPerSec: number;
  journey: boolean;
  receive: boolean;
  attentive: boolean;
}

interface Point {
  x: number;
  y: number;
}
interface Pose extends Point {
  scale: number;
  tilt: number;
}
interface Mote {
  age: number;
  life: number;
  a: Point;
  b: Point;
  c: Point;
  d: Point;
  seed: number;
  size: number;
  /** Where along the way the page is sealed into light, or the light opened into a page. */
  turn: number;
  opens: boolean;
}
interface Spark extends Point {
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
}
interface Star extends Point {
  size: number;
  seed: number;
}

const moving = (state: FlightState) =>
  state === 'preparing' || state === 'uploading' || state === 'downloading';
const landed = (state: FlightState) => state === 'ready' || state === 'received';
const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const smooth = (t: number) => t * t * (3 - 2 * t);
/** Leaves promptly, arrives gently. */
const glide = (t: number) => 1 - Math.pow(1 - smooth(Math.pow(t, 0.82)), 1.35);

function bezier(a: Point, b: Point, c: Point, d: Point, t: number): Point {
  const u = 1 - t;
  const k0 = u * u * u,
    k1 = 3 * u * u * t,
    k2 = 3 * u * t * t,
    k3 = t * t * t;
  return {
    x: a.x * k0 + b.x * k1 + c.x * k2 + d.x * k3,
    y: a.y * k0 + b.y * k1 + c.y * k2 + d.y * k3,
  };
}

function sprite(stops: [number, string][], size = 64) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  const fill = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [at, color] of stops) fill.addColorStop(at, color);
  g.fillStyle = fill;
  g.fillRect(0, 0, size, size);
  return canvas;
}

export class FlightEngine {
  private g: CanvasRenderingContext2D;
  private geo: FlightGeometry | null = null;
  private target: FlightTarget;
  private raf = 0;
  private last = 0;
  private time = 0;
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');

  private pose: Pose = { x: 0, y: 0, scale: 0.4, tilt: 0 };
  private velocity = { x: 0, y: 0, scale: 0, tilt: 0 };
  private placed = false;
  private leg: { t: number; life: number; a: Point; b: Point; c: Point; from: number } | null = null;
  private anchor = '';

  private night = 0;
  private shown = 0;
  private flow = 0;
  private stalled = 0;
  private owed = 0;
  private lastProgress = 0;
  private glow = 0;
  private motes: Mote[] = [];
  private sparks: Spark[] = [];
  private wake: Point[] = [];
  private stars: Star[] = [];
  private written: Record<string, string> = {};
  private unlit = false;

  private ember = sprite([
    [0, 'rgba(255,246,226,1)'],
    [0.16, 'rgba(255,196,120,.95)'],
    [0.42, 'rgba(240,134,36,.34)'],
    [1, 'rgba(219,110,11,0)'],
  ]);
  private halo = sprite(
    [
      [0, 'rgba(255,190,110,.72)'],
      [0.22, 'rgba(244,146,56,.36)'],
      [0.55, 'rgba(219,110,11,.11)'],
      [1, 'rgba(219,110,11,0)'],
    ],
    256,
  );

  constructor(
    private figure: HTMLElement,
    private canvas: HTMLCanvasElement,
    private bird: HTMLElement,
    private drive: RefObject<LanternDrive>,
    target: FlightTarget,
  ) {
    this.g = canvas.getContext('2d')!;
    this.target = target;
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) % 10000) / 10000;
    for (let i = 0; i < 110; i++) {
      this.stars.push({
        x: random(),
        y: Math.pow(random(), 1.5) * 0.52,
        size: 0.5 + random() * random() * 1.5,
        seed: random() * 20,
      });
    }
    this.raf = requestAnimationFrame(this.frame);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
  }

  measure(geo: FlightGeometry) {
    this.geo = geo;
    const ratio = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(geo.width * ratio),
      h = Math.round(geo.height * ratio);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.g.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (!this.leg) this.anchor = '';
  }

  set(target: FlightTarget) {
    const was = this.target;
    this.target = target;
    if (moving(target.state) && !moving(was.state)) {
      this.shown = 0;
      this.lastProgress = 0;
      this.owed = 0;
    }
    if (landed(target.state) && moving(was.state) && was.state !== 'preparing') this.celebrate();
  }

  private celebrate() {
    if (this.reduced.matches) return;
    const { x, y } = this.lamp();
    for (let i = 0; i < 64; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 70 + Math.random() * 300;
      this.sparks.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 60,
        age: -Math.random() * 0.08,
        life: 1.1 + Math.random() * 1.9,
        size: 5 + Math.random() * 12,
      });
    }
  }

  /** Where the parcel hangs below the bird. */
  private lamp(): Point {
    const size = this.birdSize() * this.pose.scale;
    const a = (this.pose.tilt * Math.PI) / 180;
    return { x: this.pose.x - Math.sin(a) * size * 0.22, y: this.pose.y + Math.cos(a) * size * 0.22 };
  }

  private birdSize() {
    return this.bird.offsetWidth || 200;
  }

  private resting(geo: FlightGeometry): Pose & { key: string } {
    const { state, journey, receive } = this.target;
    const { slotLeft, slotWidth, width, height, narrow } = geo;
    const mid = slotLeft + slotWidth / 2;
    const size = this.birdSize();
    const perched = clamp(width * 0.056, 52, 84) / size;
    if (state === 'expired' && !journey)
      return { key: 'shut', x: mid, y: height * 0.44, scale: narrow ? 0.62 : 0.66, tilt: 0 };
    if (journey && state === 'received')
      return narrow
        ? { key: 'home', x: width * 0.5, y: height * 0.34, scale: 0.8, tilt: 0 }
        : { key: 'home', x: slotLeft + slotWidth * 0.46, y: height * 0.5, scale: 0.6, tilt: 0 };
    if (journey)
      return {
        key: 'stage',
        x: mid,
        y: height * (narrow ? 0.36 : 0.37),
        scale: 1,
        tilt: 0,
      };
    return receive
      ? { key: 'perch', x: slotLeft + slotWidth * 0.35, y: height * 0.235, scale: perched, tilt: -16 }
      : { key: 'perch', x: slotLeft + slotWidth * 0.65, y: height * 0.215, scale: perched, tilt: 17 };
  }

  private chooseLeg(goal: Pose & { key: string }, geo: FlightGeometry) {
    const before = this.anchor;
    this.anchor = goal.key;
    if (!this.placed || this.reduced.matches) {
      this.pose = { x: goal.x, y: goal.y, scale: goal.scale, tilt: goal.tilt };
      this.velocity = { x: 0, y: 0, scale: 0, tilt: 0 };
      this.placed = true;
      this.leg = null;
      return;
    }
    if (!before) return;
    const side = this.target.receive ? -1 : 1;
    const a = { x: this.pose.x, y: this.pose.y };
    const reach = geo.narrow ? geo.width * 0.3 : geo.slotWidth * 0.32;
    let b: Point, c: Point, life: number;
    if (goal.key === 'stage') {
      // Drop off the perch, swoop through the valley and climb to the stage.
      b = { x: a.x + side * reach * 0.62, y: a.y + geo.height * 0.34 };
      c = { x: goal.x - side * reach * 1.15, y: goal.y + geo.height * 0.42 };
      life = 1.55;
    } else if (goal.key === 'home') {
      // One unhurried turn down towards the lit windows.
      b = { x: a.x + reach * 0.5, y: a.y - geo.height * 0.14 };
      c = { x: goal.x + reach * 1.1, y: goal.y - geo.height * 0.2 };
      life = 1.9;
    } else {
      b = { x: a.x + (goal.x - a.x) * 0.2, y: a.y - geo.height * 0.12 };
      c = { x: goal.x - side * reach * 0.4, y: goal.y + geo.height * 0.1 };
      life = 1.15;
    }
    this.leg = { t: 0, life, a, b, c, from: this.pose.scale };
    this.wake = [];
  }

  private emit(geo: FlightGeometry, dt: number) {
    const { state, receive, journey, progress, bytesPerSec } = this.target;
    if (!journey || !moving(state)) {
      this.flow += (0 - this.flow) * (1 - Math.exp(-5 * dt));
      return;
    }
    // Bytes drive the stream. A quiet connection empties the sky within a second or so.
    this.stalled = progress > this.lastProgress + 1e-5 ? 0 : this.stalled + dt;
    this.lastProgress = Math.max(this.lastProgress, progress);
    const rate =
      state === 'preparing' ? 5 : 6 + 4.4 * Math.log2(1 + bytesPerSec / 160_000);
    const want = this.stalled > 0.9 && state !== 'preparing' ? 0 : Math.min(34, rate);
    this.flow += (want - this.flow) * (1 - Math.exp(-3 * dt));
    this.owed += this.flow * dt;
    while (this.owed >= 1 && this.motes.length < 150) {
      this.owed -= 1;
      this.motes.push(receive ? this.arrival(geo) : this.departure(geo));
    }
    if (this.motes.length >= 150) this.owed = 0;
  }

  private departure(geo: FlightGeometry): Mote {
    const r = Math.random,
      lamp = this.lamp();
    const a = geo.narrow
      ? { x: geo.width * (0.12 + r() * 0.76), y: geo.height * (0.64 + r() * 0.06) }
      : { x: geo.card.x - 16, y: geo.card.y + (r() - 0.5) * 150 };
    const span = geo.narrow ? geo.width * 0.4 : lamp.x - a.x;
    return {
      age: 0,
      life: 1.7 + r() * 1.1,
      a,
      b: geo.narrow
        ? { x: a.x + (r() - 0.5) * span * 0.5, y: geo.height * 0.6 }
        : { x: a.x + span * 0.45, y: a.y + 40 + (r() - 0.35) * 120 },
      c: { x: lamp.x - span * (0.16 + r() * 0.12), y: lamp.y + 70 + r() * 90 },
      d: lamp,
      seed: r() * 10,
      size: 8 + r() * 6,
      turn: 0.4 + r() * 0.12,
      opens: false,
    };
  }

  private arrival(geo: FlightGeometry): Mote {
    const r = Math.random,
      lamp = this.lamp();
    // Sealed light drifts in from the sky for a while, then leaves the lantern as pages.
    if (r() < 0.52) {
      const a = { x: geo.width * (0.72 + r() * 0.34), y: -14 - r() * 20 };
      return {
        age: 0,
        life: 1.9 + r() * 1.1,
        a,
        b: { x: a.x - 20 - r() * 80, y: geo.height * 0.2 },
        c: { x: lamp.x + 60 + r() * 110, y: lamp.y - 30 + (r() - 0.5) * 120 },
        d: lamp,
        seed: r() * 10,
        size: 8 + r() * 6,
        turn: -1,
        opens: false,
      };
    }
    const d = geo.narrow
      ? { x: geo.width * (0.12 + r() * 0.76), y: geo.height * (0.66 + r() * 0.05) }
      : { x: geo.card.x - 22, y: geo.card.y + (r() - 0.5) * 120 };
    return {
      age: 0,
      life: 1.6 + r() * 0.9,
      a: lamp,
      b: { x: lamp.x - 30 - r() * 60, y: lamp.y + 60 + r() * 60 },
      c: geo.narrow
        ? { x: d.x, y: geo.height * 0.58 }
        : { x: d.x + 130 + r() * 60, y: d.y + 46 + (r() - 0.3) * 80 },
      d,
      seed: r() * 10,
      size: 8 + r() * 6,
      turn: 0.3 + r() * 0.12,
      opens: true,
    };
  }

  private write(key: string, value: string) {
    if (this.written[key] === value) return;
    this.written[key] = value;
    this.figure.style.setProperty(key, value);
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    const dt = clamp((now - (this.last || now)) / 1000, 0.001, 0.05);
    this.last = now;
    this.time += dt;
    const geo = this.geo;
    if (!geo || geo.width < 2 || geo.height < 2) return;
    const still = this.reduced.matches;
    const { state, journey, receive, attentive } = this.target;

    /* ── Flight ── */
    const goal = this.resting(geo);
    if (goal.key !== this.anchor) this.chooseLeg(goal, geo);
    let aim: Pose = goal;
    let pull = 46,
      drag = 12.5;
    if (this.leg) {
      const leg = this.leg;
      leg.t = Math.min(1, leg.t + dt / leg.life);
      const t = glide(leg.t);
      const at = bezier(leg.a, leg.b, leg.c, goal, t);
      aim = {
        ...at,
        scale: leg.from + (goal.scale - leg.from) * smooth(Math.pow(leg.t, 1.35)),
        tilt: goal.tilt * smooth(leg.t),
      };
      pull = 130;
      drag = 21;
      if (leg.t >= 1) this.leg = null;
    } else if (!still) {
      // A gentle figure of eight, so the stage never looks frozen between bytes.
      const breadth = goal.key === 'perch' ? 3 : goal.key === 'shut' ? 0 : 8;
      aim = {
        ...goal,
        x: goal.x + Math.sin(this.time * 0.62) * breadth - (attentive && goal.key === 'perch' ? 16 : 0),
        y:
          goal.y +
          Math.sin(this.time * 1.24) * breadth * 0.5 -
          (goal.key === 'stage' && moving(state) ? this.shown * geo.height * 0.03 : 0) +
          (attentive && goal.key === 'perch' ? 10 : 0),
      };
    }
    if (still) {
      this.pose = { x: goal.x, y: goal.y, scale: goal.scale, tilt: goal.tilt };
    } else {
      const v = this.velocity,
        p = this.pose;
      const ax = (aim.x - p.x) * pull - v.x * drag;
      v.x += ax * dt;
      v.y += ((aim.y - p.y) * pull - v.y * drag) * dt;
      v.scale += ((aim.scale - p.scale) * pull - v.scale * drag) * dt;
      const bank = clamp(v.x * 0.055, -30, 30) + aim.tilt;
      v.tilt += ((bank - p.tilt) * 70 - v.tilt * 13) * dt;
      p.x += v.x * dt;
      p.y += v.y * dt;
      p.scale += v.scale * dt;
      p.tilt += v.tilt * dt;
      const speed = Math.hypot(v.x, v.y);
      const drive = this.drive.current;
      const effort = clamp(speed / 620) + (attentive && goal.key === 'perch' ? 0.35 : 0);
      drive.effort += (effort - drive.effort) * (1 - Math.exp(-9 * dt));
      const sway = clamp(-ax * 0.008 - v.x * 0.012, -20, 20) + Math.sin(this.time * 1.9) * 1.6;
      drive.sway += (sway - drive.sway) * (1 - Math.exp(-5 * dt));
      if (this.leg || speed > 160) {
        this.wake.push(this.lamp());
        if (this.wake.length > 34) this.wake.shift();
      } else if (this.wake.length) this.wake.splice(0, 2);
    }
    const size = this.birdSize();
    this.bird.style.transform =
      `translate3d(${(this.pose.x - size / 2).toFixed(2)}px,${(this.pose.y - size / 2).toFixed(2)}px,0)` +
      ` rotate(${this.pose.tilt.toFixed(2)}deg) scale(${Math.max(0.05, this.pose.scale).toFixed(4)})`;

    /* ── Sky: a sender watches night fall, a recipient watches the valley warm up ── */
    const done = landed(state);
    const aimShown = done ? 1 : moving(state) ? this.target.progress : state === 'expired' ? 0 : 1;
    this.shown = still ? aimShown : this.shown + (aimShown - this.shown) * (1 - Math.exp(-9 * dt));
    const nightfall = !journey
      ? state === 'expired'
        ? 0.94
        : 0
      : state === 'expired'
        ? 1
        : receive
          ? 0.92 - 0.34 * smooth(this.shown)
          : 0.5 + 0.28 * smooth(this.shown);
    this.night = still
      ? nightfall
      : this.night + (nightfall - this.night) * (1 - Math.exp(-2.6 * dt));
    this.write('--night', this.night.toFixed(3));
    this.write('--shown', this.shown.toFixed(4));
    this.write('--home', (receive && journey ? smooth(this.shown) : 0).toFixed(3));

    /* ── Light ── */
    const g = this.g;
    // A waiting sky has no light in it. Leaving the layer out entirely spares a slow GPU the blend.
    const dark =
      still ||
      (this.night <= 0.1 &&
        this.glow <= 0.01 &&
        !(journey && state !== 'expired') &&
        this.wake.length <= 2 &&
        !this.motes.length &&
        !this.sparks.length &&
        !moving(state));
    if (dark !== this.unlit) {
      this.unlit = dark;
      g.clearRect(0, 0, geo.width, geo.height);
      this.canvas.style.visibility = dark ? 'hidden' : '';
    }
    if (dark) return;
    g.clearRect(0, 0, geo.width, geo.height);
    g.globalCompositeOperation = 'lighter';

    if (this.night > 0.1) {
      const shine = clamp((this.night - 0.25) / 0.6);
      g.fillStyle = '#fff3e2';
      for (const star of this.stars) {
        const twinkle = 0.55 + 0.45 * Math.sin(this.time * 1.1 + star.seed * 3);
        g.globalAlpha = shine * twinkle * (1 - star.y * 1.5) * (star.size > 1.2 ? 0.95 : 0.62);
        const r = star.size;
        g.fillRect(star.x * geo.width - r / 2, star.y * geo.height - r / 2, r, r);
        if (r > 1.5) {
          g.globalAlpha *= 0.28;
          g.drawImage(this.ember, star.x * geo.width - 7, star.y * geo.height - 7, 14, 14);
        }
      }
    }

    const lit = journey && state !== 'expired' ? 0.2 + 0.8 * this.shown : 0;
    this.glow += (lit - this.glow) * (1 - Math.exp(-4 * dt));
    const lamp = this.lamp();
    if (this.glow > 0.01) {
      const flicker = 1 + 0.035 * Math.sin(this.time * 7.3) + 0.025 * Math.sin(this.time * 11.9);
      const r = (110 + 230 * this.glow) * (0.45 + 0.55 * this.pose.scale) * flicker;
      g.globalAlpha = clamp(0.3 + 0.6 * this.glow);
      g.drawImage(this.halo, lamp.x - r, lamp.y - r, r * 2, r * 2);
    }

    if (this.wake.length > 2) {
      g.lineCap = 'round';
      for (let i = 1; i < this.wake.length; i++) {
        const k = i / this.wake.length;
        g.globalAlpha = k * k * 0.6;
        g.strokeStyle = '#f7a24a';
        g.lineWidth = 0.6 + k * 5 * this.pose.scale;
        g.beginPath();
        g.moveTo(this.wake[i - 1].x, this.wake[i - 1].y);
        g.lineTo(this.wake[i].x, this.wake[i].y);
        g.stroke();
      }
    }

    this.emit(geo, dt);
    this.drawMotes(dt, lamp);
    this.drawSparks(dt);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
  };

  private drawMotes(dt: number, lamp: Point) {
    const g = this.g;
    this.motes = this.motes.filter((mote) => (mote.age += dt) < mote.life);
    for (const mote of this.motes) {
      const raw = mote.age / mote.life;
      const t = mote.opens ? 1 - Math.pow(1 - raw, 1.5) : Math.pow(raw, 1.35);
      // The stream keeps hold of the bird while it hovers.
      const at = mote.opens
        ? bezier(mote.a, mote.b, mote.c, mote.d, t)
        : bezier(mote.a, mote.b, mote.c, lamp, t);
      const flutter = Math.sin(mote.age * 4 + mote.seed) * 7 * Math.sin(Math.PI * raw);
      const x = at.x,
        y = at.y + flutter;
      const edge = Math.min(1, raw * 7, (1 - raw) * (mote.opens ? 5 : 14));
      const turned = clamp((raw - mote.turn) / 0.09);
      const page = mote.turn < 0 ? 0 : mote.opens ? turned : 1 - turned;
      if (page > 0.01) {
        const spin = mote.age * 2.4 + mote.seed;
        g.save();
        g.translate(x, y);
        g.rotate(Math.sin(mote.age * 1.7 + mote.seed) * 0.55 - 0.15);
        g.scale(page * (0.35 + 0.65 * Math.abs(Math.cos(spin))), page);
        g.globalCompositeOperation = 'source-over';
        const w = mote.size * 1.15,
          h = mote.size * 1.5;
        g.globalAlpha = edge * 0.96;
        g.fillStyle = Math.cos(spin) > 0 ? '#fff6e8' : '#f3d9bd';
        g.beginPath();
        g.roundRect(-w / 2, -h / 2, w, h, 1.4);
        g.fill();
        g.globalAlpha = edge * 0.42;
        g.fillStyle = '#7c5461';
        for (let line = 0; line < 3; line++)
          g.fillRect(-w * 0.3, -h * 0.24 + line * h * 0.22, w * (line === 2 ? 0.36 : 0.6), 0.9);
        g.restore();
      }
      const spark = 1 - page;
      const flash = mote.turn < 0 ? 0 : Math.sin(Math.PI * turned);
      if (spark > 0.01 || flash > 0.01) {
        const r = mote.size * (0.5 + 0.5 * spark) * (1 + flash * 1.3);
        g.globalAlpha = edge * Math.max(spark * 0.92, flash);
        g.drawImage(this.ember, x - r, y - r, r * 2, r * 2);
      }
    }
  }

  private drawSparks(dt: number) {
    const g = this.g;
    this.sparks = this.sparks.filter((spark) => (spark.age += dt) < spark.life);
    for (const spark of this.sparks) {
      if (spark.age < 0) continue;
      const hold = Math.exp(-2.5 * dt);
      spark.vx *= hold;
      spark.vy = spark.vy * hold - 7 * dt;
      spark.x += spark.vx * dt;
      spark.y += spark.vy * dt;
      const k = 1 - spark.age / spark.life;
      const twinkle = 0.75 + 0.25 * Math.sin(spark.age * 14 + spark.size);
      const r = spark.size * (0.35 + 0.65 * k);
      g.globalAlpha = k * twinkle;
      g.drawImage(this.ember, spark.x - r, spark.y - r, r * 2, r * 2);
    }
  }
}
