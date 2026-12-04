// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState } from 'react';
import { Lanternwing, type LanternwingMode } from './Lanternwing';

const FLASH_MS = 1900;
const FADE_MS = 200;

/**
 * The Lanternwing beside a transfer's progress, shown only while something happens: it carries the lamp while
 * files are sealed and travel, filling as bytes arrive, and flashes once when a link is ready or a
 * file is saved, then leaves. At rest it is not mounted at all, so it costs nothing.
 */
export function StageMark({ mode, fill = 1, pulseKey = 0 }: {
  mode: LanternwingMode;
  fill?: number;
  pulseKey?: number;
}) {
  const working = mode === 'preparing' || mode === 'sending';
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (mode !== 'ready') return;
    setFlash(true);
    const timer = window.setTimeout(() => setFlash(false), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [mode, pulseKey]);
  const shown = working || (mode === 'ready' && flash);

  const [mounted, setMounted] = useState(shown);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (shown) {
      setMounted(true);
      const frame = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(frame);
    }
    setEntered(false);
    const timer = window.setTimeout(() => setMounted(false), FADE_MS);
    return () => window.clearTimeout(timer);
  }, [shown]);

  if (!mounted) return null;
  return (
    <div className={'stage-mark' + (entered ? ' in' : '')} aria-hidden="true">
      <Lanternwing mode={mode} fill={fill} pulseKey={pulseKey} withGlow={false} withRing />
    </div>
  );
}
