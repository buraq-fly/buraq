// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { clamp, glide, mix, type Colours, type Letter } from './paper';

/** The Lanternwing, part by part: wings, tail, head and the lamp it carries. */
const PARTS = {
  LC: 'M72 89C68 103 56 114 37 123 35 108 48 85 64 83Z',
  RC: 'M88 89C92 103 104 114 123 123 125 108 112 85 96 83Z',
  LW: 'M73 82C59 79 32 69 23 48 17 35 20 24 24 15 45 27 67 46 73 82Z',
  RW: 'M87 82C101 79 128 69 137 48 143 35 140 24 136 15 115 27 93 46 87 82Z',
  HD: 'M80 44C89 44 91 54 87 61L80 73 73 61C69 54 71 44 80 44Z',
  CP: 'M80 88C83 101 94 109 94 121 94 132 86 140 80 147 74 140 66 132 66 121 66 109 77 101 80 88Z',
} as const;
type Part = keyof typeof PARTS;
type Pair = [number, number];

const POINTS = 48;
const SIZE = 1.5;

function outline(d: string): Pair[] {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  const length = path.getTotalLength();
  return Array.from({ length: POINTS }, (_, i) => {
    const p = path.getPointAtLength((length * i) / POINTS);
    return [p.x, p.y];
  });
}

const area = (points: Pair[]) =>
  points.reduce((sum, p, i) => {
    const q = points[(i + 1) % points.length];
    return sum + p[0] * q[1] - q[0] * p[1];
  }, 0);
const middle = (points: Pair[]) =>
  points.reduce<Pair>((m, p) => [m[0] + p[0] / POINTS, m[1] + p[1] / POINTS], [0, 0]);

/** Matches two outlines point for point, by the turn that moves them least, so a morph never twists. */
function match(a: Pair[], b: Pair[]): [Pair, Pair][] {
  const other = area(a) * area(b) < 0 ? [...b].reverse() : b;
  const ca = middle(a);
  const cb = middle(other);
  let best = Infinity;
  let turn = 0;
  for (let k = 0; k < POINTS; k++) {
    let far = 0;
    for (let i = 0; i < POINTS; i += 4) {
      const q = other[(i + k) % POINTS];
      far += (a[i][0] - ca[0] - q[0] + cb[0]) ** 2 + (a[i][1] - ca[1] - q[1] + cb[1]) ** 2;
    }
    if (far < best) {
      best = far;
      turn = k;
    }
  }
  return a.map((p, i) => [p, other[(i + turn) % POINTS]]);
}

export type Bird = { part: Part; delay: number; pairs: [Pair, Pair][] }[];

/** The envelope's panels paired with the bird's parts, and its seal with the lamp. */
export function hatch(sheet: Letter): Bird {
  const w = sheet.pw / 2;
  const h = sheet.ph / 2;
  const { tip } = sheet;
  const panel = (a: number, b: number, c: number, d: number) => outline(`M${a} ${b}H${c}V${d}H${a}Z`);
  const from: [Part, Pair[], number][] = [
    ['LC', panel(-w, 0, 0, h), 0.04],
    ['RC', panel(0, 0, w, h), 0.04],
    ['LW', panel(-w, -h, 0, 0), 0.12],
    ['RW', panel(0, -h, w, 0), 0.12],
    ['HD', outline(`M0 ${-h}L16 ${-h + 20} 0 ${-h + 44} -16 ${-h + 20}Z`), 0.2],
    ['CP', outline(`M0 ${tip - 24}A24 24 0 1 1 0 ${tip + 24}A24 24 0 1 1 0 ${tip - 24}Z`), 0],
  ];
  return from.map(([part, a, delay]) => ({
    part,
    delay,
    pairs: match(a, outline(PARTS[part]).map(([x, y]): Pair => [(x - 80) * SIZE, (y - 81) * SIZE])),
  }));
}

/** Draws the bird about the current origin. `become` runs from the closed envelope, 0, to the bird, 1. */
export function drawBird(g: CanvasRenderingContext2D, bird: Bird, become: number, spread: number, colours: Colours) {
  for (const { part, delay, pairs } of bird) {
    const u = glide(clamp((become - delay) / 0.76));
    const width = part === 'HD' || part === 'CP' ? 1 : mix(1, spread, u);
    g.beginPath();
    pairs.forEach(([a, b], i) => {
      const x = mix(a[0], b[0], u) * width;
      const y = mix(a[1], b[1], u);
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    });
    g.closePath();
    g.fillStyle = part === 'CP' ? colours.seal : part === 'LC' || part === 'RC' ? colours.weave : colours.back;
    g.fill();
  }
}

/** The wax seal, pressed with the mark, about the current origin. */
export function drawSeal(g: CanvasRenderingContext2D, colours: Colours) {
  g.fillStyle = colours.seal;
  g.beginPath();
  for (let i = 0; i <= 40; i++) {
    const a = (i / 40) * Math.PI * 2;
    const r = 25 + 1.4 * Math.sin(a * 5) + Math.sin(a * 3 + 1);
    g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  g.fill();
  g.save();
  g.scale(0.2, 0.2);
  g.translate(-80, -81);
  g.fillStyle = colours.mark;
  for (const d of Object.values(PARTS)) g.fill(new Path2D(d));
  g.restore();
}
