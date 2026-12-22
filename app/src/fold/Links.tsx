// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, Copy, Download, Mail, QrCode } from 'lucide-react';
import { downloadQrPng, renderQrPng, type QrMatrix } from '../lib/qr-png';
import type { Fold } from './Fold';

/** The dark squares of a code, from its drawing: every one is its own `Mx,yh1v1h-1z`. */
function cells(matrix: QrMatrix): [number, number][] {
  return [...matrix.path.matchAll(/M(\d+),(\d+)h/g)].map((m) => [Number(m[1]), Number(m[2])]);
}

/** A link short enough to read across a room. The middle is left out, so nobody copies it by hand by mistake. */
export function shortLink(url: string) {
  try {
    const { host, pathname } = new URL(url);
    const id = pathname.replace(/^\/t\//, '').replace(/\/$/, '');
    return `${host}/t/${id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id}`;
  } catch {
    return url;
  }
}

/** Shows a link's QR code in the link's own place, and saves it as a picture. */
export function useLinkCode({ url, name, encode, save, fold, off }: {
  url: string | undefined;
  name: string;
  encode: (text: string) => Promise<QrMatrix>;
  /** Saves with the system's own dialog where there is one. Without it, the browser downloads the picture. */
  save?: (name: string, png: Uint8Array) => Promise<unknown>;
  fold: RefObject<Fold | null>;
  off: boolean;
}) {
  const [made, setMade] = useState<{ url: string; matrix: QrMatrix } | null>(null);
  const [on, setOn] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const matrix = made && made.url === url ? made.matrix : null;
  const shown = on && !!matrix && !off;
  const played = useRef(false);

  useEffect(() => {
    setOn(false);
    setError('');
  }, [url]);
  useEffect(() => {
    if (!matrix || shown === played.current) return;
    played.current = shown;
    if (!off) fold.current?.code(shown, cells(matrix), matrix.size);
  }, [shown, matrix, off, fold]);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 2200);
    return () => window.clearTimeout(timer);
  }, [saved]);

  async function toggle() {
    if (shown) return setOn(false);
    if (!url) return;
    setError('');
    try {
      const matrix = made?.url === url ? made.matrix : await encode(url);
      setMade({ url, matrix });
      setOn(true);
    } catch (e) {
      const said = e && typeof e === 'object' && 'message' in e && typeof e.message === 'string' ? e.message : '';
      setError(said || 'Could not create a QR code for this transfer.');
    }
  }
  async function savePng() {
    if (!matrix) return;
    try {
      const png = await renderQrPng(matrix, name);
      if (!save) downloadQrPng(png, name);
      else if (!(await save(name || 'buraq', png))) return;
      setSaved(true);
    } catch {
      setError('Could not save the QR image.');
    }
  }
  return { matrix, shown, toggle, savePng, saved, error };
}
export type LinkCode = ReturnType<typeof useLinkCode>;

/** The link the bird left behind. Pressing it copies the whole of it, key included. */
export function BigLink({ url, ended, code, onCopy }: { url: string; ended?: boolean; code: LinkCode; onCopy: () => void }) {
  const text = shortLink(url);
  const { matrix, shown } = code;
  return (
    <div className={'big-link' + (shown ? ' shows-code' : '') + (ended ? ' is-ended' : '')} data-paper="link">
      <button
        type="button"
        data-link
        style={{ '--letters': text.length } as React.CSSProperties}
        disabled={ended}
        title={ended ? undefined : 'Copy the whole link'}
        aria-label={ended ? 'This link has ended' : 'Copy the whole link'}
        onClick={onCopy}
      >
        {text}
      </button>
      <div className="big-code" data-code aria-hidden={!shown}>
        {matrix && (
          <svg
            viewBox={`-4 -4 ${matrix.size + 8} ${matrix.size + 8}`}
            role="img"
            aria-label="QR code for the link"
            shapeRendering="crispEdges"
          >
            <path d={matrix.path} />
          </svg>
        )}
      </div>
    </div>
  );
}

/** Copy, QR and email for one link. */
export function LinkActions({ url, copied, disabled, onCopy, onCode, codeShown, email, primary = true, children }: {
  url: string | undefined;
  copied: boolean;
  disabled?: boolean;
  onCopy: () => void;
  onCode: () => void;
  /** Whether the code is on show in place of the link. Leave out where the button opens a window. */
  codeShown?: boolean;
  /** A `mailto:` address, or what opens the mail app. */
  email: { href: string; hint: string; open?: () => void };
  primary?: boolean;
  children?: React.ReactNode;
}) {
  const off = !url || disabled;
  return (
    <div className="fold-acts" data-tour={url ? 'live-share' : undefined}>
      <button type="button" className={(primary ? 'primary' : 'plain') + ' big'} disabled={off} onClick={onCopy}>
        {copied ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}
        <span key={copied ? 'copied' : 'copy'} className="swap">{copied ? 'Copied' : 'Copy link'}</span>
      </button>
      {url && (
        <>
          <button
            type="button"
            className="alt"
            disabled={disabled}
            aria-pressed={codeShown}
            aria-haspopup={codeShown === undefined ? 'dialog' : undefined}
            onClick={onCode}
          >
            <QrCode size={17} aria-hidden="true" />
            {codeShown ? 'Hide QR' : 'Show QR'}
          </button>
          {email.open ? (
            <button type="button" className="alt" disabled={disabled} title={email.hint} onClick={email.open}>
              <Mail size={17} aria-hidden="true" />
              Email
            </button>
          ) : (
            !disabled && (
              <a className="alt" href={email.href} title={email.hint}>
                <Mail size={17} aria-hidden="true" />
                Email
              </a>
            )
          )}
        </>
      )}
      {children}
    </div>
  );
}

export function SaveCode({ code }: { code: LinkCode }) {
  if (!code.shown) return null;
  return (
    <button type="button" className="alt" onClick={() => void code.savePng()}>
      {code.saved ? <Check size={17} aria-hidden="true" /> : <Download size={17} aria-hidden="true" />}
      {code.saved ? 'Saved' : 'Save image'}
    </button>
  );
}

/** The whole link, for anyone who would rather select it than press a button. */
export function WholeLink({ url }: { url: string }) {
  return (
    <label className="whole-link">
      <span>The whole link, with its key</span>
      <input readOnly value={url} aria-label="Private link" onFocus={(e) => e.target.select()} />
    </label>
  );
}
