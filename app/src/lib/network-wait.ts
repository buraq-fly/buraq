// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Connection quality estimates can change as a request speeds up or slows down.
export function waitUntilOnline(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (navigator.onLine) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      window.removeEventListener('online', finish);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    window.addEventListener('online', finish, { once: true });
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function waitForNetwork(ms: number, signal: AbortSignal, wakeEarly = true) {
  signal.throwIfAborted();
  if (wakeEarly && !navigator.onLine) {
    await waitUntilOnline(signal);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener('buraq-retry', retry);
      window.removeEventListener('buraq-route', retry);
      window.removeEventListener('online', retry);
      window.removeEventListener('offline', finish);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const retry = () => {
      if (navigator.onLine) finish();
    };
    const timer = setTimeout(finish, ms);
    if (wakeEarly) {
      window.addEventListener('buraq-retry', retry);
      window.addEventListener('buraq-route', retry);
      window.addEventListener('online', retry);
      window.addEventListener('offline', finish);
    }
    signal.addEventListener('abort', finish, { once: true });
  });
  await waitUntilOnline(signal);
}

// Arm only while waiting for the network. Slow disks and decryption need no deadline.
export function watchdog(parent: AbortSignal, initial: number, adaptive = false) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const interrupt = () => stop.abort(new DOMException('Connection interrupted.', 'NetworkError'));
  let timer: ReturnType<typeof setTimeout>;
  let last = performance.now(), gap = initial / 4;
  function arm(overrideMs?: number) {
    clearTimeout(timer);
    const delay = overrideMs ?? (adaptive ? Math.min(30000, Math.max(15000, gap * 4)) : initial);
    timer = setTimeout(interrupt, delay);
  }
  function progress() {
    const now = performance.now();
    gap = gap * 0.75 + (now - last) * 0.25;
    last = now;
    arm();
  }
  window.addEventListener('buraq-route', interrupt);
  window.addEventListener('offline', interrupt);
  arm();
  return { signal, progress, arm, disarm: () => clearTimeout(timer), close() {
    clearTimeout(timer);
    window.removeEventListener('buraq-route', interrupt);
    window.removeEventListener('offline', interrupt);
    stop.abort();
  } };
}
