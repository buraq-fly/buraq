// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { drawBird, drawSeal, hatch, type Bird } from './bird';
import {
  blank,
  clamp,
  cover,
  drawStep,
  glide,
  letter,
  lining,
  mix,
  mosaic,
  printOf,
  settle,
  type Colours,
  type Letter,
  type Print,
} from './paper';

/** A plain `rgb()` colour as numbers, and the colour part of the way from one to another. */
const channels = (colour: string) => (colour.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
const blend = (a: number[], b: number[], t: number) => `rgb(${a.map((v, i) => Math.round(mix(v, b[i], t))).join(' ')})`;

/**
 * What lies on the desk.
 * - `card`: the paper folded in half, its cover facing up
 * - `sheet`: the paper open
 * - `air`: a sealed envelope crossing in pieces
 * - `link`: the letter has left and its link stays
 * - `sealed`: a closed envelope with its wax seal
 * - `empty`: nothing but the outline of where an envelope would lie
 */
export type Scene = 'card' | 'sheet' | 'air' | 'link' | 'sealed' | 'empty';

export const PIECES = 24;
const COLUMNS = 6;
const ROWS = 4;
const DEFAULT = { w: 560, h: 440 };

/** Thrown out of a move that something newer replaced. */
class Replaced extends Error {}

interface Place {
  x: number;
  y: number;
  k: number;
}
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Snapshot {
  print: Print;
  box: Box;
}

/**
 * Plays the short moves between scenes on one canvas laid over the page. The page itself always
 * holds the real, usable content; while the paper moves, its own element is hidden, and the moment
 * it stops the element is shown again and the canvas is cleared. Nothing is drawn at rest, there
 * is no loop to leave running, and anyone who asks for less motion never sees the canvas at all.
 */
export class Director {
  private readonly g: CanvasRenderingContext2D;
  private at: Scene | null = null;
  private goal: Scene;
  private run = 0;
  private busy = false;
  private gone = false;
  private have = 0;
  private want = 0;
  private lifted = 0;
  private scale = 1;
  private width = 0;
  private height = 0;
  private colours!: Colours;
  private paper!: Letter;
  private bird?: Bird;
  private envelope?: Print;
  private left: Partial<Record<Scene, Snapshot>> = {};
  private readonly watcher: ResizeObserver;
  private readonly themes: MutationObserver;
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)');

  constructor(private readonly root: HTMLElement, private readonly canvas: HTMLCanvasElement, scene: Scene, private readonly onRest: (scene: Scene) => void) {
    this.g = canvas.getContext('2d')!;
    this.goal = scene;
    this.watcher = new ResizeObserver(() => this.fit());
    this.watcher.observe(root);
    this.themes = new MutationObserver(() => {
      this.envelope = undefined;
      this.fit(true);
    });
    this.themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.fit(true);
    // An envelope arrives by air. Everything else is simply there when the page opens.
    if (scene !== 'sealed') this.at = scene;
    void this.pump();
  }

  destroy() {
    this.gone = true;
    this.run++;
    this.watcher.disconnect();
    this.themes.disconnect();
  }

  /** Keeps what a scene looked like, taken just before the page replaces it. */
  keep(scene: Scene) {
    const el = this.part(scene);
    if (!el || this.quiet() || (scene === 'card' && this.lifted && this.left.card)) return;
    this.left[scene] = { print: printOf(el, this.scale), box: this.box(el) };
  }

  show(scene: Scene) {
    if (scene === this.goal) return;
    const departing = this.goal;
    this.goal = scene;
    // Leaving the link or an arriving envelope never waits for the show to end.
    if (this.busy && (departing === 'link' || departing === 'empty' || (departing === 'sealed' && this.at === null))) {
      this.run++;
      this.at = departing;
    }
    if (scene === 'air') this.have = 0;
    void this.pump();
  }

  /** How many of the pieces have arrived. They cross in bursts, with nothing drawn in between. */
  pieces(count: number) {
    this.want = clamp(Math.floor(count), 0, PIECES);
    if (this.goal === 'air') void this.pump();
  }

  /** Lifts the closed card a little, as a hand would, or lets it fall shut. */
  lift(to: number) {
    if (this.quiet() || this.goal !== 'card' || (this.busy && this.at !== 'card') || this.at !== 'card') return;
    const card = this.part('card');
    if (!card) return;
    const run = ++this.run;
    const from = this.lifted;
    const box = this.box(card);
    const print = this.left.card?.print ?? printOf(card, this.scale);
    this.left.card = { print, box };
    const sheet = letter(box.w, box.h * 2);
    const prints = { front: blank(sheet.w, sheet.h, this.scale, this.colours.front)[0], back: cover(print, sheet.w, sheet.h, this.scale, this.colours) };
    this.root.dataset.acting = 'lift';
    this.busy = false;
    void this.anim(240, (t) => {
      this.lifted = mix(from, to, settle(t));
      this.wipe();
      this.in({ ...box, y: box.y - box.h, h: box.h * 2 }, sheet, () =>
        drawStep(this.g, sheet, sheet.half, 1 - this.lifted, prints, this.colours));
    }).then(
      () => {
        if (run !== this.run || to) return;
        this.wipe();
        delete this.root.dataset.acting;
        delete this.left.card;
      },
      () => {},
    );
  }

  /** A closed envelope that was given the wrong word shakes its head. */
  shake() {
    if (this.quiet() || this.at !== 'sealed' || this.busy) return;
    const place = this.middle();
    void this.anim(380, (t) => this.drawSealed({ ...place, x: place.x + Math.sin(t * Math.PI * 5) * 13 * (1 - t) })).catch(() => {});
  }

  /**
   * The link turns into its QR code, or back: every square of the code has a place in the letters,
   * and the card behind the code is the line under the link. Turning around half way goes back
   * from there.
   */
  async code(on: boolean, cells: [number, number][], size: number) {
    const plate = this.root.querySelector<HTMLElement>('[data-code]');
    const link = this.root.querySelector<HTMLElement>('[data-link]');
    if (!plate || !link || !cells.length || this.quiet()) return;
    const from = this.root.dataset.acting === 'code' ? this.coded : on ? 0 : 1;
    const run = ++this.run;
    this.coding = run;
    const p = this.box(plate);
    const l = this.box(link);
    const cell = p.w / (size + 8);
    const [dots, dot] = mosaic(printOf(link, 1), cells.length);
    // The code's own edges fall on whole pixels, as they do on the page.
    const edge = (start: number, at: number) => Math.round((start + (at + 4) * cell) * this.scale) / this.scale;
    // Both read from left to right, so the squares spread out instead of crossing over.
    const squares = [...cells]
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .map(([cx, cy], i) => {
        const [dx, dy] = dots[Math.floor((i * dots.length) / cells.length)];
        const [x, y] = [edge(p.x, cx), edge(p.y, cy)];
        const wait = 0.12 + (((i * 89) % cells.length) / cells.length) * 0.2;
        return { wait, fromX: l.x + dx, fromY: l.y + dy, x, y, w: edge(p.x, cx + 1) - x, h: edge(p.y, cy + 1) - y };
      });
    const ink = channels(getComputedStyle(link).color);
    const dark = channels(getComputedStyle(plate).color);
    const { height, backgroundColor: rule } = getComputedStyle(link, '::after');
    const thick = parseFloat(height) || 5;
    const card = getComputedStyle(plate).backgroundColor;
    const { g } = this;
    const draw = (u: number) => {
      this.coded = u;
      this.wipe();
      // The real words take over from the squares once those are in place.
      const words = String(clamp(1 - u / 0.2));
      if (link.style.opacity !== words) link.style.opacity = words;
      const open = glide(clamp((u - 0.08) / 0.8));
      const x = mix(l.x, p.x, open);
      const y = mix(l.y + l.h - thick, p.y, open);
      const w = mix(l.w, p.w, open);
      const h = mix(thick, p.h, open);
      g.fillStyle = rule;
      g.fillRect(x, y, w, h);
      g.globalAlpha = clamp(open * 3);
      g.fillStyle = card;
      g.fillRect(x, y, w, h);
      g.globalAlpha = clamp(u / 0.14);
      g.fillStyle = blend(ink, dark, clamp((u - 0.3) / 0.4));
      for (const { wait, fromX, fromY, x, y, w, h } of squares) {
        const e = glide(clamp((u - wait) / 0.68));
        g.fillRect(mix(fromX, x, e), mix(fromY, y, e), mix(dot, w, e), mix(dot, h, e));
      }
      g.globalAlpha = 1;
    };
    this.root.dataset.acting = 'code';
    draw(from);
    try {
      const to = on ? 1 : 0;
      await this.anim(Math.max(200, 720 * Math.abs(to - from)), (t) => draw(mix(from, to, t)));
    } catch {
      /* Something newer took over. */
    }
    // A newer turn of the same code draws on from here, so only the last one tidies up.
    if (this.coding !== run) return;
    link.style.opacity = '';
    if (run !== this.run) return;
    this.wipe();
    delete this.root.dataset.acting;
  }

  /** How far the link has turned into its code, and the run that is turning it. */
  private coded = 0;
  private coding = 0;

  private quiet() {
    return this.calm.matches || document.hidden || !this.root.offsetWidth;
  }

  private part(scene: Scene) {
    return this.root.querySelector<HTMLElement>(`[data-paper="${scene}"]`);
  }

  private box(el: Element): Box {
    const r = el.getBoundingClientRect();
    const o = this.root.getBoundingClientRect();
    return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
  }

  private desk(): Box {
    return this.box(this.root.querySelector('[data-desk]') ?? this.root);
  }

  private fit(force = false) {
    const w = this.root.clientWidth;
    const h = this.root.clientHeight;
    if (!w || !h || (!force && w === this.width && h === this.height)) return;
    const style = getComputedStyle(this.root);
    const read = (name: string) => style.getPropertyValue('--fold-' + name).trim();
    this.colours = {
      front: read('front'),
      back: read('back'),
      weave: read('weave'),
      crease: read('crease'),
      seal: read('seal'),
      mark: read('mark'),
      ink: read('ink'),
    };
    this.width = w;
    this.height = h;
    this.scale = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * this.scale);
    this.canvas.height = Math.round(h * this.scale);
    if (!this.paper) this.shape(Math.min(DEFAULT.w, this.desk().w || DEFAULT.w), DEFAULT.h);
    if (this.lifted && !this.busy) {
      this.run++;
      this.lifted = 0;
    }
    if (!this.busy) this.rest();
  }

  private shape(w: number, h: number) {
    if (this.paper && Math.abs(this.paper.w - w) < 1 && Math.abs(this.paper.h - h) < 1) return;
    this.paper = letter(w, h);
    this.bird = undefined;
    this.envelope = undefined;
  }

  /** The closed envelope as one picture, so moving it or its pieces costs almost nothing. */
  private closed(): Print {
    if (this.envelope) return this.envelope;
    const { paper } = this;
    const [print, g] = blank(paper.pw, paper.ph, this.scale);
    g.translate(paper.pw / 2 - paper.mx, paper.ph / 2 - paper.my);
    const front = blank(paper.w, paper.h, this.scale, this.colours.front)[0];
    const done = { still: paper.steps[3].next, moving: [], next: [] };
    drawStep(g, paper, done, 0, { front, back: lining(paper.w, paper.h, this.scale, this.colours) }, this.colours);
    return (this.envelope = print);
  }

  private middle(): Place {
    const d = this.desk();
    const k = Math.min(1, 200 / this.paper.ph, (d.w * 0.86) / this.paper.pw);
    return { x: d.x + d.w / 2, y: d.y + d.h / 2, k };
  }

  /** Here and there: side by side, or one above the other on a narrow screen. */
  private spots(): [Place, Place, boolean] {
    const m = this.middle();
    const d = this.desk();
    if (d.w < 660) {
      const k = Math.min(m.k, 0.86, (d.h - 34) / 2 / this.paper.ph);
      const gap = (this.paper.ph * k + 30) / 2;
      return [{ ...m, y: m.y - gap, k }, { ...m, y: m.y + gap, k }, true];
    }
    const k = Math.min(m.k, 0.94);
    const gap = Math.min(d.w / 2 - (this.paper.pw * k) / 2, 260);
    return [{ ...m, x: m.x - gap, k }, { ...m, x: m.x + gap, k }, false];
  }

  private wipe() {
    this.g.setTransform(this.scale, 0, 0, this.scale, 0, 0);
    this.g.clearRect(0, 0, this.width, this.height);
  }

  /** Draws in a sheet's own coordinates, laid over a box on the page. */
  private in(box: Box, sheet: Letter, draw: () => void) {
    this.g.save();
    this.g.translate(box.x, box.y);
    this.g.scale(box.w / sheet.w, box.h / sheet.h);
    draw();
    this.g.restore();
  }

  private drawEnvelope({ x, y, k }: Place) {
    const { pw, ph } = this.paper;
    this.g.drawImage(this.closed().image, x - (pw * k) / 2, y - (ph * k) / 2, pw * k, ph * k);
  }

  private stamp({ x, y, k }: Place, size = 1) {
    this.g.save();
    this.g.translate(x, y + this.paper.tip * k);
    this.g.scale(k * size, k * size);
    drawSeal(this.g, this.colours);
    this.g.restore();
  }

  private drawSealed(place: Place) {
    this.wipe();
    this.drawEnvelope(place);
    this.stamp(place);
  }

  private outline({ x, y, k }: Place, alpha = 1) {
    const { pw, ph } = this.paper;
    this.g.save();
    this.g.globalAlpha = 0.6 * alpha;
    this.g.setLineDash([5, 6]);
    this.g.lineWidth = 1.5;
    this.g.strokeStyle = this.colours.ink;
    this.g.strokeRect(x - (pw * k) / 2, y - (ph * k) / 2, pw * k, ph * k);
    this.g.restore();
  }

  /** The envelope in pieces: `done` are across, `burst` more are crossing, `t` of the way. */
  private drawPieces(done: number, burst: number, t: number, gap = 1.04) {
    const [from, to, stacked] = this.spots();
    const { pw, ph } = this.paper;
    const image = this.closed().image;
    const k = from.k;
    const w = pw / COLUMNS;
    const h = ph / ROWS;
    const iw = image.width / COLUMNS;
    const ih = image.height / ROWS;
    this.wipe();
    this.outline(from);
    this.outline(to);
    const flying: (() => void)[] = [];
    const step = burst > 1 ? Math.min(0.1, 0.55 / (burst - 1)) : 0;
    const span = 1 - step * Math.max(0, burst - 1);
    for (let i = 0; i < PIECES; i++) {
      const c = i % COLUMNS;
      const r = Math.floor(i / COLUMNS);
      const order = (i * 7) % PIECES;
      const dx = ((c + 0.5) * w - pw / 2) * k;
      const dy = ((r + 0.5) * h - ph / 2) * k;
      const draw = (x: number, y: number, size: number, turn: number) => {
        this.g.save();
        this.g.translate(x, y);
        this.g.rotate(turn);
        this.g.scale(size, size);
        this.g.drawImage(image, c * iw, r * ih, iw, ih, (-w * k) / 2, (-h * k) / 2, w * k + 0.4, h * k + 0.4);
        this.g.restore();
      };
      const here = [from.x + dx * gap, from.y + dy * gap] as const;
      const there = [to.x + dx, to.y + dy] as const;
      const u = order < done ? 1 : order < done + burst ? glide(clamp((t - (order - done) * step) / span)) : 0;
      if (u <= 0) draw(here[0], here[1], 1, 0);
      else if (u >= 1) draw(there[0], there[1], 1, 0);
      else {
        const z = Math.sin(Math.PI * u);
        const away = order % 2 ? 1 : -1;
        const x = mix(here[0], there[0], u) + (stacked ? z * 70 * away : 0);
        const y = mix(here[1], there[1], u) - (stacked ? 0 : z * (70 + (order % 4) * 22));
        flying.push(() => draw(x, y, 1 + z * 0.16, z * away * 0.5));
      }
    }
    for (const draw of flying) draw();
  }

  private drawBird(x: number, y: number, k: number, become: number, turn = 0, spread = 1) {
    this.bird ??= hatch(this.paper);
    this.g.save();
    this.g.translate(x, y);
    this.g.rotate(turn);
    this.g.scale(k, k);
    drawBird(this.g, this.bird, become, spread, this.colours);
    this.g.restore();
    if (become < 0.3) {
      this.g.globalAlpha = 1 - become / 0.3;
      this.drawEnvelope({ x, y, k });
      this.stamp({ x, y, k });
      this.g.globalAlpha = 1;
    }
  }

  /** One move of a set length. It hurries when the page has already gone further than the show. */
  private anim(ms: number, frame: (t: number) => void) {
    const { run } = this;
    return new Promise<void>((resolve, reject) => {
      let last = 0;
      let spent = 0;
      const tick = (now: number) => {
        if (run !== this.run) return reject(new Replaced());
        if (this.quiet()) return resolve();
        const behind = this.busy && (this.goal !== this.heading || (this.goal === 'air' && this.want - this.have > 8));
        if (last) spent += Math.min(64, now - last) * (behind ? 1.9 : 1);
        last = now;
        const t = clamp(spent / ms);
        frame(t);
        if (t < 1) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
  }
  private heading: Scene | null = null;

  private async pump() {
    if (this.busy) return;
    while (this.at !== this.goal || (this.at === 'air' && this.have < this.want)) {
      const from = this.at;
      const to = this.goal;
      this.heading = to;
      this.busy = true;
      const run = ++this.run;
      try {
        if (this.quiet()) this.have = this.want;
        else if (from === to) await this.cross();
        else {
          this.root.dataset.acting = 'move';
          await this.move(from, to);
        }
        this.at = to;
      } catch (error) {
        if (!(error instanceof Replaced)) throw error;
        // `show` has set the scene to go on from; anything else that stepped in ends where this was going.
        if (this.run === run) this.at = to;
      }
      if (this.gone) return;
      this.busy = false;
    }
    this.left = {};
    this.lifted = 0;
    this.heading = null;
    this.rest();
    this.onRest(this.goal);
  }

  /** The still picture for a scene, if it has one that the page itself does not show. */
  private rest() {
    if (this.lifted || this.root.dataset.acting === 'code') return;
    this.wipe();
    delete this.root.dataset.acting;
    if (!this.root.offsetWidth) return;
    if (this.at === 'air') {
      if (this.quiet()) this.have = this.want;
      this.drawPieces(this.have, 0, 0);
    } else if (this.at === 'sealed') this.drawSealed(this.middle());
  }

  private async move(from: Scene | null, to: Scene) {
    if (to === 'sheet' && from === 'card') return this.open();
    if (to === 'card' && from === 'sheet') return this.close();
    if (to === 'air') {
      if (from === 'sheet') await this.foldUp();
      return this.split();
    }
    if (to === 'link' && from === 'air') return this.finale();
    if (to === 'sheet' && (from === 'air' || from === 'sealed')) {
      if (from === 'air') await this.gather();
      else await this.crack();
      return this.unfold();
    }
    if (to === 'sealed') {
      if (from !== 'sheet') return this.arrive();
      await this.foldUp();
      return this.press(this.middle());
    }
    return this.rise(to);
  }

  private async rise(scene: Scene) {
    this.wipe();
    delete this.root.dataset.acting;
    const el = this.part(scene);
    el?.animate([{ transform: 'translateY(26px)', opacity: 0 }, { transform: 'none', opacity: 1 }], {
      duration: 380,
      easing: 'cubic-bezier(.2,.9,.25,1)',
    });
  }

  private lined() {
    return lining(this.paper.w, this.paper.h, this.scale, this.colours);
  }

  /** The card opens downwards out of itself, with everything already written inside. */
  private async open() {
    const el = this.part('sheet');
    if (!el) return;
    const box = this.box(el);
    this.shape(box.w, box.h);
    const { paper } = this;
    const card = this.left.card;
    const start = card?.box ?? { ...box, y: box.y + box.h / 4, h: box.h / 2 };
    const prints = {
      front: printOf(el, this.scale),
      back: card ? cover(card.print, paper.w, paper.h, this.scale, this.colours) : this.lined(),
    };
    const lifted = this.lifted;
    this.lifted = 0;
    await this.anim(620, (t) => {
      const e = glide(t);
      const from = { ...start, y: start.y - start.h, h: start.h * 2 };
      this.wipe();
      this.in(between(from, box, e), paper, () =>
        drawStep(this.g, paper, paper.half, 1 - mix(lifted, 1, e), prints, this.colours));
    });
  }

  private async close() {
    const el = this.part('card');
    const sheet = this.left.sheet;
    if (!el || !sheet) return;
    const box = this.box(el);
    this.shape(sheet.box.w, sheet.box.h);
    const { paper } = this;
    const prints = { front: sheet.print, back: cover(printOf(el, this.scale), paper.w, paper.h, this.scale, this.colours) };
    await this.anim(520, (t) => {
      const e = glide(t);
      this.wipe();
      this.in(between(sheet.box, { ...box, y: box.y - box.h, h: box.h * 2 }, e), paper, () =>
        drawStep(this.g, paper, paper.half, e, prints, this.colours));
    });
  }

  /** Where the whole sheet lies when its envelope is at `place`. */
  private around({ x, y, k }: Place): Box {
    const { w, h, mx, my } = this.paper;
    return { x: x - mx * k, y: y - my * k, w: w * k, h: h * k };
  }

  private async foldUp() {
    const sheet = this.left.sheet;
    if (sheet) this.shape(sheet.box.w, sheet.box.h);
    const { paper } = this;
    const prints = { front: sheet?.print ?? blank(paper.w, paper.h, this.scale, this.colours.front)[0], back: this.lined() };
    const target = this.around(this.middle());
    const start = sheet?.box ?? target;
    for (const [i, step] of paper.steps.entries()) {
      await this.anim(i === 1 ? 230 : 320, (t) => {
        const e = glide(t);
        this.wipe();
        this.in(between(start, target, (i + e) / 4), paper, () => drawStep(this.g, paper, step, e, prints, this.colours));
      });
    }
  }

  private async unfold() {
    const el = this.part('sheet');
    if (!el) return;
    const start = this.around(this.middle());
    const box = this.box(el);
    this.shape(box.w, box.h);
    const { paper } = this;
    const prints = { front: printOf(el, this.scale), back: this.lined() };
    // The sheet may be another size than the envelope it came in, so its box glides there as it opens.
    const begin = { x: start.x, y: start.y, w: start.w, h: (start.w * paper.h) / paper.w };
    begin.y += (start.h * this.paper.my) / this.paper.h - (begin.h * paper.my) / paper.h;
    for (let i = 3; i >= 0; i--) {
      await this.anim(i === 1 ? 210 : 300, (t) => {
        const e = glide(t);
        this.wipe();
        this.in(between(begin, box, (3 - i + e) / 4), paper, () =>
          drawStep(this.g, paper, paper.steps[i], 1 - e, prints, this.colours));
      });
    }
  }

  /** The envelope moves to its side and comes apart into pieces, once. */
  private async split() {
    const start = this.middle();
    const [from, to] = this.spots();
    this.have = 0;
    await this.anim(420, (t) => {
      const e = glide(t);
      this.wipe();
      this.outline(to, e);
      this.drawEnvelope({ x: mix(start.x, from.x, e), y: mix(start.y, from.y, e), k: mix(start.k, from.k, e) });
    });
    await this.anim(240, (t) => this.drawPieces(0, 0, 0, mix(1, 1.04, settle(t))));
  }

  private async cross() {
    const burst = this.want - this.have;
    if (burst <= 0) return;
    const { have } = this;
    await this.anim(burst > 6 ? 1200 : 900, (t) => this.drawPieces(have, burst, t));
    this.have = have + burst;
  }

  /** The send stopped: every piece comes home, and the envelope with them. */
  private async gather() {
    const { have } = this;
    if (have) await this.anim(460, (t) => this.drawPieces(0, have, 1 - t));
    this.have = 0;
    const [from] = this.spots();
    const end = this.middle();
    await this.anim(280, (t) => {
      const e = glide(t);
      this.wipe();
      this.drawEnvelope({ x: mix(from.x, end.x, e), y: mix(from.y, end.y, e), k: mix(from.k, end.k, e) });
    });
  }

  private async press(place: Place) {
    await this.anim(260, (t) => {
      const give = 1 - 0.035 * Math.sin(Math.PI * clamp((t - 0.6) / 0.4));
      this.wipe();
      this.drawEnvelope({ ...place, k: place.k * give });
      this.g.globalAlpha = clamp(t * 2.5);
      this.stamp(place, mix(2.6, 1, t * t * t));
      this.g.globalAlpha = 1;
    });
  }

  /** Whole again, sealed, and gone: the envelope turns into the bird, and its trail underlines the link. */
  private async finale() {
    this.want = PIECES;
    await this.cross();
    const [from, to] = this.spots();
    const end = this.middle();
    await this.anim(420, (t) => {
      const e = glide(t);
      this.wipe();
      this.outline(from, 1 - e);
      this.drawEnvelope({ x: mix(to.x, end.x, e), y: mix(to.y, end.y, e), k: mix(to.k, end.k, e) });
    });
    await this.press(end);
    await this.anim(300, () => this.drawSealed(end));
    await this.anim(720, (t) => {
      this.wipe();
      this.drawBird(end.x, end.y, end.k, t);
    });
    await this.anim(260, (t) => {
      const dip = Math.sin(Math.PI * t);
      this.wipe();
      this.drawBird(end.x, end.y, end.k * (1 - 0.07 * dip), 1, 0, 1 - 0.5 * dip);
    });
    const path = [end.x, end.y, end.x + this.width * 0.12, end.y + 110, this.width + 130, -130] as const;
    const link = this.root.querySelector('[data-link]');
    const box = link ? this.box(link) : { x: end.x - 150, y: end.y, w: 300, h: 0 };
    const trail = (length: number, straight: number) => {
      this.g.beginPath();
      for (let i = 0; i <= 40; i++) {
        const p = curve(path, (length * i) / 40);
        const x = mix(p[0], mix(box.x, box.x + box.w, i / 40), straight);
        const y = mix(p[1], box.y + box.h - 2.5, straight);
        if (i) this.g.lineTo(x, y);
        else this.g.moveTo(x, y);
      }
      this.g.strokeStyle = this.colours.seal;
      this.g.lineWidth = mix(3, 5, straight);
      this.g.lineCap = straight === 1 ? 'butt' : 'round';
      this.g.stroke();
    };
    await this.anim(900, (t) => {
      const e = t * t * (1.6 - 0.6 * t);
      this.wipe();
      trail(e, 0);
      this.fly(path, e, t, end.k, clamp(e * 4), mix(1, 0.62, e));
    });
    this.root.dataset.acting = 'reveal';
    await this.anim(560, (t) => {
      this.wipe();
      trail(1, glide(t));
    });
  }

  private fly(path: Path, e: number, t: number, k: number, lean: number, size: number) {
    const p = curve(path, e);
    const a = curve(path, Math.max(0, e - 0.01));
    const b = curve(path, Math.min(1, e + 0.01));
    const turn = (Math.atan2(b[1] - a[1], b[0] - a[0]) + Math.PI / 2) * lean;
    this.drawBird(p[0], p[1], k * size, 1, turn, 0.45 + 0.55 * Math.abs(Math.cos(t * Math.PI * 3)));
  }

  /** The bird brings a letter: it lands, and folds itself back into the sealed envelope. */
  private async arrive() {
    const end = this.middle();
    const path = [-120, -60, this.width * 0.18, end.y + 150, end.x, end.y] as const;
    await this.anim(980, (t) => {
      const e = 1 - (1 - t) ** 2.2;
      this.wipe();
      this.fly(path, e, t, end.k, e > 0.72 ? 1 - glide((e - 0.72) / 0.28) : 1, mix(0.62, 1, e));
    });
    await this.anim(660, (t) => {
      this.wipe();
      this.drawBird(end.x, end.y, end.k, 1 - t);
    });
  }

  private async crack() {
    const place = this.middle();
    const y = place.y + this.paper.tip * place.k;
    await this.anim(380, (t) => {
      this.wipe();
      this.drawEnvelope(place);
      for (const s of [-1, 1]) {
        this.g.save();
        this.g.globalAlpha = 1 - t * t;
        this.g.translate(place.x + s * settle(t) * 46, y + t * t * 70);
        this.g.rotate(s * t * 0.9);
        this.g.scale(place.k, place.k);
        this.g.beginPath();
        for (const [px, py] of [[0, -34], [5, -12], [-5, 4], [3, 34], [s * 40, 34], [s * 40, -34]]) this.g.lineTo(px, py);
        this.g.clip();
        drawSeal(this.g, this.colours);
        this.g.restore();
      }
    });
  }
}

type Path = readonly [number, number, number, number, number, number];
function curve(p: Path, t: number): [number, number] {
  const i = 1 - t;
  return [i * i * p[0] + 2 * i * t * p[2] + t * t * p[4], i * i * p[1] + 2 * i * t * p[3] + t * t * p[5]];
}
function between(a: Box, b: Box, t: number): Box {
  return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), w: mix(a.w, b.w, t), h: mix(a.h, b.h, t) };
}
