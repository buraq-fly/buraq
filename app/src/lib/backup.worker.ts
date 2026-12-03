// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Seals and opens link backups with the Rust crypto core, off the page's main thread: Argon2id's
// 64 MiB of work would otherwise freeze the page for a moment.
import init, { open_backup, seal_backup } from '../wasm/buraq_web';

const ready = init();
self.onmessage = async ({ data }) => {
  try {
    await ready;
    if (data.op === 'seal') {
      const sealed = seal_backup(data.plain, data.passphrase);
      self.postMessage({ ok: true, sealed }, { transfer: [sealed.buffer] });
    } else {
      self.postMessage({ ok: true, plain: open_backup(data.sealed, data.passphrase) });
    }
  } catch (error) {
    self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
