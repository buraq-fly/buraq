// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { Component, createRef, type PointerEvent, type ReactNode } from 'react';
import { Director, type Scene } from './director';
import './fold.css';

interface Props {
  scene: Scene;
  /** How many of the 24 pieces have arrived, while an envelope is crossing. */
  pieces?: number;
  /** Files are being held over the page, so the paper opens a little to take them. */
  raised?: boolean;
  /** Counts wrong passphrases: each one makes the envelope shake its head. */
  refused?: number;
  labelledBy: string;
  /** Called once the paper has settled in a scene, straight away where nothing moves. */
  onRest?: (scene: Scene) => void;
  className?: string;
  /** What lies on the desk: the card, the sheet, or the link. */
  desk: ReactNode;
  /** Words and actions under it. */
  children: ReactNode;
}

/**
 * The desk where sending and receiving happen. Everything on it is ordinary, usable page content;
 * `Director` only plays the short move from one scene to the next. This is a class because the
 * paper has to be pictured in the moment before React replaces it.
 */
export class Fold extends Component<Props> {
  private readonly root = createRef<HTMLElement>();
  private readonly canvas = createRef<HTMLCanvasElement>();
  private director: Director | null = null;

  componentDidMount() {
    this.director = new Director(this.root.current!, this.canvas.current!, this.props.scene, (scene) => this.props.onRest?.(scene));
    this.director.pieces(this.props.pieces ?? 0);
  }

  componentWillUnmount() {
    this.director?.destroy();
    this.director = null;
  }

  getSnapshotBeforeUpdate(prev: Props) {
    if (prev.scene !== this.props.scene) this.director?.keep(prev.scene);
    return null;
  }

  componentDidUpdate(prev: Props) {
    const { scene, pieces = 0, raised, refused = 0 } = this.props;
    this.director?.pieces(pieces);
    this.director?.show(scene);
    if (scene !== prev.scene) this.follow();
    if (!!raised !== !!prev.raised) this.director?.lift(raised ? 0.3 : 0);
    if (refused > (prev.refused ?? 0)) this.director?.shake();
  }

  /** On a small screen the button may be far below the paper: bring the paper back into view. */
  private follow() {
    const root = this.root.current;
    const desk = root?.querySelector('[data-desk]');
    if (!root || !desk || !root.offsetWidth || desk.getBoundingClientRect().top >= 0) return;
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
  }

  /** Turns the link into its QR code or back. The page must already show the end result. */
  code(on: boolean, cells: [number, number][], size: number) {
    void this.director?.code(on, cells, size);
  }

  private readonly hover = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || this.props.raised || !(event.target instanceof Element)) return;
    const card = event.target.closest('button[data-paper="card"]');
    if (!card || (event.relatedTarget instanceof Node && card.contains(event.relatedTarget))) return;
    this.director?.lift(event.type === 'pointerover' ? 0.09 : 0);
  };

  render() {
    const { scene, labelledBy, className, desk, children } = this.props;
    return (
      <section
        ref={this.root}
        className={'fold is-' + scene + (className ? ' ' + className : '')}
        aria-labelledby={labelledBy}
        onPointerOver={this.hover}
        onPointerOut={this.hover}
      >
        <canvas ref={this.canvas} aria-hidden="true" />
        <div className="fold-in">
          <div className="fold-desk" data-desk>
            {desk}
          </div>
          <div className="fold-under">{children}</div>
        </div>
      </section>
    );
  }
}
