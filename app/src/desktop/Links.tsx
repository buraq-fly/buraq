// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, Link2Off, LockKeyhole, Play, QrCode, RotateCw, X } from 'lucide-react';
import { desktop, on, problem, size, type LinkList, type LinkRow, type Problem } from './api';
import { ProblemNote } from './SendPane';
import { ViewLoading } from '../components/ViewLoading';

/** The desktop app’s saved links. */
export function LinksSheet({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [list, setList] = useState<LinkList | null>(null);
  const [loading, setLoading] = useState(true);
  const [closing, setClosing] = useState<string | null>(null);
  const [resuming, setResuming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [qr, setQr] = useState<{ id: string; size: number; path: string } | null>(null);
  const [issue, setIssue] = useState<Problem | null>(null);
  const [passAction, setPassAction] = useState<'enable' | 'disable' | 'unlock' | null>(null);
  const passBusy = useRef(false);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const rows = list?.rows;

  const load = useCallback(async () => {
    const next = ++request.current;
    setLoading(true);
    try {
      const found = await desktop.links();
      if (request.current === next) {
        setList(found);
        if (found.locked) setQr(null);
        onChanged();
      }
    } catch (error) {
      if (request.current === next) setIssue(problem(error));
    } finally {
      if (request.current === next) setLoading(false);
    }
  }, [onChanged]);

  const dismiss = useCallback(() => {
    if (!passBusy.current) onClose();
  }, [onClose]);

  useEffect(() => {
    void load();
    dialog.current?.focus();
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && dismiss();
    const refresh = () => void load();
    const subscription = on.linksChanged(refresh);
    window.addEventListener('keydown', escape);
    window.addEventListener('focus', refresh);
    return () => {
      request.current++;
      void desktop.hideSavedLinks().catch(() => {});
      void subscription.then((stop) => stop());
      window.removeEventListener('keydown', escape);
      window.removeEventListener('focus', refresh);
    };
  }, [load, dismiss]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2200);
    return () => clearTimeout(timer);
  }, [copied]);

  async function close(row: LinkRow) {
    setClosing(row.id);
    setIssue(null);
    try {
      await desktop.closeLink(row.id);
      setList((current) => current && { ...current, rows: current.rows.filter((other) => other.id !== row.id) });
      setConfirming(null);
      onChanged();
    } catch (error) {
      setIssue(problem(error));
    } finally {
      setClosing(null);
    }
  }

  async function resumeRow(row: LinkRow) {
    setResuming(row.id);
    setIssue(null);
    try {
      await desktop.resumeUpload(row.id);
    } catch (error) {
      setIssue(problem(error));
    } finally {
      setResuming(null);
    }
  }

  async function changeProtection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passBusy.current || !passAction) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const pass = String(fields.get('passphrase') ?? '');
    if (passAction === 'enable' && pass !== fields.get('confirmation')) {
      setIssue(problem('The two passphrases don’t match.'));
      return;
    }
    form.reset();
    passBusy.current = true;
    setSaving(true);
    setIssue(null);
    try {
      if (passAction === 'unlock') await desktop.unlockSavedLinks(pass);
      if (passAction === 'enable') await desktop.setSavedLinksPassphrase(null, pass);
      if (passAction === 'disable') await desktop.setSavedLinksPassphrase(pass, null);
      setPassAction(null);
      setQr(null);
      await load();
    } catch (error) {
      setIssue(problem(error));
      form.querySelector('input')?.focus();
    } finally {
      passBusy.current = false;
      setSaving(false);
    }
  }

  async function lockNow() {
    if (passBusy.current) return;
    passBusy.current = true;
    request.current++;
    setQr(null);
    setList((current) => current && {
      ...current, locked: true, rows: current.rows.map((row) => ({ ...row, link: null })),
    });
    try {
      await desktop.hideSavedLinks();
      await load();
    } catch (error) {
      setIssue(problem(error));
    } finally {
      passBusy.current = false;
    }
  }

  return (
    <div className="d-sheet-backdrop" onClick={(event) => event.target === event.currentTarget && dismiss()}>
      <div className="d-sheet d-links" role="dialog" aria-labelledby="links-title" aria-modal="true" tabIndex={-1} ref={dialog}>
        <header>
          <h2 id="links-title">Your links</h2>
          <button type="button" className="d-icon" aria-label="Refresh" disabled={loading} onClick={load}>
            <RotateCw size={16} className={loading ? 'd-spin' : undefined} />
          </button>
          <button type="button" className="d-icon" aria-label="Close" onClick={dismiss}>
            <X size={18} />
          </button>
        </header>
        {list?.locked && (
          <p className="d-fine"><LockKeyhole size={14} aria-hidden="true" /> Saved links are locked. Unlock to copy a link or show its QR code.</p>
        )}
        {!rows ? (
          loading && <ViewLoading label="Checking your links…" compact />
        ) : rows.length === 0 ? (
          <p className="d-empty">
            No open links. Links you send from this app appear here until they end.
          </p>
        ) : (
          <ul>
            {rows.map((row) => (
              <li key={row.id}>
                <div className="d-link-row">
                  <div>
                    <strong data-selectable>{row.name || 'Transfer'}</strong>
                    <span>
                      {size(row.size)}
                      {describe(row)}
                    </span>
                  </div>
                  {row.resumable && (
                    <button
                      type="button"
                      className="d-icon"
                      disabled={resuming === row.id}
                      aria-label={`Resume uploading ${row.name}`}
                      title="Resume upload"
                      onClick={() => void resumeRow(row)}
                    >
                      <Play size={16} />
                    </button>
                  )}
                  {row.link && (
                    <>
                      <button
                        type="button"
                        className="d-icon"
                        aria-label={copied === row.id ? 'Copied' : `Copy the link to ${row.name}`}
                        title="Copy the link"
                        onClick={() => void desktop.copy(row.link!).then(() => setCopied(row.id))}
                      >
                        {copied === row.id ? <Check size={16} /> : <Copy size={16} />}
                      </button>
                      <button
                        type="button"
                        className="d-icon"
                        aria-label={`QR code for ${row.name}`}
                        aria-pressed={qr?.id === row.id}
                        title="QR code for a phone"
                        onClick={() =>
                          qr?.id === row.id
                            ? setQr(null)
                            : void desktop.qr(row.link!).then((code) => setQr({ id: row.id, ...code }))
                        }
                      >
                        <QrCode size={16} />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="d-icon"
                    aria-label={`Close the link to ${row.name}`}
                    title="Close the link"
                    onClick={() => setConfirming(confirming === row.id ? null : row.id)}
                  >
                    <Link2Off size={16} />
                  </button>
                </div>
                {qr?.id === row.id && (
                  <figure className="d-qr">
                    <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} role="img" aria-label="QR code of the link">
                      <rect x="-2" y="-2" width={qr.size + 4} height={qr.size + 4} fill="#fff" />
                      <path d={qr.path} fill="#1d1420" />
                    </svg>
                    <figcaption>Scan to open the link on your phone.</figcaption>
                  </figure>
                )}
                {confirming === row.id && (
                  <div className="d-confirm" role="alert">
                    <span>Close this link? Its files are deleted and downloads in progress stop.</span>
                    <div className="d-actions">
                      <button
                        type="button"
                        className="d-danger"
                        disabled={closing === row.id}
                        onClick={() => void close(row)}
                      >
                        {closing === row.id ? 'Closing…' : 'Close link'}
                      </button>
                      <button type="button" className="d-text-button" onClick={() => setConfirming(null)}>
                        Keep it
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {list?.storageIssue && <ProblemNote problem={problem(list.storageIssue)} />}
        {list && !list.storageIssue && (
          <section className="d-links-protection" aria-label="Saved links protection">
            {passAction ? (
              <form key={passAction} className="d-links-passphrase" onSubmit={(event) => void changeProtection(event)}>
                <label>
                  {passAction === 'enable' ? 'New saved-links passphrase' : 'Saved-links passphrase'}
                  <input
                    type="password"
                    name="passphrase"
                    autoComplete={passAction === 'enable' ? 'new-password' : 'current-password'}
                    required
                    disabled={saving}
                    autoFocus
                  />
                </label>
                {passAction === 'enable' && (
                  <>
                    <label>
                      Confirm passphrase
                      <input type="password" name="confirmation" autoComplete="new-password" required disabled={saving} />
                    </label>
                    <p className="d-fine">This locks saved links in both apps. Keep the passphrase somewhere safe. Buraq can’t recover it.</p>
                  </>
                )}
                <div className="d-actions">
                  <button type="submit" className="d-primary" disabled={saving}>
                    {saving ? 'Please wait…' : passAction === 'enable' ? 'Turn on lock' : passAction === 'disable' ? 'Turn off lock' : 'Unlock links'}
                  </button>
                  <button type="button" className="d-text-button" disabled={saving} onClick={() => { setPassAction(null); setIssue(null); }}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="d-actions">
                <button type="button" className="d-text-button" onClick={() => {
                  setIssue(null);
                  if (list.protected && !list.locked) void lockNow();
                  else setPassAction(list.locked ? 'unlock' : 'enable');
                }}>
                  {list.locked ? 'Unlock saved links' : list.protected ? 'Lock now' : 'Lock saved links with a passphrase'}
                </button>
                {list.protected && (
                  <button type="button" className="d-text-button" onClick={() => { setPassAction('disable'); setIssue(null); }}>
                    Turn off lock
                  </button>
                )}
              </div>
            )}
          </section>
        )}
        {issue && <ProblemNote problem={issue} />}
      </div>
    </div>
  );
}

function describe(row: LinkRow): string {
  switch (row.state) {
    case 'uploading':
      return ' · still uploading';
    case 'failed':
      return ' · upload stopped';
    case 'unknown':
      return ' · could not check';
  }
  const parts: string[] = [];
  if (row.downloads !== null && row.maxDownloads !== null) {
    parts.push(`${row.downloads} of ${row.maxDownloads} downloads`);
  }
  if (row.expires) parts.push(ends(row.expires));
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

/** "ends in 3 h", from seconds since 1970. */
function ends(expires: number): string {
  const minutes = Math.round((expires * 1000 - Date.now()) / 60000);
  if (minutes <= 0) return 'ending now';
  if (minutes < 60) return `ends in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `ends in ${hours} h`;
  return `ends in ${Math.round(hours / 24)} days`;
}
