// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { rangeReader, InvalidStorageResponse } from './range-reader';
import { waitForNetwork as pause, waitUntilOnline, watchdog } from './network-wait';
import type { LiveSender } from './following';
import { hostBudget } from './host';
import { watchTransfer, type EdgeBeat } from './live';
import { makeZip, predictLength } from 'client-zip';
import { ApiClientError, request, temporary, type TransferOptions } from './api';
import { CryptoStream } from './crypto';
import { bufferToBase64Url } from './webauthn';
import { apiOrigin, receiveOrigin } from './origins';
import { faults, networkGate, paceDownloadStream, paceUpload } from './netSim';
import {
  storeUploadCheckpoint,
  recordEmittedSegment,
  forgetUploadCheckpoint,
  readUploadCheckpoint,
  lockUpload,
  supportsUploadResume,
  type UploadCheckpoint,
} from './upload-checkpoint';
import type { SavedState } from './resumable-save';

const FRAME_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const CIPHER_FRAME_BYTES = FRAME_BYTES + TAG_BYTES;
const PUT_LOOKAHEAD = 6;
const GET_BATCH_MAX = 8;
const MIN_CHUNK_FRAMES = 4;
const MAX_CHUNK_FRAMES = 16;
const UPLOAD_ENCODE_BLOCK_BYTES = 4 * FRAME_BYTES;
const SEQ_PUSH_COALESCE_BYTES = 256 * 1024;
/** Progress reaches the screen at most this often: each update redraws a whole view. */
const PROGRESS_MS = 250;

const SPEED_KEY = 'buraq.upload-bytes-per-second';

/** This browser's last measured upload speed in bytes a second, or 0 when not known. */
export function lastUploadSpeed(): number {
  try {
    const value = Number(localStorage.getItem(SPEED_KEY));
    return Number.isFinite(value) && value > 0 && value < 1e11 ? value : 0;
  } catch {
    return 0;
  }
}

/** Keeps a running estimate of upload speed, for sizing the next upload's segments. */
function rememberUploadSpeed(bytes: number, ms: number) {
  if (!(bytes >= 4 * FRAME_BYTES) || !(ms >= 1000)) return;
  const measured = (bytes / ms) * 1000;
  const previous = lastUploadSpeed();
  try {
    localStorage.setItem(SPEED_KEY, String(Math.round(previous ? (previous + measured) / 2 : measured)));
  } catch {
    /* Storage is optional. */
  }
}

interface Paced<A extends unknown[]> {
  (...args: A): void;
  /** Sends the latest skipped call right away, or drops it when `discard` is set. */
  flush(discard?: boolean): void;
}

/** Passes on at most one call per `PROGRESS_MS`, delivering the last skipped call once the window ends. */
function paced<A extends unknown[]>(fn: (...args: A) => void): Paced<A> {
  let last = -Infinity;
  let pending: A | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = ((...args: A) => {
    const now = performance.now();
    const wait = PROGRESS_MS - (now - last);
    if (wait <= 0) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = undefined;
      last = now;
      fn(...args);
      return;
    }
    pending = args;
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        const next = pending;
        pending = undefined;
        if (!next) return;
        last = performance.now();
        fn(...next);
      }, wait);
    }
  }) as Paced<A>;
  run.flush = (discard = false) => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const next = pending;
    pending = undefined;
    if (!discard && next) {
      last = performance.now();
      fn(...next);
    }
  };
  return run;
}

export interface TransferProgress {
  fraction: number;
  transferred: number;
  total: number;
  bytesPerSec: number;
}

function createRateMeter(initialBytes = 0) {
  const samples: Array<[number, number]> = [[performance.now(), initialBytes]];
  let lastAdvance = performance.now();
  return (bytes: number): number => {
    const now = performance.now();
    const prev = samples[samples.length - 1];
    if (prev && bytes < prev[1]) {
      samples.length = 0;
      samples.push([now, bytes]);
      return 0;
    }
    if (!prev || bytes > prev[1]) {
      lastAdvance = now;
      samples.push([now, bytes]);
    }
    while (samples.length > 2 && now - samples[0][0] > 6000) {
      samples.shift();
    }
    if (now - lastAdvance > 3000) return 0;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = (last[0] - first[0]) / 1000;
    return dt >= 0.25 && last[1] > first[1] ? (last[1] - first[1]) / dt : 0;
  };
}

import { humanSize } from './size';
export { humanSize };

export class TransferSizeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`This selection exceeds the ${humanSize(maxBytes)} transfer limit.`);
    this.name = 'TransferSizeError';
  }
}

export class UploadSourceMismatchError extends Error {
  constructor(
    message = 'Those files do not match the original upload. Select the exact original files, or close this link and start a new upload.',
  ) {
    super(message);
    this.name = 'UploadSourceMismatchError';
  }
}

export class UploadEndedError extends Error {
  constructor(
    readonly reason: 'expired' | 'closed',
    message: string,
  ) {
    super(message);
    this.name = 'UploadEndedError';
  }
}

function endedUploadError(status: string | null | undefined): UploadEndedError | null {
  if (status === 'expired') {
    return new UploadEndedError(
      'expired',
      'This link expired before the upload could finish. Choose a longer expiry time and try again.',
    );
  }
  if (status && ['aborted', 'deleted', 'tombstoned', 'purged'].includes(status)) {
    return new UploadEndedError('closed', 'This link was closed before the upload could finish.');
  }
  return null;
}

export interface LinkSettings {
  ttl: number;
  downloads: number;
  passphrase: string;
}

interface Envelope {
  /** How segments are cut: 1 even, 2 growing. Anything else is a newer form this app can't read. */
  protocol_version: number;
  key_commitment: number[];
  passphrase_params: unknown;
  segment_count: number;
  segment_size_mib: number;
  total_encrypted_size: number;
}

export interface Info {
  envelope: Envelope;
  status: string;
  committed_segments: number[];
}

export interface Metadata {
  display_name: string;
  total_plaintext_size: number;
  mime_type: string;
  payload_type: string;
}

export interface SegmentSpec {
  index: number;
  start_frame: number;
  end_frame: number;
  plaintext_len?: number;
  ciphertext_len: number;
}

export interface OpenFile {
  metadata: Metadata;
  filename: string;
  proof: number[];
  lengths: number[];
  specs?: SegmentSpec[];
}

interface Signed {
  url: string;
  segment_index: number;
  ciphertext_len: number;
}

export interface Ticket {
  id: string;
  url: string;
  token: string;
  expiresUnix?: number;
  /** Whether opening it takes a passphrase. Unset for links saved before this was recorded. */
  locked?: boolean;
}

export interface SenderStatus {
  committed_segments: number[];
  status?: string | null;
  download_count: number;
  max_downloads: number;
  downloads_remaining: number;
  expires_unix?: number;
}

const path = (id: string) => '/v1/transfers/' + id;
const auth = (token: string) => ({ Authorization: 'Bearer ' + token });

const PENDING_CLOSE_KEY = 'buraq.pending-closes';
interface PendingClose {
  id: string;
  token: string;
  expiresUnix?: number;
}

function readPendingCloses(): PendingClose[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_CLOSE_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    return raw.filter(
      (item): item is PendingClose =>
        !!item &&
        typeof item.id === 'string' &&
        typeof item.token === 'string' &&
        (!item.expiresUnix || item.expiresUnix > nowSec),
    );
  } catch {
    return [];
  }
}

function writePendingCloses(items: PendingClose[]) {
  try {
    if (items.length) localStorage.setItem(PENDING_CLOSE_KEY, JSON.stringify(items));
    else localStorage.removeItem(PENDING_CLOSE_KEY);
  } catch {
    /* Storage is optional. */
  }
}

export const burn = (t: Ticket) =>
  request(path(t.id), { method: 'DELETE', credentials: 'omit', headers: auth(t.token) });

/** Attempts remote DELETE and persists a pending-close record if the network is unavailable. */
export async function burnOrQueueClose(t: Ticket): Promise<boolean> {
  if (!t.token) return true;
  const queued = readPendingCloses().filter((item) => item.id !== t.id);
  queued.push({ id: t.id, token: t.token, expiresUnix: t.expiresUnix });
  writePendingCloses(queued);
  try {
    await burn(t);
    writePendingCloses(readPendingCloses().filter((item) => item.id !== t.id));
    return true;
  } catch (e) {
    if (e instanceof ApiClientError && (e.status === 404 || e.status === 410)) {
      writePendingCloses(readPendingCloses().filter((item) => item.id !== t.id));
      return true;
    }
    return false;
  }
}

/** Retries any pending remote close requests persisted while offline. */
export async function drainPendingCloses(): Promise<void> {
  // Each one is taken off the list by itself: another close can be queued while these run.
  for (const item of readPendingCloses()) {
    try {
      await burn({ id: item.id, url: '', token: item.token, expiresUnix: item.expiresUnix });
    } catch (e) {
      if (!(e instanceof ApiClientError && (e.status === 404 || e.status === 410))) continue;
    }
    writePendingCloses(readPendingCloses().filter((other) => other.id !== item.id));
  }
}

export const senderStatus = (t: Pick<Ticket, 'id' | 'token'>, signal?: AbortSignal) =>
  request<SenderStatus>(path(t.id) + '/upload-status', {
    credentials: 'omit',
    headers: auth(t.token),
    signal,
  });

/** Releases the current resumable download session so last-download transfers purge right away. */
export async function finishSession(id: string, token: string): Promise<void> {
  try {
    await request(path(id) + '/sessions/current', {
      method: 'DELETE',
      credentials: 'omit',
      headers: auth(token),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* Best-effort; lease expiry cleans up if the device is offline. */
  }
}

/** What a recipient sees for any link that cannot be downloaded: it never says whether the link
 * expired, was closed or ran out of downloads. The server answers all of them the same way. */
export const LINK_NOT_FOUND =
  'We couldn’t find a transfer at this link. Check that you have the whole link, or ask your sender for a new one.';

/** Envelope versions this app reads: `Growth::of_envelope` in the shared protocol crate. */
const KNOWN_ENVELOPES = [1, 2];
export const NEWER_FORMAT =
  'This link was made by a newer version of Buraq. Reload the page to update, then open it again.';

export async function info(id: string, signal?: AbortSignal, token?: string) {
  const data = await request<Info>(path(id), {
    credentials: 'omit',
    signal,
    headers: token ? auth(token) : undefined,
  });
  if (!['uploading', 'completed'].includes(data.status)) throw new Error(LINK_NOT_FOUND);
  // Said before any passphrase is asked for. The shared crate refuses unknown forms as well.
  if (!KNOWN_ENVELOPES.includes(data.envelope?.protocol_version)) throw new Error(NEWER_FORMAT);
  return data;
}

export function parseLink(raw: string) {
  const url = new URL(raw);
  const match = /^\/t\/([\w-]{22})\/?$/.exec(url.pathname);
  if (url.origin !== receiveOrigin || !match || !/^#(?:r\.)?[\w-]{43}$/.test(url.hash))
    throw new Error('Paste the full receiving link, including the key after #.');
  return { id: match[1], fragment: url.hash.slice(1), url: url.href };
}

function payload(files: File[]) {
  const folder = files.some((f) => !!f.webkitRelativePath && f.webkitRelativePath.includes('/'));
  const archive = files.length > 1 || !!files[0].webkitRelativePath;
  const seen = new Set<string>();
  const entries = files.map((input) => {
    const name = (input.webkitRelativePath || input.name)
      .split('/')
      .map((part) => part.replace(/[\\:\u0000-\u001f]/g, '_').replace(/^\.+$/, '_'))
      .join('/');
    if (seen.has(name))
      throw new Error(
        'Two files have the same name. Choose their parent folder to preserve both paths.',
      );
    seen.add(name);
    return { name, input, size: input.size };
  });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const name = archive
    ? (files[0].webkitRelativePath.split('/')[0] || 'Buraq files') + '.zip'
    : files[0].name;
  const size = archive ? Number(predictLength(entries)) : files[0].size;
  return {
    archive,
    folder,
    fileManifest: entries.map((e) => ({ path: e.name, size: e.size })),
    metadata: {
      schema_version: 1,
      payload_type: archive ? 'zip_stream' : 'single_file',
      display_name: name,
      mime_type: archive ? 'application/zip' : files[0].type || 'application/octet-stream',
      total_plaintext_size: size,
    },
    stream: () => (archive ? makeZip(entries) : files[0].stream()),
  };
}

const loopback = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host) || host.endsWith('.localhost');

function signedUrl(segment: Signed, index: number) {
  const url = new URL(segment.url);
  // Plain HTTP and this computer are only for a local development server.
  const localApi = loopback(new URL(apiOrigin).hostname);
  if (
    segment.segment_index !== index ||
    url.username ||
    url.password ||
    !(localApi ? url.protocol === 'https:' || url.protocol === 'http:' : url.protocol === 'https:' && !loopback(url.hostname))
  )
    throw new Error('Invalid storage destination.');
  return url.href;
}

async function presignBatch(
  id: string,
  indices: number[],
  token: string,
  download: boolean,
  signal: AbortSignal,
) {
  const reply = await request<{ segments: Signed[] }>(
    path(id) + '/segments/' + (download ? 'download-presign' : 'presign'),
    {
      method: 'POST',
      credentials: 'omit',
      headers: auth(token),
      body: JSON.stringify({ segment_indices: indices }),
      signal,
    },
  );
  if (reply.segments.length !== indices.length) throw new Error('Missing storage segment.');
  return reply.segments;
}

async function presign(
  id: string,
  index: number,
  token: string,
  download: boolean,
  signal: AbortSignal,
) {
  const segments = await presignBatch(id, [index], token, download, signal);
  return segments[0];
}

const backoff = (attempt: number) => Math.min(30000, 1000 * 2 ** attempt);

async function persist<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  onRetry?: () => void,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (!navigator.onLine) {
      onRetry?.();
      await waitUntilOnline(signal);
    }
    try {
      return await work();
    } catch (e) {
      if (signal.aborted || !temporary(e)) throw e;
      onRetry?.();
      const retryAfter = e instanceof ApiClientError ? e.retryAfter : undefined;
      const delay = retryAfter === undefined ? backoff(attempt) : retryAfter * 1000;
      await pause(delay, signal, retryAfter === undefined);
    }
  }
}

class StorageUploadError extends Error {
  constructor(readonly status: number) {
    super(status ? `Storage could not accept this segment (HTTP ${status}).` : 'The upload connection was interrupted.');
  }

  get retryable() {
    return [0, 403, 408, 429].includes(this.status) || this.status >= 500;
  }
}

function putRaw(url: string, blob: Blob, signal: AbortSignal, progress: (n: number) => void) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const flow = watchdog(signal, 30000, true);
    const abort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.upload.onprogress = (e) => {
      flow.progress();
      progress(e.loaded);
    };
    xhr.upload.onload = () => {
      // All bytes have been handed to the network stack; wait generously for TCP drain + 200 OK.
      flow.arm(45000);
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new StorageUploadError(xhr.status));
    xhr.onerror = () => reject(new StorageUploadError(0));
    xhr.onabort = () => reject(flow.signal.reason ?? new StorageUploadError(0));
    const cleanup = () => {
      flow.signal.removeEventListener('abort', abort);
      flow.close();
    };
    xhr.onloadend = cleanup;
    flow.signal.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(blob);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function put(url: string, blob: Blob, signal: AbortSignal, progress: (n: number) => void) {
  return paceUpload(
    blob.size,
    (onRealLoaded) => putRaw(url, blob, signal, onRealLoaded),
    signal,
    progress,
  );
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function segmentPlainLen(spec: SegmentSpec): number {
  if (spec.plaintext_len !== undefined) return spec.plaintext_len;
  const frames = spec.end_frame - spec.start_frame;
  return spec.ciphertext_len - frames * TAG_BYTES;
}

function framePlainLen(totalPlain: number, frame: number): number {
  if (totalPlain === 0) return 0;
  return Math.min(FRAME_BYTES, Math.max(0, totalPlain - frame * FRAME_BYTES));
}

function frameCipherLen(totalPlain: number, frame: number): number {
  return framePlainLen(totalPlain, frame) + TAG_BYTES;
}

async function runUploadSegments(params: {
  id: string;
  token: string;
  streamKey: number[];
  totalPlain: number;
  specs: SegmentSpec[];
  parallelUploads: number;
  expiresUnix?: number;
  firstSegment: Signed | null;
  checkpointReady?: Promise<void>;
  checkpointEnabled: boolean;
  committed: Set<number>;
  emittedDigests: Record<number, string>;
  verifyUpTo: number;
  sourceStream: ReadableStream<Uint8Array>;
  engine: CryptoStream;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
  onTelemetry?: (stats: TransferProgress) => void;
  onStage?: (detail: string) => void;
}) {
  const {
    id,
    token,
    streamKey,
    totalPlain,
    specs,
    firstSegment,
    checkpointReady,
    checkpointEnabled,
    committed,
    emittedDigests,
    verifyUpTo,
    sourceStream,
    engine,
    signal: parentSignal,
    onStage,
  } = params;
  const onProgress = paced(params.onProgress);
  const onTelemetry = params.onTelemetry && paced(params.onTelemetry);
  const stop = new AbortController();
  const signal = AbortSignal.any([parentSignal, stop.signal]);
  const totalEnc = Math.max(1, specs.reduce((sum, s) => sum + s.ciphertext_len, 0));
  const alreadyCommittedEnc = specs.reduce(
    (sum, s) => (committed.has(s.index) ? sum + s.ciphertext_len : sum),
    0,
  );
  const measureRate = createRateMeter(alreadyCommittedEnc);
  let sent = alreadyCommittedEnc;
  const startedAt = performance.now();

  // Monotonic sender presence beat across parallel segments, with total in-flight bytes and speed.
  const activeBytes = new Map<number, number>();
  const reconnecting = new Set<number>();
  let pendingBeat = false;
  let failure: unknown;
  const currentBeat = () => {
    let minIdx = -1;
    let bytes = 0;
    let inFlightBytes = 0;
    for (const [k, v] of activeBytes) {
      inFlightBytes += v;
      if (minIdx === -1 || k < minIdx) {
        minIdx = k;
        bytes = v;
      }
    }
    const retryingNow = faults.stalledSender || reconnecting.size > 0;
    return {
      segment_index: minIdx >= 0 ? minIdx : 0,
      segment_bytes: bytes,
      state: retryingNow ? 'retrying' : 'uploading',
      in_flight_bytes: Math.round(inFlightBytes),
      bytes_per_sec: retryingNow ? 0 : Math.round(measureRate(sent)),
    };
  };
  const pulse = () => {
    if (pendingBeat || signal.aborted || !navigator.onLine) return;
    pendingBeat = true;
    void request(path(id) + '/beat', {
      method: 'POST',
      credentials: 'omit',
      headers: auth(token),
      body: JSON.stringify(currentBeat()),
      signal,
    })
      .catch(() => {})
      .finally(() => {
        pendingBeat = false;
      });
  };
  const setReconnecting = (index: number, waiting: boolean) => {
    const wasReconnecting = reconnecting.size > 0;
    if (waiting) reconnecting.add(index);
    else reconnecting.delete(index);
    if (wasReconnecting !== (reconnecting.size > 0)) {
      onStage?.(reconnecting.size > 0 ? 'Reconnecting' : '');
      pulse();
    }
  };
  pulse();
  const beatTimer = setInterval(pulse, 4000);

  // Stop in-flight storage PUTs as soon as the server confirms the link expired or closed.
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleExpiryCheck = (deadlineUnix: number | undefined) => {
    if (!deadlineUnix || signal.aborted) return;
    const delay = Math.max(0, deadlineUnix * 1000 - Date.now() + 1500);
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      if (signal.aborted) return;
      void senderStatus({ id, token }, signal)
        .then((status) => {
          if (signal.aborted) return;
          const ended = endedUploadError(status.status);
          if (ended) {
            failure ??= ended;
            stop.abort(ended);
            return;
          }
          if (status.status === 'uploading') {
            const nextDeadline = status.expires_unix && status.expires_unix > deadlineUnix
              ? status.expires_unix
              : Math.floor(Date.now() / 1000) + 3;
            scheduleExpiryCheck(nextDeadline);
          }
        })
        .catch(() => {
          if (!signal.aborted) scheduleExpiryCheck(Math.floor(Date.now() / 1000) + 5);
        });
    }, Math.min(delay, 2_147_483_647));
  };
  scheduleExpiryCheck(params.expiresUnix);

  const progressOf = (delta: number) => {
    sent = Math.max(0, sent + delta);
    const fraction = Math.min(0.995, sent / totalEnc);
    onProgress(fraction);
    onTelemetry?.({
      fraction,
      transferred: Math.min(totalPlain, Math.round(fraction * totalPlain)),
      total: totalPlain,
      bytesPerSec: measureRate(sent),
    });
  };

  if (alreadyCommittedEnc > 0) progressOf(0);

  const lookahead = PUT_LOOKAHEAD;
  const parallel = Math.min(lookahead, Math.max(1, params.parallelUploads || 2));
  const inFlight = new Set<Promise<void>>();
  // Encrypted pieces waiting to finish uploading stay in memory: keep their total within what
  // this device can spare. One piece is always allowed, so the upload never stalls.
  const bytesBudget = hostBudget().uploadBytesInFlight;
  let bytesInFlight = 0;
  const signed = new Map<number, { at: number; result: Promise<Signed | undefined> }>();
  if (firstSegment) signed.set(0, { at: performance.now(), result: Promise.resolve(firstSegment) });
  let firstUncommitted = 0;
  while (committed.has(firstUncommitted)) firstUncommitted++;

  function prefetchWindow() {
    if (!navigator.onLine || signal.aborted) return;
    const end = Math.min(specs.length, firstUncommitted + lookahead);
    const missing: number[] = [];
    const now = performance.now();
    for (let i = firstUncommitted; i < end; i++) {
      if (committed.has(i)) continue;
      const existing = signed.get(i);
      if (existing && now - existing.at < 25000) continue;
      missing.push(i);
    }
    if (!missing.length) return;
    const batchPromise = presignBatch(id, missing, token, false, signal)
      .then((list) => new Map(list.map((s) => [s.segment_index, s])))
      .catch(() => undefined);
    for (const idx of missing) {
      signed.set(idx, {
        at: now,
        result: batchPromise.then((map) => map?.get(idx)),
      });
    }
  }

  async function uploadSegment(n: number, blob: Blob) {
    const retrying = () => setReconnecting(n, true);
    const recovered = () => setReconnecting(n, false);
    const reportBytes = (loaded: number, previous: number) => {
      activeBytes.set(n, loaded);
      progressOf(loaded - previous);
    };

    for (let attempt = 0; ; attempt++) {
      let mine = 0;
      try {
        signal.throwIfAborted();
        if (!navigator.onLine) {
          retrying();
          await waitUntilOnline(signal);
        }
        let cached: Signed | undefined;
        if (attempt === 0) {
          const prefetched = signed.get(n);
          signed.delete(n);
          if (prefetched && performance.now() - prefetched.at < 25000) {
            cached = await prefetched.result;
          }
        } else {
          signed.delete(n);
        }
        const segment = cached ?? await persist(signal, () => presign(id, n, token, false, signal), retrying);
        if (segment.ciphertext_len !== blob.size) throw new RangeError('Storage length did not match.');
        await put(signedUrl(segment, n), blob, signal, (loaded) => {
          if (loaded <= mine) return;
          recovered();
          reportBytes(loaded, mine);
          mine = loaded;
        });
        reportBytes(blob.size, mine);
        mine = blob.size;
        await persist(
          signal,
          () =>
            request(path(id) + '/segments/' + n + '/commit', {
              method: 'POST',
              credentials: 'omit',
              headers: auth(token),
              signal,
            }),
          retrying,
        );
        activeBytes.delete(n);
        recovered();
        return;
      } catch (e) {
        if (failure !== undefined) throw failure;
        signal.throwIfAborted();
        const isConflict = e instanceof ApiClientError && e.code === 'conflict';
        if (
          !(e instanceof StorageUploadError && e.retryable) &&
          !(e instanceof DOMException && e.name === 'NetworkError') &&
          !isConflict
        ) throw e;

        // Check conflict immediately before showing "Reconnecting" or backing off, so an expired
        // or closed link stops right away instead of retrying.
        if (isConflict) {
          const status = await persist(signal, () => senderStatus({ id, token }, signal), retrying);
          const ended = endedUploadError(status.status);
          if (ended) throw ended;
          if (status.committed_segments.includes(n)) {
            activeBytes.delete(n);
            progressOf(blob.size - mine);
            recovered();
            return;
          }
          if (status.status === 'completed') {
            throw new UploadEndedError('closed', 'This upload has already finished.');
          }
          reportBytes(0, mine);
          await pause(backoff(attempt), signal);
          continue;
        }

        retrying();
        reportBytes(0, mine);
        await pause(backoff(attempt), signal);
        const status = await persist(signal, () => senderStatus({ id, token }, signal), retrying);
        const ended = endedUploadError(status.status);
        if (ended) throw ended;
        if (status.committed_segments.includes(n)) {
          activeBytes.delete(n);
          progressOf(blob.size);
          recovered();
          return;
        }
        if (status.status === 'completed') {
          throw new UploadEndedError('closed', 'This upload has already finished.');
        }
      }
    }
  }

  async function startUpload(n: number, blob: Blob) {
    // Finishing the newer PUT does not move the window while its older sibling is open.
    while (
      inFlight.size > 0 &&
      (inFlight.size >= parallel || n >= firstUncommitted + lookahead || bytesInFlight + blob.size > bytesBudget)
    ) {
      await Promise.race(inFlight);
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    if (n >= firstUncommitted + lookahead) throw new Error('An earlier upload segment is missing.');
    prefetchWindow();
    bytesInFlight += blob.size;
    const job: Promise<void> = uploadSegment(n, blob)
      .then(() => {
        committed.add(n);
        while (committed.has(firstUncommitted)) firstUncommitted++;
        prefetchWindow();
      })
      .catch((e) => {
        failure ??= e;
        stop.abort(failure);
      })
      .finally(() => {
        bytesInFlight -= blob.size;
        inFlight.delete(job);
      });
    inFlight.add(job);
  }

  // Keep verified pieces that still need a PUT until all earlier plaintext has been checked.
  const deferredVerified: Array<{ index: number; blob: Blob }> = [];
  const reader = sourceStream.getReader();
  let chunk: Uint8Array = new Uint8Array();
  let offset = 0;

  async function readBlock(size: number) {
    const block = new Uint8Array(new ArrayBuffer(size));
    for (let written = 0; written < size;) {
      signal.throwIfAborted();
      if (offset === chunk.byteLength) {
        const next = await reader.read();
        if (next.done) throw new UploadSourceMismatchError('Upload ended before all segments arrived.');
        chunk = next.value;
        offset = 0;
      }
      const take = Math.min(size - written, chunk.byteLength - offset);
      block.set(chunk.subarray(offset, offset + take), written);
      written += take;
      offset += take;
    }
    return block;
  }

  async function prepareSegment(spec: SegmentSpec) {
    const n = spec.index;
    const verify = n <= verifyUpTo;
    const alreadySent = committed.has(n);
    if (!verify && alreadySent) throw new UploadSourceMismatchError();

    if (!verify) {
      prefetchWindow();
    }

    const length = segmentPlainLen(spec);
    const retainedPlaintext: Uint8Array<ArrayBuffer>[] = [];
    const keepPlaintext = verify && !alreadySent;
    let sealed: { blob: Blob; digest: string } | undefined;
    const start = { streamKey, id, totalSize: totalPlain, startFrame: spec.start_frame, encrypt: !verify };
    // Overlap reading the next 4 MiB block from disk/stream with WASM encryption of the current one.
    let at = 0;
    let nextRead: Promise<Uint8Array<ArrayBuffer>> = readBlock(Math.min(UPLOAD_ENCODE_BLOCK_BYTES, length));
    for (;;) {
      const bytes = await nextRead;
      const first = at === 0;
      at += bytes.byteLength;
      const last = at === length;
      if (!last) {
        nextRead = readBlock(Math.min(UPLOAD_ENCODE_BLOCK_BYTES, length - at));
      }
      const encoding = engine.call<typeof sealed>(
        'encodeUploadBlock',
        {
          start: first ? start : undefined,
          bytes,
          last,
        },
        keepPlaintext ? [] : [bytes.buffer],
      );
      if (keepPlaintext) retainedPlaintext.push(bytes);
      sealed = await encoding;
      if (last) break;
    }
    if (!sealed) throw new Error('Upload segment digest was missing.');
    const { blob, digest } = sealed;

    if (verify) {
      if (emittedDigests[n] !== digest) throw new UploadSourceMismatchError();
      if (!alreadySent) {
        const plain = concatChunks(retainedPlaintext, length);
        const cipher = await engine.call<Uint8Array<ArrayBuffer>>(
          'encryptSegment',
          { streamKey, id, totalSize: totalPlain, startFrame: spec.start_frame, plaintext: plain },
          [plain.buffer],
        );
        deferredVerified.push({ index: n, blob: new Blob([cipher]) });
      }
      if (n === verifyUpTo) {
        onStage?.('');
        for (const item of deferredVerified.splice(0)) await startUpload(item.index, item.blob);
      }
      return;
    }

    // The digest is durable before sending ciphertext, including on the first PUT.
    await checkpointReady;
    signal.throwIfAborted();
    if (checkpointEnabled) await recordEmittedSegment(id, n, digest);
    await startUpload(n, blob);
  }

  try {
    for (const spec of specs) {
      signal.throwIfAborted();
      await prepareSegment(spec);
    }
    if (offset < chunk.byteLength) throw new UploadSourceMismatchError('Source file grew beyond its expected size.');
    for (;;) {
      const tail = await reader.read();
      if (tail.done) break;
      if (tail.value.byteLength) throw new UploadSourceMismatchError('Source file grew beyond its expected size.');
    }
    await Promise.all(inFlight);
    if (failure !== undefined) throw failure;
    rememberUploadSpeed(sent - alreadyCommittedEnc, performance.now() - startedAt);
  } catch (e) {
    if (!parentSignal.aborted && failure !== undefined) throw failure;
    throw e;
  } finally {
    stop.abort();
    clearInterval(beatTimer);
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    onProgress.flush(true);
    onTelemetry?.flush(true);
    await reader.cancel().catch(() => {});
    await Promise.allSettled(inFlight);
  }
}

async function completeTransfer(
  id: string,
  token: string,
  signal: AbortSignal,
  onStage?: (detail: string) => void,
) {
  try {
    await persist(
      signal,
      () =>
        request(path(id) + '/complete', {
          method: 'POST',
          credentials: 'omit',
          headers: auth(token),
          signal,
        }),
      () => onStage?.('Reconnecting'),
    );
  } catch (e) {
    if (e instanceof ApiClientError && e.code === 'conflict') {
      const status = await senderStatus({ id, token }, signal).catch(() => undefined);
      const ended = endedUploadError(status?.status);
      if (ended) throw ended;
    }
    throw e;
  }
}

export async function sendFiles(
  files: File[],
  settings: LinkSettings,
  options: Pick<TransferOptions, 'max_transfer_bytes' | 'max_segments'>,
  turnstile: string | undefined,
  signal: AbortSignal,
  onLink: (ticket: Ticket) => void,
  onProgress: (fraction: number) => void,
  onTelemetry?: (stats: TransferProgress) => void,
  onStage?: (detail: string) => void,
  signedIn = false,
  onDelivery?: (id:string,fragment:string,root:string)=>Promise<void>,
) {
  const payloadData = payload(files);
  if (payloadData.metadata.total_plaintext_size > options.max_transfer_bytes) {
    throw new TransferSizeError(options.max_transfer_bytes);
  }
  const engine = new CryptoStream();
  const stop = () => engine.close();
  signal.addEventListener('abort', stop, { once: true });
  let ticket: Ticket | undefined;
  let checkpointReady: Promise<void> | undefined;
  let releaseUpload: (() => Promise<void>) | undefined;
  try {
    const prepared = await engine.call<{
      fragment: string;
      root_fragment: string;
      body: { transfer_id: string; envelope: Envelope };
      specs: SegmentSpec[];
      stream_key: number[];
    }>('prepare', {
      metadata: payloadData.metadata,
      passphrase: settings.passphrase,
      maxSegments: options.max_segments,
      bytesPerSecond: lastUploadSpeed(),
    });
    signal.throwIfAborted();
    const { fragment, body, specs, stream_key: streamKey } = prepared;
    const key = bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const create = () =>
      request<{
        transfer_id: string;
        manage_token: string;
        first_segment: Signed | null;
        parallel_uploads?: number;
        expires_unix?: number;
      }>('/v1/transfers', {
        method: 'POST',
        credentials: signedIn ? 'include' : 'omit',
        headers: { 'Idempotency-Key': key },
        turnstileToken: turnstile,
        body: JSON.stringify({
          ...body,
          ttl_minutes: settings.ttl,
          max_downloads: settings.downloads,
        }),
        signal,
      });

    const created = await (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await create();
        } catch (e) {
          if (!(e instanceof ApiClientError) || attempt >= 8) throw e;
          if (e.code === 'busy') {
            onStage?.('Buraq is very busy right now. Your link is next in line.');
            await pause((e.retryAfter ?? 2) * 1000, signal);
          } else if (e.status === 0 && attempt === 0) {
            continue;
          } else throw e;
        }
      }
    })();
    onStage?.('');
    if (created.transfer_id !== body.transfer_id) throw new Error('Transfer identity did not match.');
    const id = created.transfer_id;
    const checkpointEnabled = supportsUploadResume();
    if (checkpointEnabled) releaseUpload = await lockUpload(id);
    const expires = created.expires_unix ? created.expires_unix * 1000 : Date.now() + settings.ttl * 60000;
    const expiresUnix = created.expires_unix ?? Math.floor(expires / 1000);
    const activeTicket: Ticket = {
      id,
      token: created.manage_token,
      url: receiveOrigin + '/t/' + id + '#' + fragment,
      expiresUnix,
      locked: !!settings.passphrase,
    };
    ticket = activeTicket;
    signal.throwIfAborted();
    const emittedDigests: Record<number, string> = {};
    checkpointReady = (checkpointEnabled ? storeUploadCheckpoint({
      id,
      url: activeTicket.url,
      token: created.manage_token,
      name: payloadData.metadata.display_name,
      size: payloadData.metadata.total_plaintext_size,
      segmentSizeMib: body.envelope.segment_size_mib,
      envelopeVersion: body.envelope.protocol_version,
      parallelUploads: created.parallel_uploads ?? 2,
      expires,
      maxDownloads: settings.downloads,
      locked: !!settings.passphrase,
      archive: payloadData.archive,
      folder: payloadData.folder,
      fileManifest: payloadData.fileManifest,
      streamKey,
      emittedDigests,
      updatedAt: Date.now(),
    }) : Promise.resolve()).then(async () => {
      if (!signal.aborted) { onLink(activeTicket); await onDelivery?.(id,fragment,prepared.root_fragment); }
    });

    await runUploadSegments({
      id,
      token: created.manage_token,
      streamKey,
      totalPlain: payloadData.metadata.total_plaintext_size,
      specs,
      parallelUploads: created.parallel_uploads ?? 2,
      expiresUnix,
      firstSegment: created.first_segment,
      checkpointReady,
      checkpointEnabled,
      committed: new Set(),
      emittedDigests,
      verifyUpTo: -1,
      sourceStream: payloadData.stream(),
      engine,
      signal,
      onProgress,
      onTelemetry,
      onStage,
    });

    await completeTransfer(id, created.manage_token, signal, onStage);
    await forgetUploadCheckpoint(id);
    onProgress(1);
    onTelemetry?.({
      fraction: 1,
      transferred: payloadData.metadata.total_plaintext_size,
      total: payloadData.metadata.total_plaintext_size,
      bytesPerSec: 0,
    });
    return ticket;
  } catch (e) {
    await checkpointReady?.catch(() => {});
    if (ticket) {
      if (signal.aborted || (e instanceof DOMException && e.name === 'NotReadableError')) {
        await forgetUploadCheckpoint(ticket.id);
        await burnOrQueueClose(ticket);
      } else if (e instanceof UploadEndedError) {
        await forgetUploadCheckpoint(ticket.id);
      }
    }
    throw e;
  } finally {
    await releaseUpload?.();
    signal.removeEventListener('abort', stop);
    engine.close();
  }
}

/**
 * Resumes an interrupted browser upload. Re-hashes every previously emitted segment (0..=maxEmitted)
 * against its persisted SHA-256 digest before uploading a single byte, guaranteeing changed
 * plaintext can never be encrypted under a reused frame nonce.
 */
export async function resumeFiles(
  id: string,
  files: File[],
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
  onTelemetry?: (stats: TransferProgress) => void,
  onStage?: (detail: string) => void,
): Promise<Ticket> {
  const release = await lockUpload(id);
  try {
    signal.throwIfAborted();
    const checkpoint = await readUploadCheckpoint(id);
    if (!checkpoint) throw new Error('This upload is no longer available to resume.');
    return await resumeSavedUpload(checkpoint, files, signal, onProgress, onTelemetry, onStage);
  } finally {
    await release();
  }
}

async function resumeSavedUpload(
  checkpoint: UploadCheckpoint,
  files: File[],
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
  onTelemetry?: (stats: TransferProgress) => void,
  onStage?: (detail: string) => void,
): Promise<Ticket> {
  const payloadData = payload(files);
  const manifestMatches =
    !checkpoint.fileManifest ||
    (checkpoint.fileManifest.length === payloadData.fileManifest.length &&
      checkpoint.fileManifest.every(
        (entry, i) =>
          entry.path === payloadData.fileManifest[i].path &&
          entry.size === payloadData.fileManifest[i].size,
      ));
  if (
    payloadData.metadata.total_plaintext_size !== checkpoint.size ||
    payloadData.metadata.display_name !== checkpoint.name ||
    !manifestMatches
  ) {
    throw new UploadSourceMismatchError(
      checkpoint.folder
        ? 'That folder does not match the original upload. Choose the exact original folder, or close this link and start a new upload.'
        : undefined,
    );
  }

  const ticket: Ticket = {
    id: checkpoint.id,
    url: checkpoint.url,
    token: checkpoint.token,
    expiresUnix: Math.floor(checkpoint.expires / 1000),
    locked: checkpoint.locked,
  };
  onStage?.('Checking upload status');
  let status: SenderStatus;
  try {
    status = await persist(
      signal,
      () => senderStatus(ticket, signal),
      () => onStage?.('Reconnecting'),
    );
  } catch (e) {
    if (e instanceof ApiClientError && (e.status === 404 || e.status === 410)) {
      await forgetUploadCheckpoint(checkpoint.id);
      throw new Error('This upload has expired or was already closed.');
    }
    throw e;
  }

  const expiresUnix = status.expires_unix ?? Math.floor(checkpoint.expires / 1000);
  ticket.expiresUnix = expiresUnix;

  if (status.status === 'completed') {
    await forgetUploadCheckpoint(checkpoint.id);
    onProgress(1);
    onTelemetry?.({ fraction: 1, transferred: checkpoint.size, total: checkpoint.size, bytesPerSec: 0 });
    return ticket;
  }
  if (status.status && status.status !== 'uploading') {
    await forgetUploadCheckpoint(checkpoint.id);
    throw endedUploadError(status.status) ?? new Error('This upload is no longer open.');
  }

  const emittedKeys = Object.keys(checkpoint.emittedDigests)
    .map(Number)
    .filter(Number.isInteger);
  const maxEmitted = emittedKeys.length ? Math.max(...emittedKeys) : -1;
  const committed = new Set(status.committed_segments);
  for (const c of committed) {
    if (!checkpoint.emittedDigests[c]) throw new UploadSourceMismatchError();
  }
  for (let i = 0; i <= maxEmitted; i++) {
    if (!checkpoint.emittedDigests[i]) throw new UploadSourceMismatchError();
  }

  const engine = new CryptoStream();
  const stop = () => engine.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    const specs = await engine.call<SegmentSpec[]>('layoutSegments', {
      totalSize: checkpoint.size,
      segmentSizeMib: checkpoint.segmentSizeMib,
      envelopeVersion: checkpoint.envelopeVersion ?? 1,
    });
    if (maxEmitted >= specs.length) throw new UploadSourceMismatchError();

    onStage?.(maxEmitted >= 0 ? 'Verifying original files' : 'Resuming');
    const emittedDigests = { ...checkpoint.emittedDigests };
    await runUploadSegments({
      id: checkpoint.id,
      token: checkpoint.token,
      streamKey: checkpoint.streamKey,
      totalPlain: checkpoint.size,
      specs,
      parallelUploads: checkpoint.parallelUploads,
      expiresUnix,
      firstSegment: null,
      checkpointEnabled: true,
      committed,
      emittedDigests,
      verifyUpTo: maxEmitted,
      sourceStream: payloadData.stream(),
      engine,
      signal,
      onProgress,
      onTelemetry,
      onStage,
    });

    await completeTransfer(checkpoint.id, checkpoint.token, signal, onStage);
    await forgetUploadCheckpoint(checkpoint.id);
    onProgress(1);
    onTelemetry?.({ fraction: 1, transferred: checkpoint.size, total: checkpoint.size, bytesPerSec: 0 });
    return ticket;
  } catch (e) {
    if (signal.aborted) {
      await forgetUploadCheckpoint(checkpoint.id);
      await burnOrQueueClose(ticket);
    } else if (e instanceof UploadEndedError) {
      await forgetUploadCheckpoint(checkpoint.id);
    }
    throw e;
  } finally {
    signal.removeEventListener('abort', stop);
    engine.close();
  }
}

/** A failure that reconnecting cannot fix, such as bad ciphertext or a full disk. */
class Fatal {
  constructor(readonly reason: unknown) {}
}
const fatal = (reason: unknown): never => {
  throw new Fatal(reason);
};

interface FrameChunk {
  segIdx: number;
  startFrame: number;
  endFrame: number;
}

function pushFrameChunks(segIdx: number, frames: number[], chunkFrames: number, queue: FrameChunk[]) {
  if (!frames.length) return;
  let runStart = frames[0];
  let prev = frames[0];
  const flush = (start: number, end: number) => {
    let cur = start;
    while (cur < end) {
      const next = Math.min(cur + chunkFrames, end);
      queue.push({ segIdx, startFrame: cur, endFrame: next });
      cur = next;
    }
  };
  for (let i = 1; i < frames.length; i++) {
    const f = frames[i];
    if (f === prev + 1) {
      prev = f;
    } else {
      flush(runStart, prev + 1);
      runStart = f;
      prev = f;
    }
  }
  flush(runStart, prev + 1);
}

export interface ReceiveSinkBridge {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  writeFrame?(frameIndex: number, bytes: Uint8Array<ArrayBuffer>, digestHex: string): Promise<void>;
  flushCheckpoint?(): Promise<void>;
}

export interface DecryptPoolConfig {
  fragment: string;
  passphrase: string;
}

const receiveSessionStorageKey = (id: string, commitment: number[]) =>
  'receive-attempt.' + id + '.' + commitment.join('.');

/** Removes the tab's fallback retry attempt key once the file has been durably saved or cancelled. */
export function clearReceiveAttemptKey(id: string, commitment: number[]) {
  try {
    sessionStorage.removeItem(receiveSessionStorageKey(id, commitment));
  } catch {
    /* ignore */
  }
}

export async function receiveFile(
  id: string,
  initial: Info,
  opened: OpenFile,
  engine: CryptoStream,
  sink: ReceiveSinkBridge,
  progress: (n: number) => void,
  parentSignal: AbortSignal,
  onTelemetry?: (stats: TransferProgress) => void,
  saved?: SavedState,
  onState?: (value: string) => void,
  onSender?: (status: LiveSender) => void,
  poolConfig?: DecryptPoolConfig,
) {
  const pacedProgress = paced(progress);
  const pacedTelemetry = onTelemetry && paced(onTelemetry);
  const sessionKey = receiveSessionStorageKey(id, initial.envelope.key_commitment);
  let retryKey = saved?.retry;
  if (!retryKey) {
    try {
      retryKey = sessionStorage.getItem(sessionKey) ?? undefined;
    } catch {
      /* ignore */
    }
    retryKey ??= bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    try {
      sessionStorage.setItem(sessionKey, retryKey);
    } catch {
      /* ignore */
    }
  }

  const acquireSession = async (key: string) => {
    const res = await persist(
      parentSignal,
      () =>
        request<{ session_token: string }>(path(id) + '/sessions', {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Idempotency-Key': key },
          body: JSON.stringify({ access_key: opened.proof }),
          signal: parentSignal,
        }),
      () => onState?.('Reconnecting'),
    );
    if (saved) await saved.session(res.session_token);
    return res.session_token;
  };

  let token: string;
  if (saved?.token) {
    token = saved.token;
  } else {
    try {
      token = await acquireSession(retryKey);
    } catch (e) {
      if (e instanceof ApiClientError && e.status === 401 && !saved) {
        // A cached tab attempt key was already spent or expired on the server; clear it so the
        // user's next click starts a fresh attempt deliberately instead of poisoning this tab.
        clearReceiveAttemptKey(id, initial.envelope.key_commitment);
        throw new Error('Your previous download attempt ended. Try again to start a new one.');
      }
      throw e;
    }
  }
  let sessionExpiredRetries = 0;

  const rotateExpiredSession = async () => {
    if (sessionExpiredRetries >= 1) {
      throw new Error('This download session expired. Start the download again.');
    }
    sessionExpiredRetries++;
    if (saved) {
      retryKey = await saved.rotateSession();
    } else {
      retryKey = bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      try {
        sessionStorage.setItem(sessionKey, retryKey);
      } catch {
        /* ignore */
      }
    }
    token = await acquireSession(retryKey);
  };

  const specs: SegmentSpec[] = opened.specs ?? [];
  const totalPlain = opened.metadata.total_plaintext_size;
  const totalEnc = Math.max(1, initial.envelope.total_encrypted_size);

  // Preserve sequential decryptor + sink position across 401 session renewal so renewing a token
  // never resets the decryptor to byte 0 and duplicates already-written plaintext.
  const seqCursor: SequentialCursor = {
    initialized: false,
    index: 0,
    offset: 0,
    written: saved?.bytes ?? 0,
  };

  // Where the sender stands, in plaintext-proportional bytes, for the receive screen's words.
  const computeEdge = (
    committed: Set<number>,
    edge: EdgeBeat | undefined,
    stalled: boolean,
  ) => {
    const lengths = opened.lengths;
    const valid = (idx: number) => Number.isInteger(idx) && idx >= 0 && idx < lengths.length;
    const edgeBytes = (idx: number) =>
      edge && edge.index === idx && valid(idx) && Number.isFinite(edge.bytes) ? Math.max(0, Math.min(edge.bytes, lengths[idx])) : 0;
    let ready = 0;
    for (const idx of committed) if (valid(idx)) ready += lengths[idx];
    let inFlight = 0;
    if (edge) {
      if (edge.inFlightBytes > 0) {
        let newlyCommitted = 0;
        for (const idx of committed) {
          if (valid(idx) && !edge.committedAtEdge.has(idx)) newlyCommitted += lengths[idx];
        }
        inFlight = Math.max(0, edge.inFlightBytes - newlyCommitted);
      } else if (!committed.has(edge.index)) {
        inFlight = edgeBytes(edge.index);
      }
    }
    const enc = Math.min(totalEnc, ready + inFlight);
    const plain = (bytes: number) => Math.round((Math.min(bytes, totalEnc) / totalEnc) * totalPlain);
    // The lowest piece not up yet is the one this receiver waits for.
    let next = -1;
    for (let idx = 0; idx < lengths.length; idx++) {
      if (!committed.has(idx)) {
        next = idx;
        break;
      }
    }
    onSender?.({
      uploaded: plain(enc),
      ready: plain(ready),
      total: totalPlain,
      nextLeft: next < 0 ? undefined : plain(lengths[next] - edgeBytes(next)),
      bytesPerSec: edge?.bytesPerSec ?? 0,
      stalled,
    });
  };


  try {
    for (;;) {
      const monitor = watchTransfer(id, token, parentSignal, opened.lengths.length, initial, onState, computeEdge);
      const signal = monitor.signal;
      try {
        if (sink.writeFrame && specs.length > 0) {
          await runParallelReceive({
            id,
            token,
            initial,
            specs,
            totalPlain,
            engine,
            sink,
            saved,
            monitor,
            signal,
            progress: pacedProgress,
            onTelemetry: pacedTelemetry,
            onState,
            poolConfig,
          });
        } else {
          await runSequentialReceive({
            id,
            token,
            initial,
            opened,
            engine,
            sink,
            cursor: seqCursor,
            monitor,
            signal,
            progress: pacedProgress,
            onTelemetry: pacedTelemetry,
            onState,
          });
        }
        // Keep sessionKey intact until the caller confirms `sink.close()` succeeded, so a final
        // save failure on a last-use link can still reconnect to the same session.
        pacedProgress.flush(true);
        pacedTelemetry?.flush(true);
        onTelemetry?.({
          fraction: 1,
          transferred: totalPlain,
          total: totalPlain,
          bytesPerSec: 0,
        });
        return token;
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 401 && !parentSignal.aborted) {
          await rotateExpiredSession();
          continue;
        }
        throw e;
      } finally {
        monitor.close();
      }
    }
  } finally {
    pacedProgress.flush(true);
    pacedTelemetry?.flush(true);
    // Cancellation spends the attempt. Clear the spent tab key so later downloads in this tab
    // do not replay it. On success the caller releases both session and key after saving.
    if (parentSignal.aborted) {
      await finishSession(id, token);
      if (!saved) clearReceiveAttemptKey(id, initial.envelope.key_commitment);
    }
  }
}

interface SequentialCursor {
  initialized: boolean;
  index: number;
  offset: number;
  written: number;
}

async function runParallelReceive(params: {
  id: string;
  token: string;
  initial: Info;
  specs: SegmentSpec[];
  totalPlain: number;
  engine: CryptoStream;
  sink: ReceiveSinkBridge;
  saved?: SavedState;
  monitor: ReturnType<typeof watchTransfer>;
  signal: AbortSignal;
  progress: (n: number) => void;
  onTelemetry?: (stats: TransferProgress) => void;
  onState?: (value: string) => void;
  poolConfig?: DecryptPoolConfig;
}) {
  const {
    id,
    token,
    initial,
    specs,
    totalPlain,
    engine,
    sink,
    saved,
    monitor,
    signal,
    progress,
    onTelemetry,
    onState,
    poolConfig,
  } = params;

  const completed = saved?.completedFrames ?? new Set<number>();
  const remainingBySeg = new Map<number, number[]>();
  for (const spec of specs) {
    const missing: number[] = [];
    for (let f = spec.start_frame; f < spec.end_frame; f++) {
      if (!completed.has(f)) missing.push(f);
    }
    if (missing.length > 0) remainingBySeg.set(spec.index, missing);
  }

  let written = saved?.bytes ?? 0;
  let totalReceivedEnc = 0;
  const measureRate = createRateMeter();
  if (written > 0) onState?.('Resuming');

  const urlCache = new Map<number, { seg: Signed; at: number }>();
  const urlInFlight = new Map<number, Promise<Signed>>();
  const readySet = new Set<number>();
  const cacheTtl = (segIdx: number) => (specs[segIdx].ciphertext_len >= 64 * 1024 * 1024 ? 450_000 : 75_000);

  const getPresigned = async (segIdx: number, forceFresh: boolean, requestSignal: AbortSignal): Promise<Signed> => {
    const inflight = urlInFlight.get(segIdx);
    if (inflight) return inflight;
    if (!forceFresh) {
      const cached = urlCache.get(segIdx);
      if (cached && performance.now() - cached.at < cacheTtl(segIdx)) return cached.seg;
    } else {
      urlCache.delete(segIdx);
    }
    const indices: number[] = [segIdx];
    if (!forceFresh) {
      const now = performance.now();
      for (const candidate of readySet) {
        if (indices.length >= GET_BATCH_MAX) break;
        if (candidate === segIdx || urlInFlight.has(candidate)) continue;
        const cached = urlCache.get(candidate);
        if (cached && now - cached.at < cacheTtl(candidate)) continue;
        indices.push(candidate);
      }
    }
    const batchReq = persist(
      requestSignal,
      () => presignBatch(id, indices, token, true, requestSignal),
      () => onState?.('Reconnecting'),
    ).then(
      (list) => {
        const now = performance.now();
        const byIndex = new Map<number, Signed>();
        for (const seg of list) {
          urlCache.set(seg.segment_index, { seg, at: now });
          byIndex.set(seg.segment_index, seg);
        }
        return byIndex;
      },
    );
    for (const idx of indices) {
      const perSeg = batchReq.then(
        (byIndex) => {
          urlInFlight.delete(idx);
          const found = byIndex.get(idx);
          if (!found) throw new Error('Missing storage segment.');
          return found;
        },
        (err) => {
          urlInFlight.delete(idx);
          throw err;
        },
      );
      urlInFlight.set(idx, perSeg);
    }
    return urlInFlight.get(segIdx)!;
  };

  // Multi-worker WASM pool for parallel multicore AEAD decryption.
  const totalMissingFrames = Array.from(remainingBySeg.values()).reduce((a, b) => a + b.length, 0);
  // Sized from this device: at most half its threads, and more only on large machines, since the
  // network is usually slower than two cores of decryption and extra workers only add heat.
  const maxWorkers = hostBudget().decryptWorkers;
  const desiredWorkers = poolConfig && totalMissingFrames >= 4 ? maxWorkers : 1;

  const extraWorkers: CryptoStream[] = [];
  const pool: CryptoStream[] = [engine];
  if (poolConfig && desiredWorkers > 1) {
    const initPromises: Promise<void>[] = [];
    for (let i = 1; i < desiredWorkers; i++) {
      const w = new CryptoStream();
      extraWorkers.push(w);
      initPromises.push(
        w
          .call('open', {
            id,
            fragment: poolConfig.fragment,
            envelope: initial.envelope,
            passphrase: poolConfig.passphrase,
          })
          .then(() => {
            pool.push(w);
          })
          .catch(() => {
            w.close();
          }),
      );
    }
    await Promise.all(initPromises);
  }

  try {
    while (remainingBySeg.size > 0) {
      signal.throwIfAborted();
      const wanted = new Set(remainingBySeg.keys());
      const committed = monitor.snapshotCommitted();
      let ready = Array.from(wanted).filter((s) => committed.has(s));
      if (ready.length === 0) {
        ready = await monitor.waitForAny(wanted, () => info(id, signal, token));
      }

      let readyFrames = 0;
      for (const segIdx of ready) {
        readySet.add(segIdx);
        readyFrames += remainingBySeg.get(segIdx)?.length ?? 0;
      }
      const chunkFrames = Math.max(
        MIN_CHUNK_FRAMES,
        Math.min(MAX_CHUNK_FRAMES, Math.ceil(readyFrames / (pool.length * 2))),
      );

      const queue: FrameChunk[] = [];
      const enqueued = new Set<number>();
      for (const segIdx of ready) {
        const frames = remainingBySeg.get(segIdx);
        if (frames && frames.length > 0) {
          pushFrameChunks(segIdx, frames, chunkFrames, queue);
          enqueued.add(segIdx);
        }
      }
      if (queue.length === 0) {
        throw new Error('The upload ended before all file pieces were available.');
      }

      const enqueueLive = () => {
        const nowCommitted = monitor.snapshotCommitted();
        for (const segIdx of nowCommitted) {
          if (!enqueued.has(segIdx)) {
            const frames = remainingBySeg.get(segIdx);
            if (frames && frames.length > 0) {
              readySet.add(segIdx);
              pushFrameChunks(segIdx, frames, chunkFrames, queue);
              enqueued.add(segIdx);
            }
          }
        }
      };

      const workerCount = Math.min(pool.length, Math.max(1, queue.length));
      const batchAbort = new AbortController();
      const batchSignal = AbortSignal.any([signal, batchAbort.signal]);
      let fatalErr: unknown;

      const workerLoop = async (decryptWorker: CryptoStream) => {
        let stalled = 0;
        let frameBuf = new Uint8Array(new ArrayBuffer(CIPHER_FRAME_BYTES));
        while (!batchSignal.aborted) {
          enqueueLive();
          const chunk = queue.shift();
          if (!chunk) return;
          const spec = specs[chunk.segIdx];
          const startOff = (chunk.startFrame - spec.start_frame) * CIPHER_FRAME_BYTES;
          const lastFrame = chunk.endFrame - 1;
          const endOff =
            (lastFrame - spec.start_frame) * CIPHER_FRAME_BYTES + frameCipherLen(totalPlain, lastFrame);

          let curFrame = chunk.startFrame;
          let madeProgress = false;
          let interrupted = false;
          try {
            const seg = await getPresigned(chunk.segIdx, stalled > 0, batchSignal);
            if (seg.ciphertext_len !== spec.ciphertext_len) {
              throw new RangeError('Storage segment length did not match.');
            }
            const flow = watchdog(batchSignal, 30000, true);
            try {
              await networkGate(flow.signal);
              const reader = rangeReader(
                signedUrl(seg, chunk.segIdx),
                startOff,
                spec.ciphertext_len,
                flow.signal,
                endOff,
              );
              let framePos = 0;
              try {
                for await (const piece of paceDownloadStream(reader, flow.signal)) {
                  flow.progress();
                  flow.disarm();
                  totalReceivedEnc += piece.byteLength;
                  let pieceOff = 0;
                  while (pieceOff < piece.byteLength && curFrame < chunk.endFrame) {
                    const need = frameCipherLen(totalPlain, curFrame);
                    const take = Math.min(need - framePos, piece.byteLength - pieceOff);
                    frameBuf.set(piece.subarray(pieceOff, pieceOff + take), framePos);
                    framePos += take;
                    pieceOff += take;
                    if (framePos < need) continue;

                    let frameBytes: Uint8Array<ArrayBuffer>;
                    if (need === CIPHER_FRAME_BYTES) {
                      frameBytes = frameBuf;
                      frameBuf = new Uint8Array(new ArrayBuffer(CIPHER_FRAME_BYTES));
                    } else {
                      frameBytes = frameBuf.slice(0, need);
                    }
                    framePos = 0;

                    let plain: Uint8Array<ArrayBuffer>;
                    let digest = '';
                    if (saved) {
                      const decoded = await decryptWorker
                        .call<{ plain: Uint8Array<ArrayBuffer>; digest: string }>(
                          'decryptAndHashFrame',
                          { frameIndex: curFrame, bytes: frameBytes },
                          [frameBytes.buffer],
                        )
                        .catch(fatal);
                      plain = decoded.plain;
                      digest = decoded.digest;
                    } else {
                      plain = await decryptWorker
                        .call<Uint8Array<ArrayBuffer>>(
                          'decryptFrame',
                          { frameIndex: curFrame, bytes: frameBytes },
                          [frameBytes.buffer],
                        )
                        .catch(fatal);
                    }
                    const plainLen = plain.byteLength;
                    await sink.writeFrame!(curFrame, plain, digest).catch(fatal);
                    const rem = remainingBySeg.get(chunk.segIdx);
                    if (rem) {
                      const pos = rem.indexOf(curFrame);
                      if (pos >= 0) rem.splice(pos, 1);
                      if (rem.length === 0) {
                        remainingBySeg.delete(chunk.segIdx);
                        readySet.delete(chunk.segIdx);
                      }
                    }
                    written += plainLen;
                    madeProgress = true;
                    stalled = 0;
                    onState?.('Downloading');
                    const fraction = Math.min(0.995, written / Math.max(totalPlain, 1));
                    const bytesPerSec = measureRate(totalReceivedEnc);
                    progress(fraction);
                    onTelemetry?.({ fraction, transferred: written, total: totalPlain, bytesPerSec });
                    curFrame++;
                  }
                  flow.arm();
                }
                if (curFrame < chunk.endFrame) {
                  interrupted = true;
                }
              } finally {
                await reader.cancel().catch(() => {});
              }
            } finally {
              flow.close();
            }
          } catch (e) {
            if (
              batchSignal.aborted ||
              e instanceof Fatal ||
              e instanceof RangeError ||
              e instanceof InvalidStorageResponse ||
              (e instanceof ApiClientError && !temporary(e))
            ) {
              const reason = e instanceof Fatal ? e.reason : e;
              fatalErr ??= reason;
              batchAbort.abort(reason);
              return;
            }
            interrupted = true;
          }

          if (interrupted && !batchSignal.aborted) {
            if (curFrame < chunk.endFrame) {
              // Work-stealing: return unfinished tail to the queue for healthy sibling workers.
              queue.push({ segIdx: chunk.segIdx, startFrame: curFrame, endFrame: chunk.endFrame });
            }
            if (!madeProgress) {
              stalled++;
              onState?.('Reconnecting');
              await pause(backoff(stalled - 1), batchSignal).catch(() => {});
            }
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, (_, i) => workerLoop(pool[i])));
      if (fatalErr !== undefined) throw fatalErr;
      signal.throwIfAborted();
    }

    await sink.flushCheckpoint?.();
    await monitor.verifyFinal(() => info(id, signal, token));
  } finally {
    for (const w of extraWorkers) w.close();
  }
}

async function runSequentialReceive(params: {
  id: string;
  token: string;
  initial: Info;
  opened: OpenFile;
  engine: CryptoStream;
  sink: ReceiveSinkBridge;
  cursor: SequentialCursor;
  monitor: ReturnType<typeof watchTransfer>;
  signal: AbortSignal;
  progress: (n: number) => void;
  onTelemetry?: (stats: TransferProgress) => void;
  onState?: (value: string) => void;
}) {
  const {
    id,
    token,
    initial,
    opened,
    engine,
    sink,
    cursor,
    monitor,
    signal,
    progress,
    onTelemetry,
    onState,
  } = params;

  const totalPlain = opened.metadata.total_plaintext_size;
  const measureRate = createRateMeter();
  let totalReceivedEnc = 0;
  if (!cursor.initialized) {
    const start = await engine.call<{ index: number; offset: number }>('resume', { bytes: cursor.written });
    cursor.index = start.index;
    cursor.offset = start.offset;
    cursor.initialized = true;
    if (cursor.written) onState?.('Resuming');
  }
  let next: Promise<Signed | undefined> | undefined;
  let prefetchedAt = 0;
  for (let index = cursor.index; index < initial.envelope.segment_count; index++) {
    await monitor.wait(index, () => info(id, signal, token));
    let accepted = index === cursor.index ? cursor.offset : 0;
    const prefetched = next ? await next : undefined;
    let cached = performance.now() - prefetchedAt < 25000 ? prefetched : undefined;
    next = undefined;
    for (let attempt = 0, length = -1; accepted !== length; ) {
      const segment =
        cached ??
        (await persist(
          signal,
          () => presign(id, index, token, true, signal),
          () => onState?.('Reconnecting'),
        ));
      cached = undefined;
      length = segment.ciphertext_len;
      const before = accepted;
      let netReceived = accepted;
      const flow = watchdog(signal, 30000, true);
      try {
        await networkGate(flow.signal);
        const reader = rangeReader(signedUrl(segment, index), accepted, length, flow.signal);
        const pending: Uint8Array<ArrayBuffer>[] = [];
        let pendingBytes = 0;
        const flushPending = async () => {
          if (pendingBytes === 0) return;
          const batchBytes = pendingBytes;
          const batch = pending.length === 1 ? pending[0] : concatChunks(pending, batchBytes);
          pending.length = 0;
          pendingBytes = 0;
          const plain = await engine.call<Uint8Array<ArrayBuffer>>('push', { bytes: batch }, [batch.buffer]).catch(fatal);
          const count = plain.length;
          if (count) await sink.write(plain).catch(fatal);
          accepted += batchBytes;
          cursor.index = index;
          cursor.offset = accepted;
          cursor.written += count;
        };
        try {
          for await (const value of paceDownloadStream(reader, flow.signal)) {
            flow.progress();
            flow.disarm();
            netReceived += value.length;
            totalReceivedEnc += value.length;
            if (netReceived > length) throw new RangeError('The storage segment was too long.');
            pending.push(value);
            pendingBytes += value.byteLength;
            if (pendingBytes >= SEQ_PUSH_COALESCE_BYTES || netReceived === length) {
              await flushPending();
            }
            const fraction = Math.min(0.995, cursor.written / Math.max(totalPlain, 1));
            const bytesPerSec = measureRate(totalReceivedEnc);
            onState?.('Downloading');
            progress(fraction);
            onTelemetry?.({ fraction, transferred: cursor.written, total: totalPlain, bytesPerSec });
            if (
              !next &&
              index + 1 < initial.envelope.segment_count &&
              monitor.ready(index + 1) &&
              (netReceived * 2 >= length || (bytesPerSec > 0 && (length - netReceived) / bytesPerSec < 60))
            ) {
              prefetchedAt = performance.now();
              next = presign(id, index + 1, token, true, signal).catch(() => undefined);
            }
            flow.arm();
          }
          await flushPending();
        } finally {
          await reader.cancel().catch(() => {});
        }
      } catch (e) {
        if (
          signal.aborted ||
          e instanceof Fatal ||
          e instanceof RangeError ||
          e instanceof InvalidStorageResponse ||
          (e instanceof ApiClientError && !temporary(e))
        )
          throw e instanceof Fatal ? e.reason : e;
      } finally {
        flow.close();
      }
      if (accepted === length) break;
      onState?.('Reconnecting');
      attempt = accepted > before ? 0 : attempt + 1;
      if (attempt) await pause(backoff(attempt - 1), signal);
      else await waitUntilOnline(signal);
    }
    cursor.index = index + 1;
    cursor.offset = 0;
  }
  await engine.call('finish');
  await monitor.verifyFinal(() => info(id, signal, token));
}

export type ReportReason = 'abuse' | 'malware' | 'copyright' | 'other';
/** Sends a report about a link. The key and passphrase go only if the reporter chose to include them. */
export function report(
  id: string,
  body: { reason: ReportReason; note: string; key?: string; passphrase?: string },
) {
  return request<void>(path(id) + '/report', {
    method: 'POST',
    credentials: 'omit',
    body: JSON.stringify(body),
  });
}
