// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Persistent state and viewport geometry for Buraq's event-triggered walkthrough cues.

export type GuideStepId =
  | 'live-link'
  | 'saved-links'
  | 'links-backup'
  | 'links-lock'
  | 'nearby-code'
  | 'deliver-self'
  | 'deliver-others'
  | 'inbox-privacy'
  | 'pro-controls'
  | 'guest-account'
  | 'pro-overview';

export interface GuideState {
  seen: Partial<Record<GuideStepId, true>>;
  silenced: boolean;
  /** Completed sends observed by this client, used to pace later-stage tips. */
  sends: number;
}

export type GuideSide = 'top' | 'bottom' | 'left' | 'right';

export interface BoxRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface CutoutRect extends BoxRect {
  right: number;
  bottom: number;
  radius: number;
}

export interface GuideLayout {
  cutout: CutoutRect;
  side: GuideSide;
  cardTop: number;
  cardLeft: number;
  /** Offset of the pointer beak along the card's facing edge, in pixels. */
  arrowOffset: number;
  /** True when the viewport is too tight to place the card beside the cutout cleanly. */
  floating: boolean;
}

const STORAGE_KEY = 'buraq.guide.v1';

const EMPTY_STATE: GuideState = { seen: {}, silenced: false, sends: 0 };

const KNOWN_STEPS = new Set<string>([
  'live-link',
  'saved-links',
  'links-backup',
  'links-lock',
  'nearby-code',
  'deliver-self',
  'deliver-others',
  'inbox-privacy',
  'pro-controls',
  'guest-account',
  'pro-overview',
]);

function readState(): GuideState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY_STATE;
    const parsed = JSON.parse(raw) as { seen?: Record<string, unknown>; silenced?: unknown; sends?: unknown };
    if (!parsed || typeof parsed !== 'object') return EMPTY_STATE;
    const seen: Partial<Record<GuideStepId, true>> = {};
    if (parsed.seen && typeof parsed.seen === 'object') {
      for (const [key, value] of Object.entries(parsed.seen)) {
        if (value === true && KNOWN_STEPS.has(key)) {
          seen[key as GuideStepId] = true;
        }
      }
    }
    const sends =
      typeof parsed.sends === 'number' && Number.isFinite(parsed.sends) && parsed.sends > 0
        ? Math.floor(parsed.sends)
        : 0;
    return { seen, silenced: parsed.silenced === true, sends };
  } catch {
    return EMPTY_STATE;
  }
}

function writeState(next: GuideState): void {
  try {
    if (!next.silenced && next.sends === 0 && Object.keys(next.seen).length === 0) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    /* Storage may be unavailable; keep state in memory. */
  }
}

let currentState: GuideState = readState();
let resetEpoch = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function updateState(next: GuideState): void {
  currentState = next;
  writeState(next);
  emit();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    currentState = readState();
    emit();
  });
}

export function getGuideState(): GuideState {
  return currentState;
}

export function getGuideResetEpoch(): number {
  return resetEpoch;
}

export function subscribeGuide(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isStepEligible(id: GuideStepId, state: GuideState = currentState): boolean {
  return !state.silenced && !state.seen[id];
}

export function hasGuideHistory(state: GuideState = currentState): boolean {
  return state.silenced || Object.keys(state.seen).length > 0;
}

export function completeGuideStep(id: GuideStepId): void {
  if (currentState.seen[id]) return;
  updateState({
    ...currentState,
    seen: { ...currentState.seen, [id]: true },
  });
}

export function recordGuideSend(): void {
  updateState({
    ...currentState,
    sends: currentState.sends + 1,
  });
}

export function silenceGuide(): void {
  if (currentState.silenced) return;
  updateState({ ...currentState, silenced: true });
}

export function resetGuide(): void {
  resetEpoch += 1;
  updateState({ seen: {}, silenced: false, sends: currentState.sends });
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export type GuidePad = number | { x: number; y: number };

/**
 * Computes the spotlight cutout and collision-aware popover card coordinates so the guidance
 * note never clips outside the viewport and its beak points toward the focused element's center.
 */
export function computeGuideLayout(
  target: BoxRect,
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  options: { pad?: GuidePad; radius?: number; preferred?: GuideSide } = {},
): GuideLayout {
  const padX = typeof options.pad === 'number' ? options.pad : (options.pad?.x ?? 8);
  const padY = typeof options.pad === 'number' ? options.pad : (options.pad?.y ?? 8);
  const edgeMargin = 6;
  const cardInset = 12;
  const gap = 14;

  const left = clamp(target.left - padX, edgeMargin, Math.max(edgeMargin, viewport.width - edgeMargin));
  const top = clamp(target.top - padY, edgeMargin, Math.max(edgeMargin, viewport.height - edgeMargin));
  const right = clamp(target.left + target.width + padX, left, viewport.width - edgeMargin);
  const bottom = clamp(target.top + target.height + padY, top, viewport.height - edgeMargin);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  const rawRadius = options.radius ?? 14;
  const radius = Math.min(rawRadius, width / 2, height / 2);

  const cutout: CutoutRect = { top, left, right, bottom, width, height, radius };
  const centerX = left + width / 2;
  const centerY = top + height / 2;

  const order: GuideSide[] = [];
  const candidates: GuideSide[] = options.preferred
    ? [options.preferred, 'bottom', 'top', 'left', 'right']
    : ['bottom', 'top', 'right', 'left'];
  for (const s of candidates) {
    if (!order.includes(s)) order.push(s);
  }

  const space: Record<GuideSide, number> = {
    bottom: viewport.height - bottom - gap - cardInset,
    top: top - gap - cardInset,
    right: viewport.width - right - gap - cardInset,
    left: left - gap - cardInset,
  };

  const fits = (side: GuideSide): boolean =>
    side === 'top' || side === 'bottom' ? space[side] >= card.height : space[side] >= card.width;

  let chosen = order.find(fits);
  let floating = false;

  if (!chosen) {
    // Pick the side with the best relative room; if still overlapping heavily, float cleanly inside viewport.
    const ranked = [...order].sort((a, b) => {
      const ratioA = a === 'top' || a === 'bottom' ? space[a] / Math.max(1, card.height) : space[a] / Math.max(1, card.width);
      const ratioB = b === 'top' || b === 'bottom' ? space[b] / Math.max(1, card.height) : space[b] / Math.max(1, card.width);
      return ratioB - ratioA;
    });
    chosen = ranked[0];
    if (
      (chosen === 'top' || chosen === 'bottom') &&
      space[chosen] < card.height * 0.65
    ) {
      floating = true;
    } else if (
      (chosen === 'left' || chosen === 'right') &&
      space[chosen] < card.width * 0.65
    ) {
      floating = true;
    }
  }

  const maxLeft = Math.max(cardInset, viewport.width - card.width - cardInset);
  const maxTop = Math.max(cardInset, viewport.height - card.height - cardInset);

  let cardTop = cardInset;
  let cardLeft = cardInset;
  let arrowOffset = 28;

  if (floating) {
    cardLeft = clamp(centerX - card.width / 2, cardInset, maxLeft);
    // Float near the bottom unless the target sits low, in which case float near the top.
    cardTop = centerY > viewport.height * 0.55 ? cardInset : maxTop;
  } else if (chosen === 'bottom') {
    cardTop = clamp(bottom + gap, cardInset, maxTop);
    cardLeft = clamp(centerX - card.width / 2, cardInset, maxLeft);
    arrowOffset = clamp(centerX - cardLeft, 24, Math.max(24, card.width - 24));
  } else if (chosen === 'top') {
    cardTop = clamp(top - gap - card.height, cardInset, maxTop);
    cardLeft = clamp(centerX - card.width / 2, cardInset, maxLeft);
    arrowOffset = clamp(centerX - cardLeft, 24, Math.max(24, card.width - 24));
  } else if (chosen === 'left') {
    cardLeft = clamp(left - gap - card.width, cardInset, maxLeft);
    cardTop = clamp(centerY - card.height / 2, cardInset, maxTop);
    arrowOffset = clamp(centerY - cardTop, 24, Math.max(24, card.height - 24));
  } else {
    cardLeft = clamp(right + gap, cardInset, maxLeft);
    cardTop = clamp(centerY - card.height / 2, cardInset, maxTop);
    arrowOffset = clamp(centerY - cardTop, 24, Math.max(24, card.height - 24));
  }

  return {
    cutout,
    side: chosen,
    cardTop: Math.round(cardTop),
    cardLeft: Math.round(cardLeft),
    arrowOffset: Math.round(arrowOffset),
    floating,
  };
}

/**
 * Builds an even-odd SVG path covering the full viewport with a crisp rounded cutout around `cutout`.
 */
export function cutoutSvgPath(viewportWidth: number, viewportHeight: number, cutout: CutoutRect): string {
  const { left: x, top: y, width: w, height: h, radius: r } = cutout;
  const outer = `M0 0H${viewportWidth}V${viewportHeight}H0Z`;
  if (w <= 0 || h <= 0) return outer;
  const cr = Math.max(0, Math.min(r, w / 2, h / 2));
  const inner =
    `M${x + cr} ${y}` +
    `H${x + w - cr}` +
    `A${cr} ${cr} 0 0 1 ${x + w} ${y + cr}` +
    `V${y + h - cr}` +
    `A${cr} ${cr} 0 0 1 ${x + w - cr} ${y + h}` +
    `H${x + cr}` +
    `A${cr} ${cr} 0 0 1 ${x} ${y + h - cr}` +
    `V${y + cr}` +
    `A${cr} ${cr} 0 0 1 ${x + cr} ${y}Z`;
  return `${outer} ${inner}`;
}
