// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Each CryptoStream owns one Web Worker. Calls on the same worker serialize through a
// promise queue so concurrent disk writes or frame operations never collide, while
// multiple CryptoStream instances decrypt frames across CPU cores in parallel.
export class CryptoStream {
  private worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), { type: 'module' });
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private rejectCurrent?: (error: Error) => void;

  call<T>(
    op: string,
    args: Record<string, unknown> = {},
    transfer: Transferable[] = [],
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.closed) throw new DOMException('Transfer stopped.', 'AbortError');
      return new Promise<T>((resolve, reject) => {
        this.rejectCurrent = reject;
        this.worker.onmessage = ({ data }) => {
          this.rejectCurrent = undefined;
          if (data.error) reject(new Error(data.error));
          else resolve(data.result as T);
        };
        this.worker.onerror = () => {
          this.rejectCurrent = undefined;
          reject(new Error('Could not load the encryption engine. Refresh and try again.'));
        };
        this.worker.postMessage({ op, ...args }, transfer);
      });
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    this.rejectCurrent?.(new DOMException('Transfer stopped.', 'AbortError'));
    this.rejectCurrent = undefined;
  }
}
