// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// One ephemeral, same-origin attachment per transfer. Plaintext is never cached.
const downloads = new Map();
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const { token, filename, size, stream } = event.data || {};
  if (
    !event.source ||
    !event.ports[0] ||
    !/^[\da-f-]{36}$/i.test(token) ||
    !(stream instanceof ReadableStream)
  )
    return;
  downloads.set(token, { filename, size, stream, port: event.ports[0] });
  setTimeout(() => downloads.delete(token), 60000);
  event.ports[0].postMessage('ready');
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/_download/')) return;
  const key = url.pathname.slice('/_download/'.length);
  const entry = downloads.get(key);
  if (!entry) {
    event.respondWith(new Response('Download expired', { status: 410 }));
    return;
  }
  downloads.delete(key);
  entry.port.postMessage('started');
  const channel = new TransformStream();
  const finished = entry.stream.pipeTo(channel.writable);
  entry.port.onmessage = ({ data }) => {
    if (data === 'ping') entry.port.postMessage('pong');
  };
  event.waitUntil(finished.catch(() => {}).finally(() => entry.port.close()));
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
});
