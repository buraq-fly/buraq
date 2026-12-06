// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PlusSquare, RefreshCw, Share, Smartphone, WifiOff, X } from 'lucide-react';
import { applyPwaUpdate, promptInstall, usePwa } from '../lib/pwa';
import '../styles/pwa.css';

/** Subtle header button shown only when Buraq can be installed as an app. */
export function InstallAppButton() {
  const { installKind } = usePwa();
  const [iosGuide, setIosGuide] = useState(false);

  if (!installKind) return null;

  return (
    <>
      <button
        type="button"
        className="install-button"
        aria-label="Install Buraq app"
        title="Install Buraq on this device"
        onClick={() => {
          if (installKind === 'ios') setIosGuide(true);
          else void promptInstall();
        }}
      >
        <Smartphone size={16} aria-hidden="true" />
        <span>Install</span>
      </button>
      {iosGuide && <IosInstallDialog onDismiss={() => setIosGuide(false)} />}
    </>
  );
}

/** Calm, non-blocking offline status and update-ready notifications. */
export function PwaToasts({ busy }: { busy?: boolean }) {
  const { online, updateReady } = usePwa();
  const [dismissedUpdate, setDismissedUpdate] = useState(false);
  const [deferredNotice, setDeferredNotice] = useState(false);

  const showOffline = !online;
  const showUpdate = updateReady && !dismissedUpdate;

  if (!showOffline && !showUpdate) return null;

  async function reloadNow() {
    if (busy) {
      setDeferredNotice(true);
      return;
    }
    const result = await applyPwaUpdate();
    if (result === 'busy') setDeferredNotice(true);
  }

  return createPortal(
    <div className="pwa-stack" aria-live="polite">
      {showOffline && (
        <div className="pwa-toast" role="status">
          <span className="pwa-toast-icon" aria-hidden="true">
            <WifiOff size={16} />
          </span>
          <div className="pwa-toast-copy">
            <strong>You’re offline</strong>
            <span>Active transfers saved here and their QR codes still work.</span>
          </div>
        </div>
      )}
      {showUpdate && (
        <div className="pwa-toast" role="status">
          <span className="pwa-toast-icon" aria-hidden="true">
            <RefreshCw size={16} />
          </span>
          <div className="pwa-toast-copy">
            <strong>New version of Buraq ready</strong>
            <span>
              {deferredNotice
                ? 'Finish your current transfer first, then reload to update.'
                : 'Reload to switch to the latest release.'}
            </span>
          </div>
          <button type="button" className="pwa-toast-action" onClick={() => void reloadNow()}>
            Reload
          </button>
          <button
            type="button"
            className="pwa-toast-close"
            aria-label="Dismiss update notice"
            onClick={() => setDismissedUpdate(true)}
          >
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
        Add Buraq to your Home Screen for full-screen transfers, offline access to saved links, and instant launching.
      </p>
      <ol className="pwa-ios-steps">
        <li>
          <span aria-hidden="true">
            <Share size={15} />
          </span>
          <div>
            Tap the <strong>Share</strong> button in Safari’s toolbar.
          </div>
        </li>
        <li>
          <span aria-hidden="true">
            <PlusSquare size={15} />
          </span>
          <div>
            Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.
          </div>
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
