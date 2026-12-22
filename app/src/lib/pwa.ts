// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Comprehensive PWA lifecycle: unified service worker registration & safe updates, install prompt
// handling, standalone mode, offline detection, app badging, theme-color sync, OS file handling,
// and local-only Web Share Target handoff.
import { useEffect, useState } from 'react';
import { receiveOrigin, receiving } from './origins';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface LaunchParams {
  files?: Array<{ getFile(): Promise<File> }>;
}

interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void | Promise<void>): void;
}

interface PwaNavigator extends Navigator {
  standalone?: boolean;
}

export type InstallKind = 'prompt' | 'ios' | null;

export interface PwaSnapshot {
  standalone: boolean;
  online: boolean;
  installKind: InstallKind;
  /** This page is older than the one the server gives out now. */
  updateReady: boolean;
}

const listeners = new Set<() => void>();
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let registration: ServiceWorkerRegistration | null = null;
let initialized = false;
let pendingFiles: File[] = [];
let lastUpdateCheck = 0;

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    (navigator as PwaNavigator).standalone === true
  );
}

function detectIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const ios =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const safari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  return ios && safari;
}

let state: PwaSnapshot = {
  standalone: detectStandalone(),
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  installKind: null,
  updateReady: false,
};

function notify() {
  for (const listener of listeners) listener();
}

function patch(partial: Partial<PwaSnapshot>) {
  state = { ...state, ...partial };
  notify();
}

function computeInstallKind(standalone: boolean): InstallKind {
  if (standalone || receiving) return null;
  if (deferredPrompt) return 'prompt';
  if (detectIosSafari()) return 'ios';
  return null;
}

function syncStandaloneAttr(standalone: boolean) {
  document.documentElement.dataset.pwa = standalone ? 'standalone' : 'browser';
}

function deliverFiles(files: File[]) {
  if (!files.length) return;
  pendingFiles = [...pendingFiles, ...files];
  window.dispatchEvent(new CustomEvent('buraq:incoming-files', { detail: { files } }));
}

/** Drains any files that arrived from OS file handling or Web Share Target before SendView mounted. */
export function takePendingPwaFiles(): File[] {
  if (!pendingFiles.length) return [];
  const list = pendingFiles;
  pendingFiles = [];
  return list;
}

function extractReceiveLink(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    if (parsed.origin === receiveOrigin && parsed.pathname.startsWith('/t/')) {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

async function claimShareTarget(token: string) {
  if (!navigator.serviceWorker) return;
  try {
    await navigator.serviceWorker.ready;
    const controller = navigator.serviceWorker.controller;
    if (!controller) return;
    const channel = new MessageChannel();
    const reply = await new Promise<{
      ok?: boolean;
      payload?: { files?: File[]; title?: string; text?: string; url?: string };
    }>((resolve) => {
      const timer = window.setTimeout(() => resolve({ ok: false }), 4000);
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        resolve(data || { ok: false });
      };
      controller.postMessage({ type: 'CLAIM_SHARE', token }, [channel.port2]);
    });
    if (!reply.ok || !reply.payload) return;
    const { files = [], title = '', text = '', url = '' } = reply.payload;
    if (files.length > 0) {
      deliverFiles(files);
      return;
    }
    const combined = [url, text].filter(Boolean).join(' ').trim();
    const receiveLink = extractReceiveLink(combined);
    if (receiveLink) {
      location.assign(receiveLink);
      return;
    }
    const note = [title, text, url].filter(Boolean).join('\n\n').trim();
    if (note) {
      const safeName =
        (title || 'shared-note')
          .replace(/[^\w .-]+/g, '')
          .trim()
          .slice(0, 48) || 'shared-note';
      deliverFiles([new File([note], `${safeName}.txt`, { type: 'text/plain;charset=utf-8' })]);
    }
  } catch {
    /* Ignore transient share handoff failures. */
  }
}

/** The hashed script and stylesheet this page started from, read before any lazy page adds its own. */
const pageAssets =
  typeof document === 'undefined'
    ? []
    : [...document.querySelectorAll('script[type="module"][src], link[rel="stylesheet"][href]')]
        .map((el) => new URL(el.getAttribute('src') ?? el.getAttribute('href') ?? '', location.href).pathname)
        .filter((path) => path.startsWith('/assets/'));
const RELOADED_FROM = 'buraq.reloaded-from';

function readReloadedFrom(): string | null {
  try {
    return sessionStorage.getItem(RELOADED_FROM);
  } catch {
    return null;
  }
}

/**
 * Compares this page with the one the server gives out now. Only a page that is really older says so:
 * pages load network-first, so a waiting service worker says nothing about the page itself.
 */
async function checkPageVersion() {
  if (state.updateReady || !pageAssets.length || readReloadedFrom() === pageAssets.join()) return;
  try {
    const response = await fetch('/', { cache: 'no-store' });
    if (!response.ok) return;
    const html = await response.text();
    // Anything else, such as a captive portal's page, is not an answer.
    if (!html.includes('/assets/')) return;
    if (pageAssets.some((path) => !html.includes(path))) patch({ updateReady: true });
  } catch {
    /* Offline: asked again when the connection or the tab comes back. */
  }
}

/** Loads the current version. Remembers what it left, so the same page never asks twice. */
export function reloadForUpdate() {
  try {
    sessionStorage.setItem(RELOADED_FROM, pageAssets.join());
  } catch {
    /* Without storage the reload still works. */
  }
  location.reload();
}

/**
 * Lets a waiting service worker take over, without a word and without a reload. A running worker
 * holds live download streams, so this waits until nothing is moving in any tab.
 */
async function activateWaitingWorker() {
  const active = navigator.serviceWorker?.controller;
  if (!registration?.waiting || !active) return;
  if ((await anyOtherTabBusy()) || (await workerBusy(active))) return;
  // Read again: a newer worker may have replaced the one that was waiting.
  registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
}

function watchRegistration(reg: ServiceWorkerRegistration) {
  registration = reg;
  void activateWaitingWorker();
  const follow = () => {
    const worker = reg.installing;
    worker?.addEventListener('statechange', () => {
      if (worker.state === 'installed') void activateWaitingWorker();
    });
  };
  follow();
  reg.addEventListener('updatefound', follow);
}

/** Initializes PWA listeners, service worker registration, file handlers and share handoff. */
export function initPwa() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  const standalone = detectStandalone();
  syncStandaloneAttr(standalone);
  patch({
    standalone,
    online: navigator.onLine,
    installKind: computeInstallKind(standalone),
  });

  const displayQuery = window.matchMedia('(display-mode: standalone)');
  displayQuery.addEventListener('change', () => {
    const next = detectStandalone();
    syncStandaloneAttr(next);
    patch({ standalone: next, installKind: computeInstallKind(next) });
  });

  window.addEventListener('online', () => {
    patch({ online: true });
    void checkPageVersion();
  });
  window.addEventListener('offline', () => patch({ online: false }));

  window.addEventListener('beforeinstallprompt', (event) => {
    if (receiving) return;
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    patch({ installKind: computeInstallKind(state.standalone) });
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    patch({ standalone: true, installKind: null });
    syncStandaloneAttr(true);
  });

  // Register unified Service Worker on both sender and receiver origins so offline shell,
  // share-target and /_download/ streaming are always ready.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        watchRegistration(reg);
        lastUpdateCheck = Date.now();
      })
      .catch(() => {
        /* App works normally even when service workers are disabled (e.g. private browsing). */
      });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !registration) return;
      void activateWaitingWorker();
      if (Date.now() - lastUpdateCheck < 15 * 60_000) return;
      lastUpdateCheck = Date.now();
      void registration.update().catch(() => {});
      void checkPageVersion();
    });
  }

  // OS "Open with Buraq" file handler (Chromium / Edge / ChromeOS desktop PWAs).
  const queue = (window as Window & { launchQueue?: LaunchQueue }).launchQueue;
  if (!receiving && queue) {
    queue.setConsumer(async (params) => {
      if (!params.files?.length) return;
      const loaded: File[] = [];
      for (const handle of params.files) {
        try {
          loaded.push(await handle.getFile());
        } catch {
          /* Skip unreadable handles. */
        }
      }
      if (loaded.length) deliverFiles(loaded);
    });
  }

  // Web Share Target handoff (/?shared=<token>).
  if (!receiving) {
    const params = new URLSearchParams(location.search);
    const shared = params.get('shared');
    if (shared) {
      params.delete('shared');
      const qs = params.toString();
      history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
      void claimShareTarget(shared);
    }
  }
}

export function usePwa(): PwaSnapshot {
  const [snapshot, setSnapshot] = useState<PwaSnapshot>(state);
  useEffect(() => {
    const update = () => setSnapshot(state);
    listeners.add(update);
    update();
    return () => {
      listeners.delete(update);
    };
  }, []);
  return snapshot;
}

/** Triggers the browser's native install sheet when available. Returns true if accepted. */
export async function promptInstall(): Promise<boolean> {
  if (!deferredPrompt) return false;
  const prompt = deferredPrompt;
  deferredPrompt = null;
  await prompt.prompt();
  const choice = await prompt.userChoice;
  patch({ installKind: computeInstallKind(state.standalone) });
  return choice.outcome === 'accepted';
}

let tabBusy = false;
const busyChannel =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('buraq-transfer-busy') : null;
if (busyChannel) {
  busyChannel.onmessage = (event) => {
    if (event.data?.type === 'PING' && tabBusy) {
      busyChannel.postMessage({ type: 'BUSY', nonce: event.data.nonce });
    }
  };
}

/** Marks whether this tab currently has an active upload, download, or file save in progress. */
export function setTabTransferBusy(busy: boolean) {
  const finished = tabBusy && !busy;
  tabBusy = busy;
  if (finished) window.setTimeout(() => void activateWaitingWorker(), 1000);
}

async function anyOtherTabBusy(): Promise<boolean> {
  if (tabBusy) return true;
  if (!busyChannel) return false;
  const nonce = Math.random().toString(36).slice(2);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (busy: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      busyChannel.removeEventListener('message', onMsg);
      resolve(busy);
    };
    const onMsg = (event: MessageEvent) => {
      if (event.data?.type === 'BUSY' && event.data.nonce === nonce) finish(true);
    };
    const timer = window.setTimeout(() => finish(false), 180);
    busyChannel.addEventListener('message', onMsg);
    busyChannel.postMessage({ type: 'PING', nonce });
  });
}

async function workerBusy(worker: ServiceWorker | null | undefined): Promise<boolean> {
  if (!worker) return false;
  const channel = new MessageChannel();
  const reply = await new Promise<{ busy?: boolean }>((resolve) => {
    const timer = window.setTimeout(() => resolve({ busy: true }), 3000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      resolve(data || { busy: true });
    };
    worker.postMessage({ type: 'CHECK_BUSY' }, [channel.port2]);
  });
  return !!reply.busy;
}

/** Keeps the installed PWA's OS icon badge synchronized with the unread inbox count. */
export function syncAppBadge(count: number | null) {
  const nav = navigator as PwaNavigator;
  if (count && count > 0) {
    if (nav.setAppBadge) void nav.setAppBadge(count).catch(() => {});
  } else if (nav.clearAppBadge) {
    void nav.clearAppBadge().catch(() => {});
  }
}

/** Updates <meta name="theme-color"> so OS window chrome matches the active view and theme. */
export function syncThemeColor(dark: boolean, onStage: boolean) {
  const color = onStage ? (dark ? '#1f1826' : '#f0b67c') : dark ? '#201d24' : '#fcfaf7';
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  if (meta.content !== color) meta.content = color;
}
