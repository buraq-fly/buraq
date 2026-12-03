// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// A second connection competes for the next byte only after a quiet period. Both
// responses start at exactly the offset handed to the consumer, bounded to [offset, end).
export class InvalidStorageResponse extends Error {}

export function rangeReader(
  url: string,
  offset: number,
  length: number,
  signal: AbortSignal,
  end = length,
) {
  type Source = { reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>; stop: AbortController };
  let current: Source | undefined;
  const sockets = new Set<AbortController>();
  async function open(stop: AbortController): Promise<Source> {
    sockets.add(stop);
    const ranged = offset > 0 || end < length;
    const response = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: ranged ? { Range: `bytes=${offset}-${end - 1}` } : undefined,
      signal: AbortSignal.any([signal, stop.signal]),
    });
    if (response.status === 403 || response.status === 408 || response.status === 429 || response.status >= 500)
      throw new Error('Storage is temporarily unavailable.');
    if (!response.body || response.status !== (ranged ? 206 : 200))
      throw new InvalidStorageResponse('Storage could not return the requested file range.');
    const range = response.headers.get('Content-Range');
    if (ranged && range && range !== `bytes ${offset}-${end - 1}/${length}`)
      throw new InvalidStorageResponse('Storage returned the wrong range.');
    return { reader: response.body.getReader(), stop };
  }
  async function read(stop: AbortController, previous?: Source) {
    const source = previous ?? await open(stop);
    const chunk = await source.reader.read();
    if (chunk.done && offset < end) throw new Error('The storage connection ended early.');
    return { source, chunk };
  }
  function close(stop: AbortController) { stop.abort(); sockets.delete(stop); }
  function closeAll() { for (const stop of sockets) close(stop); }
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (offset >= end) {
        closeAll();
        controller.close();
        return;
      }
      const primary = current?.stop ?? new AbortController();
      const pending = read(primary, current);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let secondary: AbortController | undefined;
      try {
        const slow = new Promise<undefined>(resolve => { timer = setTimeout(resolve, 7000); });
        let winner = await Promise.race([pending, slow]);
        if (!winner) {
          secondary = new AbortController();
          winner = await Promise.any([pending, read(secondary)]).catch((error: AggregateError) => {
            throw error.errors.find(e => e instanceof InvalidStorageResponse) ?? error;
          });
          close(winner.source.stop === primary ? secondary : primary);
        }
        current = winner.source;
        if (winner.chunk.done) {
          closeAll();
          controller.close();
        } else {
          const chunk = winner.chunk.value;
          if (offset + chunk.length > end) {
            throw new InvalidStorageResponse('Storage returned more bytes than requested.');
          }
          offset += chunk.length;
          controller.enqueue(chunk);
          if (offset >= end) {
            closeAll();
            controller.close();
          }
        }
      } catch (e) {
        closeAll();
        throw e;
      } finally { clearTimeout(timer); }
    },
    cancel: closeAll,
  }, { highWaterMark: 0 }).getReader();
}
