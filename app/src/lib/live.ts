// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { watchdog, waitForNetwork, waitUntilOnline } from './network-wait';
import { networkGate } from './netSim';
import { ApiClientError, temporary } from './api';
import { apiOrigin } from './origins';

const MAX_LINE_BYTES = 16 * 1024;
const MAX_EVENT_BYTES = 64 * 1024;

export interface EdgeBeat {
  index: number;
  bytes: number;
  inFlightBytes: number;
  bytesPerSec: number;
  committedAtEdge: Set<number>;
}

// The Rust event stream replays the committed segments when a receiver joins.
// A bounded wait also reconciles missed events and proxies that buffer SSE.
export function watchTransfer(
  id: string,
  token: string,
  parent: AbortSignal,
  segmentCount: number,
  initial: { status: string; committed_segments: number[] },
  onState?: (state: string) => void,
  onEdge?: (committed: Set<number>, edge: EdgeBeat | undefined, stalled: boolean) => void,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, parent]);
  const validSegment = (n: number) => Number.isInteger(n) && n >= 0 && n < segmentCount;
  const segments = new Set(initial.committed_segments.filter(validSegment));
  let complete = initial.status === 'completed';
  let wake: ((pollNow?: boolean) => void) | undefined;
  let connected = false;
  let stalled = false;
  let lastEdge: EdgeBeat | undefined;

  const notifyEdge = () => onEdge?.(segments, lastEdge, stalled);

  async function listen(flow: ReturnType<typeof watchdog>) {
    await networkGate(flow.signal);
    const response = await fetch(apiOrigin + '/v1/transfers/' + id + '/events', {
      signal: flow.signal,
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    if (response.status === 401) {
      stop.abort(new ApiClientError(401, 'unauthorized', 'This transfer session has expired.'));
      return;
    }
    if (!response.ok || !response.body) return;
    connected = true;
    wake?.(false);
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const line = new Uint8Array(MAX_LINE_BYTES);
    let used = 0;
    let eventBytes = 0;
    let data: string[] = [];
    try {
      while (!signal.aborted) {
        await networkGate(flow.signal);
        const { value, done } = await reader.read();
        if (done) break;
        flow.progress();
        for (let offset = 0; offset < value.length;) {
          const newline = value.indexOf(10, offset);
          const end = newline === -1 ? value.length : newline;
          const length = end - offset;
          if (used + length > MAX_LINE_BYTES) throw new Error('Live event line too large');
          line.set(value.subarray(offset, end), used);
          used += length;
          if (newline === -1) break;
          offset = newline + 1;
          eventBytes += used + 1;
          if (eventBytes > MAX_EVENT_BYTES) throw new Error('Live event too large');
          const text = decoder.decode(line.subarray(0, used > 0 && line[used - 1] === 13 ? used - 1 : used));
          used = 0;
          if (text !== '') {
            if (text.startsWith('data:')) data.push(text.slice(5).replace(/^ /, ''));
            continue;
          }
          eventBytes = 0;
          if (data.length === 0) continue;
          const event = JSON.parse(data.join('\n'));
          data = [];
          if (!event || typeof event.event !== 'string') throw new Error('Invalid live event');
          if ((event.event === 'sender_edge' || event.event === 'segment_ready') &&
              !validSegment(event.segment_index)) {
            throw new Error('Invalid live segment');
          }
          if (event.event === 'transfer_aborted') {
            stop.abort(new Error('This link stopped working. Ask your sender for a new one.'));
            return;
          }
          if (event.event === 'sender_edge') {
            lastEdge = {
              index: event.segment_index,
              bytes: event.segment_bytes,
              inFlightBytes: Number(event.in_flight_bytes) || 0,
              bytesPerSec: Number(event.bytes_per_sec) || 0,
              committedAtEdge: new Set(segments),
            };
            notifyEdge();
          }
          if (event.event === 'sender_stalled' || event.event === 'sender_resumed') {
            stalled = event.event === 'sender_stalled';
            notifyEdge();
          }
          if (event.event === 'segment_ready') {
            segments.add(event.segment_index);
            notifyEdge();
          }
          if (event.event === 'transfer_completed') {
            complete = true;
            notifyEdge();
          }
          wake?.(false);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  // Reconnect for as long as someone is waiting. Polling below covers the gaps.
  void (async () => {
    for (let failures = 0; !signal.aborted && !complete; failures++) {
      await waitUntilOnline(signal).catch(() => {});
      if (signal.aborted || complete) break;
      const started = Date.now();
      const flow = watchdog(signal, 35000);
      const failed = await listen(flow).then(() => false, () => true);
      flow.close();
      connected = false;
      wake?.(failed);
      if (Date.now() - started > 30000) failures = 0;
      if (!complete && !signal.aborted) {
        await waitForNetwork(Math.min(30000, 2000 * 2 ** failures), signal).catch(() => {});
      }
    }
  })();

  async function waitUntil(
    satisfied: () => boolean,
    refresh: () => Promise<{ status: string; committed_segments: number[] }>,
  ) {
    let retryAt = 0;
    let retryAfterAt = 0;
    let lastPoll = Date.now();
    while (!complete && !satisfied()) {
      onState?.(
        !navigator.onLine || retryAt !== 0
          ? 'Reconnecting'
          : stalled
            ? 'Waiting for sender'
            : 'Following live upload',
      );
      signal.throwIfAborted();
      if (!navigator.onLine) {
        await waitUntilOnline(signal);
        if (complete || satisfied()) break;
        lastPoll = 0;
      }
      const shouldPoll = await new Promise<boolean>((resolve) => {
        const finish = (pollNow: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          window.removeEventListener('buraq-retry', onManual);
          window.removeEventListener('buraq-route', onManual);
          window.removeEventListener('online', onManual);
          window.removeEventListener('offline', onAbort);
          wake = undefined;
          resolve(pollNow);
        };
        const onAbort = () => finish(false);
        const onManual = () => {
          if (!navigator.onLine || retryAfterAt > Date.now()) return;
          finish(true);
        };
        const delay = Math.max(
          0,
          Math.max(retryAt, retryAfterAt, lastPoll + (connected ? 30000 : 5000 + Math.random() * 3000)) - Date.now(),
        );
        const timer = setTimeout(() => finish(true), delay);
        wake = (pollNow = false) => finish(pollNow);
        signal.addEventListener('abort', onAbort, { once: true });
        window.addEventListener('buraq-retry', onManual);
        window.addEventListener('buraq-route', onManual);
        window.addEventListener('online', onManual);
        window.addEventListener('offline', onAbort);
      });
      signal.throwIfAborted();
      if (shouldPoll && navigator.onLine) {
        lastPoll = Date.now();
        let info;
        try {
          info = await refresh();
        } catch (e) {
          signal.throwIfAborted();
          if (!temporary(e)) throw e;
          const retryAfter = e instanceof ApiClientError ? e.retryAfter : undefined;
          retryAt = Date.now() + (retryAfter ?? 5) * 1000;
          retryAfterAt = retryAfter === undefined ? 0 : retryAt;
          continue;
        }
        retryAt = 0;
        retryAfterAt = 0;
        complete = info.status === 'completed';
        for (const n of info.committed_segments) if (validSegment(n)) segments.add(n);
        notifyEdge();
      }
    }
    signal.throwIfAborted();
  }

  return {
    signal,
    close: () => stop.abort(),
    ready: (index: number) => segments.has(index),
    snapshotCommitted: () => new Set(segments),
    isComplete: () => complete,
    wait(
      index: number | undefined,
      refresh: () => Promise<{ status: string; committed_segments: number[] }>,
    ) {
      return waitUntil(() => index !== undefined && segments.has(index), refresh);
    },
    /** Performs one fresh server status check at finalization so a closure missed by SSE is caught,
     * while retaining already-authenticated bytes if the network momentarily blips. */
    async verifyFinal(
      refresh: () => Promise<{ status: string; committed_segments: number[] }>,
    ) {
      if (!complete) {
        await waitUntil(() => false, refresh);
      }
      signal.throwIfAborted();
      if (!navigator.onLine) return;
      try {
        const latest = await refresh();
        signal.throwIfAborted();
        if (latest.status !== 'completed') {
          throw new Error('This link stopped working. Ask the sender for a new one.');
        }
        complete = true;
      } catch (e) {
        signal.throwIfAborted();
        if (!temporary(e)) throw e;
      }
    },
    async waitForAny(
      wanted: Set<number>,
      refresh: () => Promise<{ status: string; committed_segments: number[] }>,
    ): Promise<number[]> {
      await waitUntil(() => {
        for (const idx of wanted) if (segments.has(idx)) return true;
        return false;
      }, refresh);
      const out: number[] = [];
      for (const idx of wanted) if (segments.has(idx)) out.push(idx);
      return out;
    },
  };
}
