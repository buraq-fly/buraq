// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Share, X } from 'lucide-react';
import { promptInstall, reloadForUpdate, usePwa } from '../lib/pwa';
import '../styles/pwa.css';

/** Footer link, shown only where the browser can install Buraq as an app. */
export function InstallAppLink() {
  const { installKind } = usePwa();
  const [iosGuide, setIosGuide] = useState(false);

  if (!installKind) return null;

  return (
    <>
      <button
        type="button"
        className="install-link"
        onClick={() => {
          if (installKind === 'ios') setIosGuide(true);
          else void promptInstall();
        }}
      >
        Install app
      </button>
      {iosGuide && <IosInstallDialog onDismiss={() => setIosGuide(false)} />}
    </>
  );
}

/** Calm, non-blocking notices: offline, and a page older than the current version. */
export function PwaToasts({ busy }: { busy?: boolean }) {
  const { online, updateReady } = usePwa();
  const [dismissed, setDismissed] = useState(false);

  // A reload would cut a running transfer off, so the notice waits for it.
  const showUpdate = online && updateReady && !dismissed && !busy;

  if (online && !showUpdate) return null;

  return createPortal(
    <div className="pwa-stack" aria-live="polite">
      {!online && (
        <div className="pwa-toast" role="status">
          <p>
            <strong>You’re offline.</strong> Transfers saved here and their QR codes still work.
          </p>
        </div>
      )}
      {showUpdate && (
        <div className="pwa-toast" role="status">
          <p>
            <strong>There’s a newer Buraq.</strong> Reload when it suits you.
          </p>
          <button type="button" className="pwa-toast-action" onClick={reloadForUpdate}>
            Reload
          </button>
          <button type="button" className="pwa-toast-close" aria-label="Not now" onClick={() => setDismissed(true)}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

function IosInstallDialog({ onDismiss }: { onDismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    closeButton.current?.focus();
  }, []);

  return createPortal(
    <dialog
      ref={dialog}
      className="app-dialog pwa-ios-dialog"
      aria-labelledby="pwa-ios-title"
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current?.close();
      }}
      onClose={onDismiss}
    >
      <div className="pwa-ios-head">
        <h2 id="pwa-ios-title">Install Buraq</h2>
        <button
          ref={closeButton}
          type="button"
          className="qr-close"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <p className="dialog-detail">
        Buraq opens full screen from your Home Screen, and your saved links work offline.
      </p>
      <ol className="pwa-ios-steps">
        <li>
          Tap <strong>Share</strong> <Share size={15} aria-hidden="true" /> in Safari’s toolbar.
        </li>
        <li>
          Choose <strong>Add to Home Screen</strong>, then <strong>Add</strong>.
        </li>
      </ol>
      <div className="close-link-actions">
        <button type="button" className="primary" onClick={() => dialog.current?.close()}>
          Done
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
