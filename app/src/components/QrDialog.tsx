// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Clock3, Copy, Download, Link2, LockKeyhole, X } from 'lucide-react';
import { Lanternwing } from './Lanternwing';
import { downloadQrPng, renderQrPng, type QrMatrix } from '../lib/qr-png';
import '../styles/qr.css';

export interface QrDialogProps {
  /** The full private link (including the key fragment), or a 6-word nearby code when kind === 'nearby'. */
  link: string;
  /** Whether this pass encodes a cloud link or a local-network nearby code. */
  kind?: 'link' | 'nearby';
  /** Optional display name of the transfer. */
  name?: string;
  /** True when the recipient must also enter a passphrase. */
  locked?: boolean;
  /** Optional concise expiry summary, e.g. "2h left" or "Expires Dec 8, 6:00 PM". */
  expiresLabel?: string;
  /** Produces the QR matrix (Rust IPC on desktop, Rust WASM on web). */
  encode: (text: string) => Promise<QrMatrix>;
  /** Copies the link or code to the clipboard. */
  onCopy: (text: string) => Promise<unknown>;
  /** Optional native PNG saver (desktop). Falls back to browser download when omitted. */
  onSavePng?: (name: string, bytes: Uint8Array) => Promise<boolean>;
  onDismiss: () => void;
}

function previewLink(link: string, kind: 'link' | 'nearby'): string {
  if (kind === 'nearby') return link;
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
  kind = 'link',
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
  const [encoded, setEncoded] = useState<{ text: string; matrix: QrMatrix } | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  const matrix = encoded?.text === link ? encoded.matrix : null;

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    closeButton.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    setEncoded(null);
    setError('');
    setCopied(false);
    setSaved(false);
    void encode(link).then(
      (result) => {
        if (active) setEncoded({ text: link, matrix: result });
      },
      (err) => {
        if (!active) return;
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Could not create a QR code for this transfer.';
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
    if (!matrix) return;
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

  const isNearby = kind === 'nearby';
  const displayName = name?.trim() || (isNearby ? 'Nearby transfer' : 'Private link');
  const shortLink = previewLink(link, kind);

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
            <span className="qr-eyebrow">{isNearby ? 'Nearby pass · Same Wi-Fi' : 'Link pass · Needs internet'}</span>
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

        {(locked || expiresLabel || isNearby) && (
          <div className="qr-pills">
            {isNearby && (
              <span className="qr-pill">
                Same Wi-Fi, no internet needed
              </span>
            )}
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
            {isNearby
              ? 'Scan this code inside the Buraq app on a phone on the same Wi-Fi. Nothing uses the internet.'
              : locked
                ? 'Point your phone’s camera here to open over the internet, then share the passphrase separately.'
                : 'Point your phone’s camera here to open this private link over the internet.'}
          </p>

          <button
            type="button"
            className="qr-link-chip"
            disabled={!matrix}
            title={isNearby ? 'Copy the nearby code' : 'Copy the full private link'}
            onClick={() => void handleCopy()}
          >
            <Link2 size={14} aria-hidden="true" />
            <span>{shortLink}</span>
            {!isNearby && <LockKeyhole size={13} aria-hidden="true" />}
          </button>

          <div className="qr-actions">
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              disabled={!matrix}
              onClick={() => void handleCopy()}
            >
              {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
              {copied ? (isNearby ? 'Code copied' : 'Link copied') : (isNearby ? 'Copy code' : 'Copy link')}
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
