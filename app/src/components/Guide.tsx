// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Action- and state-triggered walkthrough engine shared by the web app and desktop window.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, X } from 'lucide-react';
import {
  completeGuideStep,
  computeGuideLayout,
  cutoutSvgPath,
  getGuideResetEpoch,
  getGuideState,
  hasGuideHistory,
  isStepEligible,
  resetGuide,
  silenceGuide,
  subscribeGuide,
  type GuideLayout,
  type GuidePad,
  type GuideSide,
  type GuideState,
  type GuideStepId,
} from '../lib/guide';
import '../styles/guide.css';

export interface GuideCueSpec {
  id: GuideStepId;
  /** CSS selector or getter returning the element to spotlight. */
  target: string | (() => HTMLElement | null);
  /** Higher priority wins when multiple cues are active on the same view. */
  priority: number;
  /** Settling delay before showing so enter animations finish first. */
  delayMs?: number;
  /** Breathing room around the target element in pixels (uniform or separate x/y). */
  pad?: GuidePad;
  /** Preferred side for the guidance card relative to the target. */
  side?: GuideSide;
  /** An offer rather than help: it leaves the page usable, undimmed and with the focus where it was. */
  quiet?: boolean;
  title: ReactNode;
  body: string;
  /** Optional navigation/action button that acts on the spotlighted feature directly. */
  action?: {
    label: string;
    run: () => void;
  };
  /** Custom label for the dismiss button (defaults to "Got it"). */
  dismissLabel?: string;
  /** True when clicking anywhere on the target itself completes the step. */
  completeOnTargetClick?: boolean;
  /** If the cue unmounts on its own after being visible at least this long, mark it seen. */
  completeAfterVisibleMs?: number;
}

interface CandidateEntry {
  id: GuideStepId;
  getSpec: () => GuideCueSpec | null;
}

interface GuideRegistry {
  register: (entry: CandidateEntry) => () => void;
}

const GuideContext = createContext<GuideRegistry | null>(null);

export function useGuideState(): GuideState {
  return useSyncExternalStore(subscribeGuide, getGuideState, getGuideState);
}

/**
 * Registers a contextual walkthrough cue while `spec` is non-null.
 * Keeps the latest callbacks/copy in a ref so parent timer ticks never restart the cue.
 */
export function useGuideCue(spec: GuideCueSpec | null): void {
  const registry = useContext(GuideContext);
  const specRef = useRef<GuideCueSpec | null>(spec);
  specRef.current = spec;
  const activeId = spec?.id ?? null;

  useEffect(() => {
    if (!registry || !activeId) return;
    return registry.register({
      id: activeId,
      getSpec: () => specRef.current,
    });
  }, [registry, activeId]);
}

function hasBlockingOverlay(): boolean {
  return !!(
    document.getElementById('boot-screen') ||
    document.querySelector('dialog[open], .d-modal-backdrop, .drop-veil, .dropdown-options')
  );
}

function isVisibleElement(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden]')) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function resolveTarget(target: GuideCueSpec['target']): HTMLElement | null {
  if (typeof target !== 'string') {
    const el = target();
    return isVisibleElement(el) ? el : null;
  }
  const matches = document.querySelectorAll<HTMLElement>(target);
  for (const el of matches) {
    if (isVisibleElement(el)) return el;
  }
  return null;
}

function targetRadius(el: HTMLElement, pad: number): number {
  const rect = el.getBoundingClientRect();
  const raw = getComputedStyle(el).borderRadius.split(' ')[0] || '0';
  let base = 0;
  if (raw.endsWith('%')) {
    const pct = parseFloat(raw);
    if (Number.isFinite(pct)) base = (Math.min(rect.width, rect.height) * pct) / 100;
  } else {
    const px = parseFloat(raw);
    if (Number.isFinite(px)) base = px;
  }
  const minDim = Math.min(rect.width, rect.height);
  if (base >= minDim * 0.45) {
    return (minDim + pad * 2) / 2;
  }
  return Math.max(10, Math.min(24, base + Math.min(pad, 6)));
}

function isInteractiveTarget(node: EventTarget | null, root: HTMLElement): boolean {
  if (!(node instanceof Element)) return false;
  const interactive = node.closest('button, a, input, select, textarea, summary, [role="button"], [role="tab"]');
  return !!interactive && root.contains(interactive);
}

export function GuideProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  const state = useGuideState();
  const resetEpoch = useSyncExternalStore(subscribeGuide, getGuideResetEpoch, getGuideResetEpoch);
  const candidatesRef = useRef<Map<GuideStepId, CandidateEntry>>(new Map());
  const suppressedRef = useRef<Set<GuideStepId>>(new Set());
  const [version, setVersion] = useState(0);
  const [blocked, setBlocked] = useState(() => (typeof document !== 'undefined' ? hasBlockingOverlay() : false));
  const [presented, setPresented] = useState<{ id: GuideStepId; target: HTMLElement } | null>(null);
  const shownAtRef = useRef<{ id: GuideStepId; at: number; completeAfterVisibleMs?: number } | null>(null);

  // Clear sibling suppressions whenever the user resets tips.
  useEffect(() => {
    suppressedRef.current.clear();
    setVersion((v) => v + 1);
  }, [resetEpoch]);

  const register = useCallback((entry: CandidateEntry) => {
    candidatesRef.current.set(entry.id, entry);
    setVersion((v) => v + 1);
    return () => {
      const current = candidatesRef.current.get(entry.id);
      if (current === entry) {
        candidatesRef.current.delete(entry.id);
        suppressedRef.current.delete(entry.id);
        setVersion((v) => v + 1);
      }
    };
  }, []);

  const registryRef = useRef<GuideRegistry>({ register });
  registryRef.current.register = register;

  // Pick the highest-priority eligible, non-suppressed candidate currently mounted.
  let chosen: GuideCueSpec | null = null;
  if (enabled && !state.silenced) {
    for (const entry of candidatesRef.current.values()) {
      if (!isStepEligible(entry.id, state)) continue;
      if (suppressedRef.current.has(entry.id)) continue;
      const spec = entry.getSpec();
      if (!spec) continue;
      if (!chosen || spec.priority > chosen.priority) chosen = spec;
    }
  }
  const chosenId = chosen?.id ?? null;

  // Watch for modals, dropdowns, drag veils, or the initial boot cover while any cue is eligible.
  useEffect(() => {
    if (!enabled || state.silenced || !chosenId) {
      setBlocked(false);
      return;
    }
    const sync = () => {
      const next = hasBlockingOverlay();
      setBlocked((prev) => (prev === next ? prev : next));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => observer.disconnect();
  }, [enabled, state.silenced, chosenId]);

  // Settle delay and target lookup before presenting the spotlight.
  useEffect(() => {
    const finishTransientIfReadable = () => {
      const shown = shownAtRef.current;
      if (
        shown &&
        shown.completeAfterVisibleMs !== undefined &&
        performance.now() - shown.at >= shown.completeAfterVisibleMs
      ) {
        completeGuideStep(shown.id);
      }
      shownAtRef.current = null;
    };

    if (!enabled || state.silenced || blocked || !chosenId) {
      if (shownAtRef.current) finishTransientIfReadable();
      setPresented(null);
      return;
    }

    // If this exact cue is already presented and its target is still visible, keep it steady.
    if (presented && presented.id === chosenId && isVisibleElement(presented.target)) {
      return;
    }

    if (presented && presented.id !== chosenId) {
      finishTransientIfReadable();
      setPresented(null);
    }

    const entry = candidatesRef.current.get(chosenId);
    const spec = entry?.getSpec();
    if (!spec) {
      setPresented(null);
      return;
    }

    let cancelled = false;
    let attempt = 0;
    let timer = 0;

    const tryPresent = () => {
      if (cancelled) return;
      if (hasBlockingOverlay()) {
        setBlocked(true);
        return;
      }
      const latest = candidatesRef.current.get(chosenId)?.getSpec();
      if (!latest) return;
      const el = resolveTarget(latest.target);
      if (el) {
        const rect = el.getBoundingClientRect();
        const needsScroll = rect.top < 24 || rect.bottom > window.innerHeight - 24;
        if (needsScroll) {
          const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
          const block: ScrollLogicalPosition = rect.height < window.innerHeight * 0.65 ? 'center' : 'nearest';
          el.scrollIntoView({ block, inline: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
        }
        shownAtRef.current = {
          id: chosenId,
          at: performance.now(),
          completeAfterVisibleMs: latest.completeAfterVisibleMs,
        };
        setPresented({ id: chosenId, target: el });
        return;
      }
      if (attempt < 4) {
        attempt += 1;
        timer = window.setTimeout(tryPresent, 180);
      }
    };

    timer = window.setTimeout(tryPresent, spec.delayMs ?? 360);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, state.silenced, blocked, chosenId, version]);

  const activeSpec =
    presented && !blocked && enabled && !state.silenced
      ? candidatesRef.current.get(presented.id)?.getSpec() ?? null
      : null;

  const dismiss = useCallback(() => {
    if (!presented) return;
    // Suppress sibling cues already mounted on the same view so dismissing never triggers a chain.
    for (const id of candidatesRef.current.keys()) {
      if (id !== presented.id) suppressedRef.current.add(id);
    }
    shownAtRef.current = null;
    completeGuideStep(presented.id);
    setPresented(null);
  }, [presented]);

  const act = useCallback(
    (run?: () => void) => {
      if (!presented) return;
      shownAtRef.current = null;
      completeGuideStep(presented.id);
      setPresented(null);
      run?.();
    },
    [presented],
  );

  const silence = useCallback(() => {
    shownAtRef.current = null;
    silenceGuide();
    setPresented(null);
  }, []);

  return (
    <GuideContext.Provider value={registryRef.current}>
      {children}
      {presented && activeSpec && (
        <GuideSpotlight
          spec={activeSpec}
          target={presented.target}
          onDismiss={dismiss}
          onAct={act}
          onSilence={silence}
        />
      )}
    </GuideContext.Provider>
  );
}

function GuideSpotlight({
  spec,
  target,
  onDismiss,
  onAct,
  onSilence,
}: {
  spec: GuideCueSpec;
  target: HTMLElement;
  onDismiss: () => void;
  onAct: (run?: () => void) => void;
  onSilence: () => void;
}) {
  const titleId = useId();
  const bodyId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [layout, setLayout] = useState<GuideLayout | null>(null);

  const measure = useCallback(() => {
    if (!isVisibleElement(target)) {
      setLayout(null);
      return;
    }
    const rootRect = rootRef.current?.getBoundingClientRect();
    const ox = rootRect ? rootRect.left : 0;
    const oy = rootRect ? rootRect.top : 0;
    const vw = rootRect && rootRect.width > 0 ? rootRect.width : window.innerWidth;
    const vh = rootRect && rootRect.height > 0 ? rootRect.height : window.innerHeight;
    setViewport((prev) => (prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh }));
    const rect = target.getBoundingClientRect();
    const pad = spec.pad ?? 8;
    const radiusPad = typeof pad === 'number' ? pad : Math.min(pad.x, pad.y);
    const cardEl = cardRef.current;
    const cardSize = cardEl
      ? { width: cardEl.offsetWidth || Math.min(296, vw - 24), height: cardEl.offsetHeight || 148 }
      : { width: Math.min(296, vw - 24), height: 148 };
    const next = computeGuideLayout(
      { top: rect.top - oy, left: rect.left - ox, width: rect.width, height: rect.height },
      cardSize,
      { width: vw, height: vh },
      { pad, radius: targetRadius(target, radiusPad), preferred: spec.side },
    );
    setLayout(next);
  }, [target, spec.pad, spec.side]);

  useLayoutEffect(() => {
    measure();
    // Re-measure on the next frame once rootRef and cardRef have painted with exact dimensions.
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [measure]);

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(target);
    if (rootRef.current) ro.observe(rootRef.current);
    if (cardRef.current) ro.observe(cardRef.current);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [target, measure]);

  // Focus the guidance card cleanly once visible without scrolling the page.
  useEffect(() => {
    if (layout && !spec.quiet) cardRef.current?.focus({ preventScroll: true });
  }, [spec.id, spec.quiet, !!layout]);

  // Escape dismisses only the walkthrough cue, never a drawer underneath.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onDismiss();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onDismiss]);

  // Clicking the highlighted target itself completes the cue seamlessly while letting the click proceed.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const node = event.target;
      if (!(node instanceof Node) || !target.contains(node)) return;
      if (spec.completeOnTargetClick || isInteractiveTarget(node, target)) {
        onAct();
      }
    };
    window.addEventListener('click', onClick, true);
    return () => window.removeEventListener('click', onClick, true);
  }, [target, spec.completeOnTargetClick, onAct]);

  const cutout = layout?.cutout;
  const side = layout?.side ?? 'bottom';
  const floating = layout?.floating ?? false;
  const veilPath = cutout ? cutoutSvgPath(viewport.width, viewport.height, cutout) : '';
  const beakStyle =
    side === 'top' || side === 'bottom'
      ? { left: `${layout?.arrowOffset ?? 28}px` }
      : { top: `${layout?.arrowOffset ?? 28}px` };

  return createPortal(
    <div ref={rootRef} className="guide-root" data-guide-step={spec.id}>
      {layout && cutout && (
        <>
          {!spec.quiet && (
            <>
              <svg
                className="guide-veil"
                viewBox={`0 0 ${viewport.width} ${viewport.height}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path d={veilPath} fillRule="evenodd" />
              </svg>

              {/* Four click shields around the cutout keep focus on the highlighted element and dismiss on outside click. */}
              <div
                className="guide-shield"
                aria-hidden="true"
                style={{ top: 0, left: 0, width: viewport.width, height: Math.max(0, cutout.top) }}
                onClick={onDismiss}
              />
              <div
                className="guide-shield"
                aria-hidden="true"
                style={{
                  top: cutout.bottom,
                  left: 0,
                  width: viewport.width,
                  height: Math.max(0, viewport.height - cutout.bottom),
                }}
                onClick={onDismiss}
              />
              <div
                className="guide-shield"
                aria-hidden="true"
                style={{
                  top: cutout.top,
                  left: 0,
                  width: Math.max(0, cutout.left),
                  height: cutout.height,
                }}
                onClick={onDismiss}
              />
              <div
                className="guide-shield"
                aria-hidden="true"
                style={{
                  top: cutout.top,
                  left: cutout.right,
                  width: Math.max(0, viewport.width - cutout.right),
                  height: cutout.height,
                }}
                onClick={onDismiss}
              />

              <div
                className="guide-ring"
                aria-hidden="true"
                style={{
                  top: cutout.top,
                  left: cutout.left,
                  width: cutout.width,
                  height: cutout.height,
                  borderRadius: cutout.radius,
                }}
              />
            </>
          )}

          <section
            ref={cardRef}
            className="guide-card"
            role="dialog"
            aria-modal="false"
            aria-labelledby={titleId}
            aria-describedby={bodyId}
            tabIndex={-1}
            data-side={floating ? undefined : side}
            style={{ top: layout.cardTop, left: layout.cardLeft }}
          >
            {!floating && <span className="guide-beak" style={beakStyle} aria-hidden="true" />}
            <div className="guide-head">
              <h2 id={titleId} className="guide-title">
                {spec.title}
              </h2>
              <button type="button" className="guide-close" aria-label="Dismiss tip" onClick={onDismiss}>
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <p id={bodyId} className="guide-body">
              {spec.body}
            </p>
            <div className="guide-foot">
              {spec.action ? (
                <>
                  <button
                    type="button"
                    className="guide-btn-primary"
                    onClick={() => onAct(spec.action!.run)}
                  >
                    {spec.action.label}
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                  <button type="button" className="guide-btn-secondary" onClick={onDismiss}>
                    {spec.dismissLabel ?? 'Got it'}
                  </button>
                </>
              ) : (
                <button type="button" className="guide-btn-primary" onClick={onDismiss}>
                  {spec.dismissLabel ?? 'Got it'}
                </button>
              )}
              <button type="button" className="guide-btn-quiet" onClick={onSilence}>
                Hide tips
              </button>
            </div>
          </section>
        </>
      )}
    </div>,
    document.body,
  );
}

/** Quiet control shown once tips have been seen or hidden, letting people replay them anytime. */
export function GuideReplayButton() {
  const state = useGuideState();
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 2400);
    return () => window.clearTimeout(timer);
  }, [done]);

  if (!done && !hasGuideHistory(state)) return null;

  return (
    <button
      type="button"
      className="guide-replay"
      data-done={done || undefined}
      onClick={() => {
        resetGuide();
        setDone(true);
      }}
    >
      {done ? 'Tips reset' : 'Replay tips'}
    </button>
  );
}
