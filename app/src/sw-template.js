// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Unified Buraq Service Worker:
//   1. Ephemeral same-origin decrypted download streams (/_download/*). Plaintext is never cached.
//   2. Local-only Web Share Target handoff (POST /share-target). Shared files never hit the network.
//   3. Deterministic static app-shell precaching for instant startup and offline access.
//      API traffic, presigned storage URLs, release metadata, and transfer keys are never cached.

const CACHE_PREFIX = 'buraq-shell-';
const CACHE_NAME = CACHE_PREFIX + __BURAQ_SW_HASH__;
const PRECACHE_URLS = __BURAQ_PRECACHE__;

const downloads = new Map();
const sharedPayloads = new Map();

self.addEventListener('install', (event) => {
  const firstInstall = !self.registration.active;
  event.waitUntil(
    (async () => {
      if (PRECACHE_URLS.length > 0) {
        const cache = await caches.open(CACHE_NAME);
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            try {
              const res = await fetch(new Request(url, { cache: 'reload' }));
              if (res.ok && res.type === 'basic') {
                await cache.put(url, res);
              }
            } catch {
              /* Individual non-critical assets are populated on demand if offline during install. */
            }
          }),
        );
      }
      // On first install (no previous controller), activate right away so /_download/ streaming works immediately.
      if (firstInstall) {
        await self.skipWaiting();
      }
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Keep the previous version too: a tab still open on it may need one of its pages.
      const older = (await caches.keys()).filter(
        (name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME,
      );
      await Promise.all(older.slice(0, -1).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

const activeDownloads = new Set();

/** Anything held only in this worker's memory, which a newer worker would lose. */
const busy = () => downloads.size > 0 || activeDownloads.size > 0 || sharedPayloads.size > 0;

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  if (data.type === 'CHECK_BUSY') {
    if (port) port.postMessage({ busy: busy() });
    return;
  }

  if (data.type === 'SKIP_WAITING') {
    if (busy()) {
      if (port) port.postMessage({ busy: true });
      return;
    }
    if (port) port.postMessage({ busy: false });
    void self.skipWaiting();
    return;
  }

  if (data.type === 'CLAIM_SHARE') {
    const token = typeof data.token === 'string' ? data.token : '';
    const entry = /^[\da-f-]{36}$/i.test(token) ? sharedPayloads.get(token) : undefined;
    if (entry) {
      clearTimeout(entry.timer);
      sharedPayloads.delete(token);
      if (port) port.postMessage({ ok: true, payload: entry.payload });
    } else if (port) {
      port.postMessage({ ok: false });
    }
    return;
  }

  // Ephemeral streaming download attachment registration (used by save.ts).
  const { token, filename, size, stream } = data;
  if (
    !event.source ||
    !port ||
    !/^[\da-f-]{36}$/i.test(token) ||
    !(stream instanceof ReadableStream)
  ) {
    return;
  }
  downloads.set(token, { filename, size, stream, port });
  setTimeout(() => downloads.delete(token), 60_000);
  port.postMessage('ready');
});

function handleDownloadStream(event, key) {
  const entry = downloads.get(key);
  if (!entry) {
    event.respondWith(new Response('Download expired', { status: 410 }));
    return;
  }
  downloads.delete(key);
  activeDownloads.add(key);
  entry.port.postMessage('started');
  const channel = new TransformStream();
  const finished = entry.stream.pipeTo(channel.writable);
  entry.port.onmessage = ({ data }) => {
    if (data === 'ping') entry.port.postMessage('pong');
  };
  event.waitUntil(
    finished
      .catch(() => {})
      .finally(() => {
        activeDownloads.delete(key);
        entry.port.close();
      }),
  );
  const name = encodeURIComponent(entry.filename).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16),
  );
  event.respondWith(
    new Response(channel.readable, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(entry.size),
        'Content-Disposition': "attachment; filename*=UTF-8''" + name,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    }),
  );
}

async function handleShareTarget(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((item) => item instanceof File && item.size >= 0);
    const title = typeof form.get('title') === 'string' ? String(form.get('title')) : '';
    const text = typeof form.get('text') === 'string' ? String(form.get('text')) : '';
    const url = typeof form.get('url') === 'string' ? String(form.get('url')) : '';
    const token = crypto.randomUUID();
    const timer = setTimeout(() => sharedPayloads.delete(token), 5 * 60_000);
    sharedPayloads.set(token, { payload: { files, title, text, url }, timer });
    return Response.redirect('/?shared=' + token, 303);
  } catch {
    return Response.redirect('/', 303);
  }
}

function isImmutableAsset(pathname) {
  return pathname.startsWith('/assets/');
}

function isStaticResource(pathname) {
  return (
    pathname.startsWith('/art/') ||
    pathname.startsWith('/icons/') ||
    pathname === '/lanternwing.svg' ||
    pathname === '/manifest.webmanifest'
  );
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Local-only Web Share Target handoff.
  if (event.request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  // Ephemeral decrypted download stream.
  if (url.pathname.startsWith('/_download/')) {
    handleDownloadStream(event, url.pathname.slice('/_download/'.length));
    return;
  }

  // Only cache same-origin GET requests for static shell assets.
  if (event.request.method !== 'GET') return;
  if (event.request.headers.has('authorization')) return;

  // Verification, discovery and SW update paths always go straight to the network.
  if (
    url.pathname === '/release.json' ||
    url.pathname === '/sw.js' ||
    url.pathname.startsWith('/.well-known/')
  ) {
    return;
  }

  // Document navigations: Network-First so online visitors always receive fresh releases,
  // with offline fallback to the cached app shell.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          return await fetch(event.request);
        } catch {
          const cache = await caches.open(CACHE_NAME);
          const shell = (await cache.match('/')) || (await cache.match('/index.html'));
          if (shell) return shell;
          return new Response(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · Buraq</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#201d24;color:#f5ece6;font:500 16px/1.5 system-ui,sans-serif;text-align:center;padding:24px"><main><h1 style="font-size:22px;margin:0 0 8px">Buraq is offline</h1><p style="margin:0;color:#c8bfc6">Reconnect to load the app and send or receive files.</p></main></body>',
            { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
          );
        }
      })(),
    );
    return;
  }

  // Hashed build assets (JS, CSS, WASM, fonts, stage stills): Cache-First.
  if (isImmutableAsset(url.pathname)) {
    event.respondWith(
      (async () => {
        // The name holds the content's hash, so a copy from any version is the right one.
        const cached = await caches.match(event.request);
        if (cached) return cached;
        const response = await fetch(event.request);
        if (response.ok && response.type === 'basic') {
          const cache = await caches.open(CACHE_NAME);
          void cache.put(event.request, response.clone());
        }
        return response;
      })(),
    );
    return;
  }

  // Icons, manifest and backdrop artwork: Stale-While-Revalidate.
  if (isStaticResource(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cached = await cache.match(event.request);
        const fresh = fetch(event.request)
          .then((response) => {
            if (response.ok && response.type === 'basic') {
              void cache.put(event.request, response.clone());
            }
            return response;
          })
          .catch(() => undefined);
        if (cached) {
          event.waitUntil(fresh);
          return cached;
        }
        return (await fresh) || new Response('', { status: 504 });
      })(),
    );
  }
});
