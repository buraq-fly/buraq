// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Clock3, Copy, Download, Link2, LockKeyhole, X } from 'lucide-react';
import { Lanternwing } from './Lanternwing';
import { downloadQrPng, renderQrPng, type QrMatrix } from '../lib/qr-png';
import '../styles/qr.css';

export interface QrDialogProps {
  /** The full private link (including the key fragment). */
  link: string;
  /** Optional display name of the transfer. */
  name?: string;
  /** True when the recipient must also enter a passphrase. */
  locked?: boolean;
  /** Optional concise expiry summary, e.g. "2h left" or "Expires Dec 8, 6:00 PM". */
  expiresLabel?: string;
  /** Produces the QR matrix (Rust IPC on desktop, Rust WASM on web). */
  encode: (text: string) => Promise<QrMatrix>;
  /** Copies the link to the clipboard. */
  onCopy: (text: string) => Promise<unknown>;
  /** Optional native PNG saver (desktop). Falls back to browser download when omitted. */
  onSavePng?: (name: string, bytes: Uint8Array) => Promise<boolean>;
  onDismiss: () => void;
}

function previewLink(link: string): string {
  try {
    const parsed = new URL(link);
    const id = parsed.pathname.replace(/^\/t\//, '');
    const shortId = id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-3)}` : id;
    return `${parsed.host}/t/${shortId}`;
  } catch {
    return link.length > 34 ? link.slice(0, 33) + '…' : link;
  }
}

export function QrDialog({
  link,
  name,
  locked,
  expiresLabel,
  encode,
  onCopy,
  onSavePng,
  onDismiss,
}: QrDialogProps) {
  const titleId = useId();
  const descId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [matrix, setMatrix] = useState<QrMatrix | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    closeButton.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    setMatrix(null);
    setError('');
    void encode(link).then(
      (result) => {
        if (active) setMatrix(result);
      },
      (err) => {
        if (!active) return;
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Could not create a QR code for this link.';
        setError(msg);
      },
    );
    return () => {
      active = false;
    };
  }, [link, encode]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2200);
    return () => window.clearTimeout(timer);
  }, [saved]);

  async function handleCopy() {
    try {
      await onCopy(link);
      setCopied(true);
    } catch {
      /* Caller handles clipboard fallback if needed. */
    }
  }

  async function handleSavePng() {
    if (!matrix || saving) return;
    setSaving(true);
    try {
      const bytes = await renderQrPng(matrix, name);
      if (onSavePng) {
        const ok = await onSavePng(name || 'buraq', bytes);
        if (ok) setSaved(true);
      } else {
        downloadQrPng(bytes, name);
        setSaved(true);
      }
    } catch {
      setError('Could not save the QR image.');
    } finally {
      setSaving(false);
    }
  }

  const displayName = name?.trim() || 'Private link';
  const shortLink = previewLink(link);

  return createPortal(
    <dialog
      ref={dialog}
      className="qr-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onClick={(event) => {
        if (event.target === dialog.current) dialog.current?.close();
      }}
      onClose={onDismiss}
    >
      <div className="qr-card">
        <header className="qr-head">
          <div className="qr-emblem" aria-hidden="true">
            <Lanternwing mode="idle" withGlow={false} />
          </div>
          <div className="qr-titles">
            <span className="qr-eyebrow">Scan pass</span>
            <h2 id={titleId} className="qr-title" title={displayName}>
              {displayName}
            </h2>
          </div>
          <button
            ref={closeButton}
            type="button"
            className="qr-close"
            aria-label="Close QR code"
            onClick={() => dialog.current?.close()}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {(locked || expiresLabel) && (
          <div className="qr-pills">
            {locked && (
              <span className="qr-pill is-locked">
                <LockKeyhole size={12} aria-hidden="true" />
                Passphrase required
              </span>
            )}
            {expiresLabel && (
              <span className="qr-pill">
                <Clock3 size={12} aria-hidden="true" />
                {expiresLabel}
              </span>
            )}
          </div>
        )}

        <div className="qr-stage">
          <div className="qr-frame">
            <span className="qr-corner tl" aria-hidden="true" />
            <span className="qr-corner tr" aria-hidden="true" />
            <span className="qr-corner bl" aria-hidden="true" />
            <span className="qr-corner br" aria-hidden="true" />
            <div className="qr-plate">
              {error ? (
                <p className="qr-error" role="alert">
                  {error}
                </p>
              ) : matrix ? (
                <svg
                  className="qr-svg"
                  viewBox={`-4 -4 ${matrix.size + 8} ${matrix.size + 8}`}
                  role="img"
                  aria-label={`QR code for ${displayName}`}
                >
                  <rect x="-4" y="-4" width={matrix.size + 8} height={matrix.size + 8} fill="#ffffff" />
                  <path d={matrix.path} fill="#241428" />
                </svg>
              ) : (
                <div className="qr-skeleton" aria-label="Generating QR code" />
              )}
            </div>
          </div>
        </div>

        <div className="qr-tear" aria-hidden="true">
          <i />
          <span />
          <i />
        </div>

        <div className="qr-stub">
          <p id={descId} className="qr-caption">
            {locked
              ? 'Point your phone’s camera here, then share the passphrase separately.'
              : 'Point your phone’s camera here to open this private link.'}
          </p>

          <button
            type="button"
            className="qr-link-chip"
            title="Copy the full private link"
            onClick={() => void handleCopy()}
          >
            <Link2 size={14} aria-hidden="true" />
            <span>{shortLink}</span>
            <LockKeyhole size={13} aria-hidden="true" />
          </button>

          <div className="qr-actions">
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              {copied ? 'Link copied' : 'Copy link'}
            </button>
            <button
              type="button"
              className="qr-btn qr-btn-secondary"
              disabled={!matrix || saving}
              onClick={() => void handleSavePng()}
            >
              {saved ? <Check size={16} aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
              {saved ? 'Saved' : 'Save PNG'}
            </button>
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
