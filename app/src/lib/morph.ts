// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { flushSync } from 'react-dom';

interface ViewTransition {
  ready: Promise<void>;
  finished: Promise<void>;
  updateCallbackDone: Promise<void>;
}

let current = 0;

/**
 * Commits a state change while the task card reshapes from its old box to its new one.
 * Only elements named under `html.morphing` take part, so the rest of the page stays live.
 * Resolves once the change is in the DOM.
 */
export async function morph(update: () => void) {
  const start = (document as Document & {
    startViewTransition?: (update: () => void) => ViewTransition;
  }).startViewTransition;
  if (!start || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    update();
    return;
  }
  const run = ++current;
  const root = document.documentElement;
  root.classList.add('morphing');
  const transition = start.call(document, () => flushSync(update));
  transition.ready.catch(() => {});
  void transition.finished
    .catch(() => {})
    .then(() => {
      if (run === current) root.classList.remove('morphing');
    });
  await transition.updateCallbackDone;
}
