// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { marketingOrigin } from './origins';

export type NetPresetId = 'off' | 'crawl' | 'slow3g' | 'fast4g' | 'wifi' | 'fiber' | 'custom';

export interface NetConfig {
  preset: NetPresetId;
  uploadMbps: number;
  downloadMbps: number;
  latencyMs: number;
  jitter: number;
}

export interface NetPreset extends NetConfig {
  label: string;
  shortLabel: string;
  description: string;
}

export const isLocalDevHost =
  typeof location !== 'undefined' &&
  (location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname.endsWith('.localhost'));

export const NET_PRESETS: Record<Exclude<NetPresetId, 'custom'>, NetPreset> = {
  off: {
    preset: 'off',
    label: 'Instant (No throttle)',
    shortLabel: 'Instant',
    description: 'Full local loopback speed',
    uploadMbps: 0,
    downloadMbps: 0,
    latencyMs: 0,
    jitter: 0,
  },
  crawl: {
    preset: 'crawl',
    label: 'Slow test (250 Kbps)',
    shortLabel: 'Slow test',
    description: 'Great for testing small files in slow motion',
    uploadMbps: 0.25,
    downloadMbps: 0.4,
    latencyMs: 320,
    jitter: 0.16,
  },
  slow3g: {
    preset: 'slow3g',
    label: 'Slow 3G',
    shortLabel: 'Slow 3G',
    description: '0.6 Mbps up · 1.5 Mbps down · 240 ms',
    uploadMbps: 0.6,
    downloadMbps: 1.5,
    latencyMs: 240,
    jitter: 0.2,
  },
  fast4g: {
    preset: 'fast4g',
    label: '4G LTE',
    shortLabel: '4G LTE',
    description: '3 Mbps up · 8 Mbps down · 90 ms',
    uploadMbps: 3,
    downloadMbps: 8,
    latencyMs: 90,
    jitter: 0.15,
  },
  wifi: {
    preset: 'wifi',
    label: 'Home Wi-Fi',
    shortLabel: 'Home Wi-Fi',
    description: '12 Mbps up · 35 Mbps down · 35 ms',
    uploadMbps: 12,
    downloadMbps: 35,
    latencyMs: 35,
    jitter: 0.1,
  },
  fiber: {
    preset: 'fiber',
    label: 'Fast Fiber',
    shortLabel: 'Fiber',
    description: '50 Mbps up · 120 Mbps down · 12 ms',
    uploadMbps: 50,
    downloadMbps: 120,
    latencyMs: 12,
    jitter: 0.08,
  },
};

const STORAGE_KEY = 'buraq.netsim';
const COOKIE_KEY = 'buraq_netsim';

const listeners = new Set<() => void>();

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeConfig(raw: Partial<NetConfig> | null | undefined): NetConfig {
  if (!raw || typeof raw !== 'object') return { ...NET_PRESETS.fast4g };
  const preset = raw.preset;
  if (preset && preset !== 'custom' && preset in NET_PRESETS) {
    return { ...NET_PRESETS[preset as Exclude<NetPresetId, 'custom'>] };
  }
  if (preset === 'custom') {
    return {
      preset: 'custom',
      uploadMbps: clampNum(raw.uploadMbps, 0.05, 1000, 3),
      downloadMbps: clampNum(raw.downloadMbps, 0.05, 1000, 8),
      latencyMs: clampNum(raw.latencyMs, 0, 5000, 80),
      jitter: clampNum(raw.jitter, 0, 0.4, 0.14),
    };
  }
  return { ...NET_PRESETS.fast4g };
}

function readCookie(): string | null {
  try {
    const match = document.cookie.match(new RegExp(`(?:^|; )${COOKIE_KEY}=([^;]*)`));
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function writeCookie(value: string) {
  try {
    const parent = new URL(marketingOrigin).hostname;
    const domainPart = location.hostname.endsWith('.' + parent) ? `; Domain=${parent}` : '';
    document.cookie = `${COOKIE_KEY}=${encodeURIComponent(value)}${domainPart}; Path=/; Max-Age=31536000; SameSite=Lax`;
  } catch {
    /* Cookie storage is optional. */
  }
}

function loadInitialConfig(): NetConfig {
  if (!isLocalDevHost) return { ...NET_PRESETS.off };
  try {
    const param = new URL(location.href).searchParams.get('net');
    if (param && param in NET_PRESETS) {
      return { ...NET_PRESETS[param as Exclude<NetPresetId, 'custom'>] };
    }
  } catch {}
  try {
    const cookieVal = readCookie();
    if (cookieVal) return normalizeConfig(JSON.parse(cookieVal));
  } catch {}
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return normalizeConfig(JSON.parse(stored));
  } catch {}
  return { ...NET_PRESETS.fast4g };
}

let currentConfig: NetConfig = loadInitialConfig();

export function getNetConfig(): NetConfig {
  return currentConfig;
}

export function setNetConfig(next: NetConfig | NetPresetId) {
  if (!isLocalDevHost) return;
  currentConfig =
    typeof next === 'string'
      ? next === 'custom'
        ? { ...currentConfig, preset: 'custom' }
        : { ...NET_PRESETS[next] }
      : normalizeConfig(next);
  const serialized = JSON.stringify(currentConfig);
  try {
    localStorage.setItem(STORAGE_KEY, serialized);
  } catch {}
  writeCookie(serialized);
  listeners.forEach((fn) => fn());
}

export function subscribeNetConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isNetSimActive(): boolean {
  return isLocalDevHost && currentConfig.preset !== 'off';
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Simulates real-world network RTT with mild jitter.
 */
export async function simulateLatency(signal?: AbortSignal, multiplier = 1): Promise<void> {
  await networkGate(signal);
  if (!isNetSimActive()) return;
  const base = currentConfig.latencyMs * multiplier;
  if (base <= 0) return;
  const spread = 1 + (Math.random() * 2 - 1) * currentConfig.jitter;
  await abortableSleep(Math.max(8, Math.round(base * spread)), signal);
}

/**
 * Computes instantaneous simulated bytes/sec with TCP slow-start ramp and organic drift.
 */
function instantRate(targetMbps: number, elapsedMs: number, seed: number, jitter: number): number {
  const baseBytesPerSec = Math.max(4_096, (targetMbps * 1_000_000) / 8);
  // TCP slow-start ramp over the first ~380ms from 38% -> 100%
  const ramp = Math.min(1, 0.38 + 0.62 * (1 - Math.exp(-elapsedMs / 170)));
  // Smooth organic bandwidth fluctuation (feels like real radio/cable links)
  const wave =
    Math.sin(elapsedMs * 0.0042 + seed) * 0.65 +
    Math.sin(elapsedMs * 0.0117 + seed * 2.1) * 0.35;
  const factor = Math.max(0.45, 1 + wave * jitter);
  return baseBytesPerSec * ramp * factor;
}

/**
 * Paces an upload alongside the real XHR so local uploads progress at realistic
 * internet speeds and never commit before the simulated transfer completes.
 */
export async function paceUpload(
  totalBytes: number,
  realUpload: (onRealLoaded: (loaded: number) => void) => Promise<void>,
  signal: AbortSignal,
  onLoaded: (loaded: number) => void,
): Promise<void> {
  await networkGate(signal, true);
  if (!isNetSimActive() || totalBytes <= 0) {
    await realUpload(onLoaded);
    return;
  }

  await simulateLatency(signal, 1);

  let realLoaded = 0;
  let realDone = false;
  let realError: unknown = null;
  let rejectPace: ((err: unknown) => void) | null = null;

  const xhrPromise = realUpload((loaded) => {
    realLoaded = Math.max(realLoaded, loaded);
  })
    .then(() => {
      realDone = true;
      realLoaded = totalBytes;
    })
    .catch((err) => {
      realError = err;
      rejectPace?.(err);
    });

  const pacePromise = new Promise<void>((resolve, reject) => {
    rejectPace = reject;
    if (realError) {
      reject(realError);
      return;
    }
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const startTime = performance.now();
    let lastTime = startTime;
    let simLoaded = 0;
    const seed = Math.random() * Math.PI * 2;
    let timer = 0;

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const tick = () => {
      if (realError) {
        signal.removeEventListener('abort', onAbort);
        reject(realError);
        return;
      }
      if (signal.aborted) {
        signal.removeEventListener('abort', onAbort);
        reject(signal.reason);
        return;
      }
      const now = performance.now();
      const dtSec = Math.min(0.12, Math.max(0.005, (now - lastTime) / 1000));
      lastTime = now;

      const cfg = getNetConfig();
      if (!isNetSimActive() || cfg.uploadMbps <= 0) {
        simLoaded = totalBytes;
      } else {
        const bps = instantRate(cfg.uploadMbps, now - startTime, seed, cfg.jitter);
        simLoaded = Math.min(totalBytes, simLoaded + bps * dtSec);
      }

      const reported = realDone ? simLoaded : Math.min(realLoaded, simLoaded);
      onLoaded(Math.min(totalBytes, Math.round(reported)));

      if (simLoaded >= totalBytes) {
        signal.removeEventListener('abort', onAbort);
        resolve();
        return;
      }
      timer = window.setTimeout(tick, 33);
    };

    timer = window.setTimeout(tick, 30);
  });

  await Promise.all([xhrPromise, pacePromise]);
  if (realError) throw realError;
  onLoaded(totalBytes);
}

/**
 * Slices and paces incoming download bytes so local downloads stream at
 * realistic internet speeds with smooth progress updates.
 */
export async function* paceDownloadStream(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  let chunks = 0;
  const faultAfter = isLocalDevHost && Math.random()*100 < faults.dropPercent ? 1 : Infinity;
  if (!isNetSimActive()) {
    while (true) {
      await networkGate(signal);
      if (chunks++ === faultAfter) throw new TypeError('Simulated mid-stream drop.');
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      yield value;
    }
    return;
  }

  await simulateLatency(signal, 1);

  const startTime = performance.now();
  const seed = Math.random() * Math.PI * 2;
  let nextAllowedTime = performance.now();

  while (true) {
    signal.throwIfAborted();
    const { value, done } = await reader.read();
    if (done) break;
    await networkGate(signal);
    if (!value.length) continue;

    let offset = 0;
    while (offset < value.length) {
      signal.throwIfAborted();
      if (chunks++ === faultAfter) throw new TypeError('Simulated mid-stream drop.');
      await networkGate(signal);
      const cfg = getNetConfig();
      if (!isNetSimActive() || cfg.downloadMbps <= 0) {
        yield value.subarray(offset);
        break;
      }
      const now = performance.now();
      const bps = instantRate(cfg.downloadMbps, now - startTime, seed, cfg.jitter);
      // Target ~25-30 progress updates per second, clamped to sensible chunk sizes
      const sliceSize = Math.max(4 * 1024, Math.min(64 * 1024, Math.round(bps / 26)));
      const end = Math.min(value.length, offset + sliceSize);
      const piece = value.subarray(offset, end);
      offset = end;

      const durationMs = (piece.length / bps) * 1000;
      nextAllowedTime = Math.max(now, nextAllowedTime) + durationMs;
      const waitMs = nextAllowedTime - performance.now();
      if (waitMs > 4) {
        await abortableSleep(waitMs, signal);
      }
      yield piece;
    }
  }
}

export function formatMbps(bytesPerSec: number): string {
  const mbps = (bytesPerSec * 8) / 1_000_000;
  if (mbps < 0.05) return '';
  if (mbps < 1) return `${Math.round(mbps * 1000)} Kbps`;
  if (mbps < 10) return `${mbps.toFixed(1)} Mbps`;
  return `${Math.round(mbps)} Mbps`;
}

// Expose deterministic testing hook on local dev hosts for headless verification scripts
if (isLocalDevHost && typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__buraqNetSim = {
    get: getNetConfig,
    set: setNetConfig,
    presets: NET_PRESETS,
  };
}

// Faults are confined to the current local test tab and clear on reload.
export const faults = { blackhole: false, stalledSender: false, dropPercent: 0, disconnectedUntil: 0 };
let reconnectTimer: ReturnType<typeof setTimeout>;
export function changeFault(patch: Partial<typeof faults>, switchRoute = false) {
  if (!isLocalDevHost) return;
  Object.assign(faults, patch);
  window.dispatchEvent(new Event('buraq-fault'));
  if (switchRoute) window.dispatchEvent(new Event('buraq-route'));
  if (patch.disconnectedUntil !== undefined) {
    clearTimeout(reconnectTimer);
    if (patch.disconnectedUntil > Date.now()) {
      window.dispatchEvent(new Event('offline'));
      reconnectTimer = setTimeout(() => {
        changeFault({ disconnectedUntil: 0 });
        window.dispatchEvent(new Event('online'));
      }, patch.disconnectedUntil - Date.now());
    }
  }
  listeners.forEach(fn => fn());
}

export async function networkGate(signal?: AbortSignal, sender = false) {
  if (!isLocalDevHost) return;
  while (faults.blackhole || (sender && faults.stalledSender)) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        window.removeEventListener('buraq-fault', wake);
        signal?.removeEventListener('abort', wake);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      window.addEventListener('buraq-fault', wake, { once: true });
      signal?.addEventListener('abort', wake, { once: true });
    });
  }
  if (Date.now() < faults.disconnectedUntil) throw new DOMException('Simulated disconnect.', 'NetworkError');
}
