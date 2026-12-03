// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import {
  readCheckpoint,
  storeCheckpoint,
  forgetCheckpoint,
  discardCheckpoint,
  sweepStaleCheckpoints,
  lockDownload,
  type DownloadCheckpoint,
} from './download-checkpoint';
import { type Sink, openSink } from './save';
import { CryptoStream } from './crypto';
import { bufferToBase64Url } from './webauthn';

const FRAME_BYTES = 1024 * 1024;

export class CheckpointMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointMismatchError';
  }
}

type Handle = FileSystemFileHandle & {
  requestPermission?(options: { mode: 'readwrite' }): Promise<PermissionState>;
};
type Picker = (options: { suggestedName: string }) => Promise<Handle>;

export interface SavedState {
  bytes: number;
  retry: string;
  token?: string;
  completedFrames: Set<number>;
  session(value: string): Promise<void>;
  rotateSession(): Promise<string>;
}

export interface ResumableSink extends Sink {
  saved?: SavedState;
  /** Random-access positional frame write (available on FSAA picker and OPFS sinks). */
  writeFrame?(frameIndex: number, data: Uint8Array<ArrayBuffer>, digestHex: string): Promise<void>;
  flushCheckpoint?(): Promise<void>;
  abort(discard?: boolean): Promise<void>;
}

function framePlainLen(totalSize: number, frameIndex: number): number {
  if (totalSize === 0) return 0;
  return Math.min(FRAME_BYTES, Math.max(0, totalSize - frameIndex * FRAME_BYTES));
}

function isQuotaError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
  );
}

export async function openReceiverSink(
  key: string,
  filename: string,
  size: number,
  previous: DownloadCheckpoint | undefined,
  engine: CryptoStream,
  signal: AbortSignal,
): Promise<ResumableSink> {
  void sweepStaleCheckpoints().catch(() => {});

  const picker = (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker;
  if (previous && !previous.privateFile) {
    throw new CheckpointMismatchError(
      'An older download saved partial data in the chosen folder. Start a fresh download to save a complete file.',
    );
  }
  if (!navigator.locks || !window.indexedDB || !navigator.storage?.getDirectory ||
      (!previous && !picker && size <= 64 * 1024 * 1024)) {
    return openSink(filename, size);
  }

  // Capture the destination during the Save button's user activation. Only the
  // private file receives partial data, even when the destination is a local file.
  let destination: Handle | undefined = previous?.destination;
  if (destination?.requestPermission) {
    const permission = await destination.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
    if (permission !== 'granted') {
      throw new CheckpointMismatchError(
        'Access to the previously chosen destination was denied. Allow access or start a fresh download.',
      );
    }
  }
  if (!destination && picker) destination = await picker.call(window, { suggestedName: filename });
  const output = () => destination ? destination.createWritable() : openSink(filename, size);
  const release = await lockDownload(key);
  let workerOpen = false;
  let createdPrivateHandle: Handle | undefined;
  let storedNew = false;
  try {
    let record = await readCheckpoint(key);
    if (record?.retry !== previous?.retry) {
      throw new Error('Download progress changed in another tab. Reopen the link to resume.');
    }
    if (!record) {
      const estimate = await navigator.storage.estimate?.();
      if (estimate?.quota !== undefined && size > estimate.quota - (estimate.usage ?? 0)) {
        await release();
        return await output();
      }
      try {
        const root = await navigator.storage.getDirectory();
        createdPrivateHandle = await root.getFileHandle('buraq-' + crypto.randomUUID(), { create: true });
      } catch (error) {
        if (!isQuotaError(error)) throw error;
        await release();
        return await output();
      }
      record = {
        key,
        handle: createdPrivateHandle,
        privateFile: true,
        destination,
        bytes: 0,
        digest: '',
        retry: bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
        frameHashes: {},
        totalSize: size,
      };
      await storeCheckpoint(record);
      storedNew = true;
    }

    const saved = record;
    const completedFrames = new Set<number>();
    let verifiedBytes = 0;

    let file: File;
    try {
      file = await saved.handle.getFile();
    } catch {
      throw new CheckpointMismatchError(
        'The previously saved partial file is no longer accessible. Start a fresh download.',
      );
    }

    if (saved.frameHashes && Object.keys(saved.frameHashes).length > 0) {
      // Out-of-order frame bitmap verification: verify every recorded frame's SHA-256 on disk.
      const entries = Object.entries(saved.frameHashes)
        .map(([k, v]) => [Number(k), v] as const)
        .sort((a, b) => a[0] - b[0]);
      for (const [frameIdx, expectedHex] of entries) {
        const expectedLen = framePlainLen(size, frameIdx);
        const start = frameIdx * FRAME_BYTES;
        if (file.size < start + expectedLen) {
          throw new CheckpointMismatchError(
            'The saved file is shorter than its download checkpoint. Start a fresh download.',
          );
        }
        const chunk = new Uint8Array(await file.slice(start, start + expectedLen).arrayBuffer());
        const actualHex = await engine.call<string>('sha256', { bytes: chunk }, [chunk.buffer]);
        if (actualHex !== expectedHex) {
          throw new CheckpointMismatchError(
            'The saved file has changed since the last download. Start a fresh download.',
          );
        }
        completedFrames.add(frameIdx);
        verifiedBytes += expectedLen;
      }
    } else if (saved.bytes > 0) {
      // Backwards-compatible verification for legacy contiguous prefix checkpoints.
      await engine.call('resetPrefix');
      if (file.size < saved.bytes) {
        throw new CheckpointMismatchError(
          'The saved file is shorter than its download checkpoint. Start a fresh download.',
        );
      }
      const frameHashes: Record<number, string> = {};
      const reader = file.slice(0, saved.bytes).stream().getReader();
      let offset = 0;
      let frameBuf = new Uint8Array(0);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await engine.call('prefix', { bytes: value });
          const merged = new Uint8Array(frameBuf.length + value.length);
          merged.set(frameBuf, 0);
          merged.set(value, frameBuf.length);
          frameBuf = merged;
          while (frameBuf.length >= FRAME_BYTES) {
            const slice = frameBuf.slice(0, FRAME_BYTES);
            frameBuf = frameBuf.slice(FRAME_BYTES);
            const fIdx = Math.floor(offset / FRAME_BYTES);
            frameHashes[fIdx] = await engine.call<string>('sha256', { bytes: slice }, [slice.buffer]);
            completedFrames.add(fIdx);
            offset += FRAME_BYTES;
          }
        }
      } finally {
        await reader.cancel();
      }
      if ((await engine.call('digest')) !== saved.digest) {
        throw new CheckpointMismatchError(
          'The saved file has changed since the last download. Start a fresh download.',
        );
      }
      saved.frameHashes = frameHashes;
      verifiedBytes = saved.bytes;
      await storeCheckpoint(saved);
    }

    saved.frameHashes ??= {};
    saved.totalSize = size;
    saved.bytes = verifiedBytes;

    saved.destination = destination;
    let dirtyFrames = 0;
    let writeQueue: Promise<void> = Promise.resolve();
    await engine.call('openDisk', {
      handle: saved.handle,
      offset: 0,
      truncate: verifiedBytes === 0 && completedFrames.size === 0,
    });
    workerOpen = true;

    let lastPersistAt = performance.now();
    const persistNow = async () => {
      if (dirtyFrames === 0) return;
      await engine.call('flushDisk');
      saved.bytes = verifiedBytes;
      await storeCheckpoint(saved);
      dirtyFrames = 0;
      lastPersistAt = performance.now();
    };

    let sequentialOffset = verifiedBytes;

    return {
      saved: {
        bytes: verifiedBytes,
        retry: saved.retry,
        token: saved.token,
        completedFrames,
        async session(token: string) {
          saved.token = token;
          await storeCheckpoint(saved);
        },
        async rotateSession() {
          saved.token = undefined;
          saved.retry = bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
          await storeCheckpoint(saved);
          return saved.retry;
        },
      },
      async write(data) {
        // Sequential fallback write path (used only if sequential mode runs on this sink).
        const run = async () => {
          const count = data.byteLength;
          try {
            await engine.call('writeDisk', { bytes: data, offset: sequentialOffset }, [data.buffer]);
          } catch (error) {
            if (isQuotaError(error)) throw new Error('Not enough disk space to save this file.');
            throw error;
          }
          sequentialOffset += count;
          verifiedBytes = Math.max(verifiedBytes, sequentialOffset);
        };
        writeQueue = writeQueue.then(run, run);
        await writeQueue;
      },
      async writeFrame(frameIndex, data, digestHex) {
        const run = async () => {
          const offset = frameIndex * FRAME_BYTES;
          const count = data.byteLength;
          try {
            await engine.call('writeDisk', { bytes: data, offset }, [data.buffer]);
          } catch (error) {
            if (isQuotaError(error)) throw new Error('Not enough disk space to save this file.');
            throw error;
          }
          if (!completedFrames.has(frameIndex)) {
            completedFrames.add(frameIndex);
            verifiedBytes += count;
          }
          saved.frameHashes![frameIndex] = digestHex;
          dirtyFrames++;
          const elapsed = performance.now() - lastPersistAt;
          if (dirtyFrames >= 32 || elapsed >= 5000) {
            await persistNow();
          }
        };
        writeQueue = writeQueue.then(run, run);
        await writeQueue;
      },
      async flushCheckpoint() {
        const run = async () => {
          await persistNow();
        };
        writeQueue = writeQueue.then(run, run);
        await writeQueue;
      },
      async close() {
        await writeQueue;
        signal.throwIfAborted();
        if (verifiedBytes !== size) throw new Error('Download length mismatch.');
        await engine.call('truncateDisk', { size });
        await persistNow();
        await engine.call('closeDisk');
        workerOpen = false;
        const verified = await saved.handle.getFile();
        const sink = await output();
        const reader = verified.stream().getReader();
        try {
          for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            await sink.write(value);
          }
          signal.throwIfAborted();
          await sink.close();
        } catch (error) {
          await sink.abort().catch(() => {});
          throw error;
        } finally {
          await reader.cancel();
        }
        await discardCheckpoint(key);
        await release();
      },
      async abort(discard = false) {
        await writeQueue.catch(() => {});
        try {
          if (workerOpen) {
            if (!discard) await persistNow().catch(() => {});
            await engine.call('closeDisk').catch(() => {});
            workerOpen = false;
          }
          if (discard) await discardCheckpoint(key);
        } finally {
          await release();
        }
      },
    };
  } catch (error) {
    if (workerOpen) await engine.call('closeDisk').catch(() => {});
    if (createdPrivateHandle && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(createdPrivateHandle.name).catch(() => {});
      } catch {
        /* ignore */
      }
      if (storedNew) await forgetCheckpoint(key).catch(() => {});
    }
    await release();
    throw error;
  }
}
