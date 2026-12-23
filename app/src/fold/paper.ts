// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
/**
 * Paper that folds. A sheet is a stack of flat pieces, bottom first. Each piece remembers where on
 * the sheet it came from, so whatever is printed there folds along with it.
 */
export type Point = readonly [number, number];
export type Line = readonly [Point, Point];
export interface Piece {
  /** Where the corners are now, and where on the sheet they were printed. */
  at: Point[];
  from: Point[];
  /** Whether the back of the paper faces up. */
  back: boolean;
  /** How many times it has been folded over: deeper layers catch a little more light. */
  turns: number;
}
export interface Step {
  still: Piece[];
  moving: { piece: Piece; line: Line }[];
  next: Piece[];
}
export interface Colours {
  front: string;
  back: string;
  weave: string;
  crease: string;
  seal: string;
  mark: string;
  ink: string;
}

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** Slow in and out, for anything that travels. */
export const glide = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (2 - 2 * t) ** 3 / 2);
export const settle = (t: number) => 1 - (1 - t) ** 3;

const side = ([a, b]: Line, p: Point) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
function foot([a, b]: Line, p: Point): Point {
  const x = b[0] - a[0];
  const y = b[1] - a[1];
  const t = ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y);
  return [a[0] + x * t, a[1] + y * t];
}

/** Splits a piece along a line, into the part on the line's moving side and the rest. */
function cut(piece: Piece, line: Line): [Piece, Piece] {
  const moving: Piece = { ...piece, at: [], from: [] };
  const rest: Piece = { ...piece, at: [], from: [] };
  piece.at.forEach((p, i) => {
    const j = (i + 1) % piece.at.length;
    const q = piece.at[j];
    const d = side(line, p);
    const e = side(line, q);
    const own = d > 1e-6 ? moving : rest;
    own.at.push(p);
    own.from.push(piece.from[i]);
    if (d > 1e-6 !== e > 1e-6) {
      const k = d / (d - e);
      const at: Point = [mix(p[0], q[0], k), mix(p[1], q[1], k)];
      const from: Point = [mix(piece.from[i][0], piece.from[j][0], k), mix(piece.from[i][1], piece.from[j][1], k)];
      for (const part of [moving, rest]) {
        part.at.push(at);
        part.from.push(from);
      }
    }
  });
  return [moving, rest];
}

/** One fold along one or more lines at once; everything on the same side as `toward` turns over. */
function fold(pieces: Piece[], folds: { line: Line; toward: Point }[]): Step {
  let still = pieces;
  const moving: Step['moving'] = [];
  for (const { line: [a, b], toward } of folds) {
    const line: Line = side([a, b], toward) > 0 ? [a, b] : [b, a];
    const keep: Piece[] = [];
    for (const piece of still) {
      const [over, rest] = cut(piece, line);
      if (over.at.length > 2) moving.push({ piece: over, line });
      if (rest.at.length > 2) keep.push(rest);
    }
    still = keep;
  }
  const turned = [...moving].reverse().map(({ piece, line }) => ({
    ...piece,
    at: piece.at.map((p): Point => {
      const f = foot(line, p);
      return [2 * f[0] - p[0], 2 * f[1] - p[1]];
    }),
    back: !piece.back,
    turns: piece.turns + 1,
  }));
  return { still, moving, next: [...still, ...turned] };
}

export interface Letter {
  w: number;
  h: number;
  /** Sides, corners, bottom, flap: a flat sheet becomes a closed envelope. */
  steps: Step[];
  /** The one fold between the closed card and the open sheet. */
  half: Step;
  /** The closed envelope: its size, its middle on the sheet, and how far below that the seal sits. */
  pw: number;
  ph: number;
  mx: number;
  my: number;
  tip: number;
}

export function letter(w: number, h: number): Letter {
  const a = w * 0.2;
  const b = w * 0.8;
  const flap = h * 0.275;
  const hem = h * 0.675;
  const corners: Point[] = [[0, 0], [w, 0], [w, h], [0, h]];
  const whole: Piece[] = [{ at: corners, from: corners, back: false, turns: 0 }];
  const steps: Step[] = [];
  const next = (folds: Parameters<typeof fold>[1]) => {
    steps.push(fold(steps.at(-1)?.next ?? whole, folds));
  };
  next([{ line: [[a, 0], [a, h]], toward: [0, 0] }, { line: [[b, 0], [b, h]], toward: [w, 0] }]);
  next([
    { line: [[w / 2, 0], [a, h * 0.2]], toward: [a, 0] },
    { line: [[w / 2, 0], [b, h * 0.2]], toward: [b, 0] },
  ]);
  next([{ line: [[a, hem], [b, hem]], toward: [w / 2, h] }]);
  next([{ line: [[a, flap], [b, flap]], toward: [w / 2, 0] }]);
  const my = (flap + hem) / 2;
  return {
    w,
    h,
    steps,
    half: fold(whole, [{ line: [[0, h / 2], [w, h / 2]], toward: [w / 2, 0] }]),
    pw: b - a,
    ph: hem - flap,
    mx: w / 2,
    my,
    tip: flap * 2 - my,
  };
}

const SHADE = '30 14 34';

/** Fills a piece with its part of the print, by the straight mapping that fits its corners best. */
function fillPiece(g: CanvasRenderingContext2D, piece: Piece, print: Print, bleed: boolean) {
  const n = piece.at.length;
  let mu = 0;
  let mv = 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mu += piece.from[i][0] / n;
    mv += piece.from[i][1] / n;
    mx += piece.at[i][0] / n;
    my += piece.at[i][1] / n;
  }
  let uu = 0;
  let uv = 0;
  let vv = 0;
  let xu = 0;
  let xv = 0;
  let yu = 0;
  let yv = 0;
  for (let i = 0; i < n; i++) {
    const u = piece.from[i][0] - mu;
    const v = piece.from[i][1] - mv;
    const x = piece.at[i][0] - mx;
    const y = piece.at[i][1] - my;
    uu += u * u;
    uv += u * v;
    vv += v * v;
    xu += x * u;
    xv += x * v;
    yu += y * u;
    yv += y * v;
  }
  const det = uu * vv - uv * uv;
  if (det < 1) return false;
  const a = (xu * vv - xv * uv) / det;
  const c = (xv * uu - xu * uv) / det;
  const b = (yu * vv - yv * uv) / det;
  const d = (yv * uu - yu * uv) / det;
  const pattern = g.createPattern(print.image, 'no-repeat');
  if (!pattern) return false;
  const k = print.scale;
  pattern.setTransform(new DOMMatrix([a / k, b / k, c / k, d / k, mx - a * mu - c * mv, my - b * mu - d * mv]));
  trace(g, piece.at);
  g.fillStyle = pattern;
  g.fill();
  // Neighbouring slices overlap by a hair, so no seam shows between them.
  if (bleed) {
    g.strokeStyle = pattern;
    g.lineWidth = 1.2;
    g.stroke();
  }
  return true;
}

function trace(g: CanvasRenderingContext2D, points: Point[]) {
  g.beginPath();
  points.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
  g.closePath();
}

function edge(g: CanvasRenderingContext2D, back: boolean, colours: Colours) {
  g.strokeStyle = back ? colours.crease : `rgb(${SHADE} / .3)`;
  g.lineWidth = back ? 1.3 : 0.9;
  g.stroke();
}

function finish(g: CanvasRenderingContext2D, piece: Piece, shade: number, colours: Colours) {
  trace(g, piece.at);
  if (piece.back && piece.turns) {
    g.fillStyle = `rgb(255 226 200 / ${0.055 * piece.turns})`;
    g.fill();
  }
  if (shade > 0.01) {
    g.fillStyle = `rgb(${SHADE} / ${shade})`;
    g.fill();
  }
  edge(g, piece.back, colours);
}

export interface Prints {
  front: Print;
  back: Print;
}

/** Draws the sheet partway through a fold: `turn` runs from 0, flat, to 1, folded over. */
export function drawStep(g: CanvasRenderingContext2D, sheet: Letter, step: Step, turn: number, prints: Prints, colours: Colours) {
  const angle = Math.PI * turn;
  const cos = Math.cos(angle);
  const rise = Math.sin(angle);
  for (const piece of step.still) {
    if (fillPiece(g, piece, piece.back ? prints.back : prints.front, false)) finish(g, piece, 0, colours);
  }
  const over = cos < 0;
  const lift = (points: Point[], line: Line, squeeze: number, height: number) =>
    points.map((p): Point => {
      const f = foot(line, p);
      const x = p[0] - f[0];
      const y = p[1] - f[1];
      const near = 1 + (Math.hypot(x, y) * height) / 900;
      return [
        (f[0] + x * squeeze - sheet.w / 2) * near + sheet.w / 2,
        (f[1] + y * squeeze - sheet.h / 2) * near + sheet.h / 2,
      ];
    });
  for (const { piece, line } of over ? [...step.moving].reverse() : step.moving) {
    const back = over ? !piece.back : piece.back;
    if (rise > 0.02) {
      trace(g, lift(piece.at, line, cos, 0).map(([x, y]): Point => [x + rise * 12, y + rise * 22]));
      g.fillStyle = `rgb(${SHADE} / .16)`;
      g.fill();
    }
    // In perspective a flat mapping bends lines of text, so a raised piece is drawn in narrow slices.
    let slices = [piece];
    if (rise > 0.06) {
      const xs = piece.at.map((p) => p[0]);
      const left = Math.min(...xs);
      const right = Math.max(...xs);
      const n = Math.max(1, Math.round((right - left) / 26));
      for (let i = 1; i < n; i++) {
        const x = mix(left, right, i / n);
        slices = slices.flatMap((s) => cut(s, [[x, 0], [x, 1]]).filter((part) => part.at.length > 2));
      }
    }
    for (const slice of slices) {
      fillPiece(g, { ...slice, at: lift(slice.at, line, cos, rise) }, back ? prints.back : prints.front, slices.length > 1);
    }
    finish(g, { ...piece, back, at: lift(piece.at, line, cos, rise) }, rise * (over ? 0.25 : 0.15), colours);
  }
}

/** A picture to put on the paper, drawn at the screen's own sharpness. */
export interface Print {
  image: HTMLCanvasElement;
  scale: number;
  w: number;
  h: number;
}

export function blank(w: number, h: number, scale: number, colour?: string): [Print, CanvasRenderingContext2D] {
  const image = document.createElement('canvas');
  image.width = Math.max(1, Math.ceil(w * scale));
  image.height = Math.max(1, Math.ceil(h * scale));
  const g = image.getContext('2d')!;
  g.scale(scale, scale);
  if (colour) {
    g.fillStyle = colour;
    g.fillRect(0, 0, w, h);
  }
  return [{ image, scale, w, h }, g];
}

/** The inside of a security envelope: a fine pattern nobody can read through. */
export function lining(w: number, h: number, scale: number, colours: Colours): Print {
  const [print, g] = blank(w, h, scale, colours.back);
  g.fillStyle = colours.weave;
  g.beginPath();
  for (let y = 0, row = 0; y < h + 16; y += 13, row++) {
    for (let x = row % 2 ? 9 : 0; x < w + 16; x += 18) {
      g.moveTo(x - 5, y - 3);
      g.lineTo(x, y + 1);
      g.lineTo(x + 5, y - 3);
      g.lineTo(x, y + 4);
    }
  }
  g.fill();
  return print;
}

/** The closed card seen from the sheet's own back: upside down on the half that folds over. */
export function cover(card: Print, w: number, h: number, scale: number, colours: Colours): Print {
  const [print, g] = blank(w, h, scale, colours.back);
  g.translate(0, h / 2);
  g.scale(1, -1);
  g.drawImage(card.image, 0, 0, w, h / 2);
  return print;
}

const DRAWN = 'path, line, circle, rect, polyline';

function drawIcon(g: CanvasRenderingContext2D, svg: SVGSVGElement, x: number, y: number, w: number) {
  const box = svg.viewBox.baseVal;
  if (!box?.width) return;
  const style = getComputedStyle(svg);
  g.save();
  g.translate(x, y);
  g.scale(w / box.width, w / box.width);
  g.translate(-box.x, -box.y);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const el of svg.querySelectorAll<SVGElement>(DRAWN)) {
    const n = (name: string) => Number(el.getAttribute(name) ?? 0);
    const shape = new Path2D();
    if (el.tagName === 'path') shape.addPath(new Path2D(el.getAttribute('d') ?? ''));
    else if (el.tagName === 'circle') shape.arc(n('cx'), n('cy'), n('r'), 0, 7);
    else if (el.tagName === 'rect') shape.roundRect(n('x'), n('y'), n('width'), n('height'), n('rx'));
    else if (el.tagName === 'line') {
      shape.moveTo(n('x1'), n('y1'));
      shape.lineTo(n('x2'), n('y2'));
    } else {
      (el.getAttribute('points') ?? '').trim().split(/\s+/).forEach((pair, i) => {
        const [px, py] = pair.split(',').map(Number);
        if (i) shape.lineTo(px, py);
        else shape.moveTo(px, py);
      });
    }
    const own = getComputedStyle(el);
    if (own.fill !== 'none') {
      g.fillStyle = own.fill;
      g.fill(shape);
    }
    if (own.stroke !== 'none') {
      g.strokeStyle = own.stroke;
      g.lineWidth = parseFloat(style.strokeWidth) || 2;
      g.stroke(shape);
    }
  }
  g.restore();
}

const clear = (colour: string) => colour === 'transparent' || /[,/]\s*0(\.0+)?\)$/.test(colour);

/**
 * Prints a real part of the page: its words, rules, fills and icons, where they are on screen.
 * A passphrase prints as dots, as it does in its field.
 */
export function printOf(root: HTMLElement, scale: number): Print {
  const origin = root.getBoundingClientRect();
  const [print, g] = blank(origin.width, origin.height, scale, getComputedStyle(root).backgroundColor);
  const write = (text: string, style: CSSStyleDeclaration, box: DOMRect, room: number) => {
    g.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    g.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing;
    g.fillStyle = style.color;
    let shown = text;
    while (shown.length > 2 && g.measureText(shown).width > room + 2) shown = shown.replace(/.…?$/u, '') + '…';
    // The baseline the page itself uses, so a print lies exactly over the words it stands in for.
    const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = g.measureText(shown);
    g.fillText(shown, box.left - origin.left, box.top - origin.top + (box.height + up - down) / 2);
  };
  const visit = (el: Element) => {
    const style = getComputedStyle(el);
    if (style.display === 'none') return;
    const box = el.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return;
    if (el instanceof SVGSVGElement) return drawIcon(g, el, box.left - origin.left, box.top - origin.top, box.width);
    const alpha = g.globalAlpha;
    if (el !== root) g.globalAlpha = alpha * Number(style.opacity);
    const x = box.left - origin.left;
    const y = box.top - origin.top;
    if (el !== root && !clear(style.backgroundColor)) {
      g.fillStyle = style.backgroundColor;
      g.beginPath();
      g.roundRect(x, y, box.width, box.height, parseFloat(style.borderTopLeftRadius) || 0);
      g.fill();
    }
    const rule = (width: string, kind: string, colour: string, top: number) => {
      const thick = parseFloat(width);
      if (!thick || kind === 'none' || clear(colour)) return;
      g.fillStyle = colour;
      g.fillRect(x, top, box.width, thick);
    };
    rule(style.borderTopWidth, style.borderTopStyle, style.borderTopColor, y);
    rule(style.borderBottomWidth, style.borderBottomStyle, style.borderBottomColor, y + box.height - parseFloat(style.borderBottomWidth));
    if (el instanceof HTMLInputElement) {
      const text = el.type === 'password' ? '•'.repeat(Math.min(24, el.value.length)) : el.value;
      const inset = parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
      if (!text) g.globalAlpha *= 0.7;
      if (el.type !== 'checkbox' && el.type !== 'file') {
        write(text || el.placeholder, style, new DOMRect(box.left + inset, box.top, box.width, box.height), box.width - inset);
      }
    } else {
      for (const child of el.childNodes) {
        if (child instanceof Element) visit(child);
        else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
          for (const [text, line] of lines(child as Text)) write(text, style, line, Math.max(8, box.right - line.left));
        }
      }
    }
    g.globalAlpha = alpha;
  };
  visit(root);
  return print;
}

/** A run of text as the lines it wrapped into. */
function lines(node: Text): [string, DOMRect][] {
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = range.getClientRects();
  if (!rects.length) return [];
  if (rects.length === 1) return [[node.data.replace(/\s+/g, ' ').trim(), rects[0]]];
  const found: [string, DOMRect][] = [];
  for (const word of node.data.matchAll(/\S+/g)) {
    range.setStart(node, word.index);
    range.setEnd(node, word.index + word[0].length);
    const box = range.getBoundingClientRect();
    const last = found.at(-1);
    if (last && Math.abs(last[1].top - box.top) < 3) last[0] += ' ' + word[0];
    else found.push([word[0], box]);
  }
  return found;
}

/** Breaks a print's ink up into at most `most` equal squares: where each one goes, and their size. */
export function mosaic(print: Print, most: number): [Point[], number] {
  const { width, height } = print.image;
  const { data } = print.image.getContext('2d')!.getImageData(0, 0, width, height);
  for (let side = 1; side < height; side += 0.2) {
    const found: Point[] = [];
    for (let x = 0; x + side <= width; x += side) {
      for (let y = 0; y + side <= height; y += side) {
        const at = Math.floor(y + side / 2) * width + Math.floor(x + side / 2);
        if (data[at * 4 + 3] > 110) found.push([x / print.scale, y / print.scale]);
      }
    }
    if (found.length && found.length <= most) return [found, side / print.scale];
  }
  return [[[0, 0]], 1];
}
