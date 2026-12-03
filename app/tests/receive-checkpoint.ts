// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { CryptoStream } from '../src/lib/crypto';
import { discardCheckpoint, readCheckpoint } from '../src/lib/download-checkpoint';
import { openReceiverSink } from '../src/lib/resumable-save';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function check() {
  const directory = await navigator.storage.getDirectory();
  const key = crypto.randomUUID();
  const outputName = 'test-output-' + key;
  const output = await directory.getFileHandle(outputName, { create: true });
  const picker = Object.getOwnPropertyDescriptor(window, 'showSaveFilePicker');
  Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => output });
  const engine = new CryptoStream();
  const signal = new AbortController().signal;
  const first = new Uint8Array(1024 * 1024).fill(42);
  const last = new Uint8Array([7, 8, 9]);
  const size = first.length + last.length;
  try {
    let sink = await openReceiverSink(key, 'verified.bin', size, undefined, engine, signal);
    assert(sink.writeFrame && sink.flushCheckpoint, 'Resumable sink was not opened.');
    const digest = await engine.call<string>('sha256', { bytes: first });
    await sink.writeFrame(0, first, digest);
    await sink.flushCheckpoint();
    assert((await output.getFile()).size === 0, 'A partial file was published to the chosen destination.');
    await sink.abort();
    const checkpoint = await readCheckpoint(key);
    assert(checkpoint?.privateFile, 'Private progress was lost after interruption.');
    assert((await output.getFile()).size === 0, 'Interruption published a partial file.');

    sink = await openReceiverSink(key, 'verified.bin', size, checkpoint, engine, signal);
    assert(sink.saved?.completedFrames.has(0), 'The authenticated frame did not resume.');
    assert(sink.writeFrame, 'Resumable sink was not reopened.');
    await sink.writeFrame(1, last, await engine.call<string>('sha256', { bytes: last }));
    assert((await output.getFile()).size === 0, 'The destination changed before finalization.');
    await sink.close();
    const final = new Uint8Array(await (await output.getFile()).arrayBuffer());
    assert(final.length === size && final[0] === 42 && final.at(-1) === 9, 'Final file is incomplete.');
    assert(!(await readCheckpoint(key)), 'The finalized download still has a checkpoint.');
  } finally {
    engine.close();
    await discardCheckpoint(key);
    await directory.removeEntry(outputName).catch(() => {});
    if (picker) Object.defineProperty(window, 'showSaveFilePicker', picker);
    else Reflect.deleteProperty(window, 'showSaveFilePicker');
  }
}

const result = document.querySelector('#result')!;
try {
  await check();
  result.textContent = 'PASS';
} catch (error) {
  result.textContent = `FAIL: ${String(error)}`;
}
