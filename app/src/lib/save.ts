// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { hostBudget } from './host';
export interface Sink {
  write(data: Uint8Array<ArrayBuffer>): Promise<void>;
  writeFrame?(frameIndex: number, data: Uint8Array<ArrayBuffer>, digestHex: string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface SaveWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName: string;
  }) => Promise<{ createWritable(): Promise<FileSystemWritableFileStream> }>;
}

function download(href: string, filename: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
}
export async function openSink(filename: string, size: number): Promise<Sink> {
  const picker = (window as SaveWindow).showSaveFilePicker;
  if (picker) {
    const handle = await picker.call(window, { suggestedName: filename });
    return handle.createWritable();
  }
  // Small files are gathered in memory and saved in one go; larger ones stream to disk.
  if (size <= hostBudget().bufferedSaveBytes) {
    const parts: BlobPart[] = [];
    return {
      async write(data) {
        parts.push(data);
      },
      async writeFrame(frameIndex, data) {
        parts[frameIndex] = data;
      },
      async close() {
        const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
        download(url, filename);
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      },
      async abort() {
        parts.length = 0;
      },
    };
  }
  if (!navigator.serviceWorker)
    throw new Error(
      'This browser cannot stream a large file to disk. Open the link in a browser with download streaming support.',
    );
  await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await new Promise<void>((resolve, reject) => {
      function changed() {
        if (navigator.serviceWorker.controller) {
          cleanup();
          resolve();
        }
      }
      function cleanup() {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', changed);
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Reload this link to enable large downloads.'));
      }, 10000);
      navigator.serviceWorker.addEventListener('controllerchange', changed);
      changed();
    });
  }
  const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>();
  const writer = stream.writable.getWriter();
  const token = crypto.randomUUID();
  const ack = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = 'File download';
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Download streaming did not start. Reload the link and try again.')),
        15000,
      );
      ack.port1.onmessage = ({ data }) => {
        if (data === 'ready') {
          frame.src = '/_download/' + token;
          document.body.append(frame);
        } else if (data === 'started') {
          clearTimeout(timer);
          resolve();
        }
      };
      try {
        navigator.serviceWorker.controller!.postMessage(
          { token, filename, size, stream: stream.readable },
          [stream.readable, ack.port2],
        );
      } catch {
        clearTimeout(timer);
        reject(
          new Error('Open this large download in a browser that supports streaming files to disk.'),
        );
      }
    });
  } catch (e) {
    frame.remove();
    void writer.abort().catch(() => {});
    ack.port1.close();
    throw e;
  }
  const ping = setInterval(() => ack.port1.postMessage('ping'), 15000);
  const release = () => {
    clearInterval(ping);
    ack.port1.close();
    frame.remove();
  };
  // The browser can act on Content-Length. Hold back the last chunk so it
  // cannot see a complete attachment before the authenticated stream finishes.
  let tail: Uint8Array<ArrayBuffer> | undefined;
  return {
    async write(bytes) {
      if (!bytes.byteLength) return;
      if (tail) await writer.write(tail);
      tail = bytes;
    },
    async close() {
      try {
        if (tail) await writer.write(tail);
        tail = undefined;
        await writer.close();
      } finally {
        release();
      }
    },
    async abort() {
      try {
        tail = undefined;
        await writer.abort();
      } finally {
        release();
      }
    },
  };
}
