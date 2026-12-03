// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import {
  forgetUploadCheckpoint,
  lockUpload,
  readUploadCheckpoint,
  recordEmittedSegment,
  storeUploadCheckpoint,
} from '../src/lib/upload-checkpoint';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function refused(operation: Promise<unknown>, message: string) {
  try {
    await operation;
  } catch {
    return;
  }
  throw new Error(message);
}

async function checkUploadCheckpoint() {
  const id = crypto.randomUUID();
  await storeUploadCheckpoint({
    id, url: '', token: '', name: 'test', size: 1, segmentSizeMib: 32, parallelUploads: 2,
    expires: Date.now() + 60_000, maxDownloads: 1, archive: false, streamKey: [],
    emittedDigests: {}, updatedAt: Date.now(),
  });

  // A separate same-origin document gets its own Web Locks client, like another tab.
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const peer = await (frame.contentWindow as Window & typeof globalThis).eval(
    "import('/src/lib/upload-checkpoint.ts')",
  ) as typeof import('../src/lib/upload-checkpoint');
  const release = await lockUpload(id);
  try {
    await refused(peer.lockUpload(id), 'A second document acquired the active upload lock.');
    const first = 'a'.repeat(64);
    await recordEmittedSegment(id, 0, first);
    await peer.recordEmittedSegment(id, 0, first);
    await refused(peer.recordEmittedSegment(id, 0, 'b'.repeat(64)), 'The digest was overwritten.');
    assert((await readUploadCheckpoint(id))?.emittedDigests[0] === first, 'The original digest was lost.');
  } finally {
    await release();
  }
  const releasePeer = await peer.lockUpload(id);
  try {
    await forgetUploadCheckpoint(id);
    await refused(peer.recordEmittedSegment(id, 0, 'c'.repeat(64)), 'A missing checkpoint accepted a digest.');
  } finally {
    await releasePeer();
    frame.remove();
    await forgetUploadCheckpoint(id);
  }
}

const result = document.querySelector('#result')!;
try {
  await checkUploadCheckpoint();
  result.textContent = 'PASS';
} catch (error) {
  result.textContent = `FAIL: ${error instanceof Error ? error.message : String(error)}`;
}
