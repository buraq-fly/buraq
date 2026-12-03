// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Flag } from 'lucide-react';
import { ApiClientError } from '../lib/api';
import { LINK_NOT_FOUND, report, type ReportReason } from '../lib/transfers';

const REASONS: [ReportReason, string][] = [
  ['abuse', 'Child sexual abuse or other illegal content'],
  ['malware', 'Malware or phishing'],
  ['copyright', 'Someone else’s copyrighted work'],
  ['other', 'Something else'],
];

/**
 * Reporting a link. Buraq can’t see what a link holds, so the reporter may choose to include its
 * key, and passphrase, for staff to check. Both stay unticked until they decide.
 */
export function ReportDialog({ id, linkKey, passphrase, needsPassphrase, onDismiss }: {
  id: string;
  linkKey: string;
  passphrase?: string;
  needsPassphrase: boolean;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [note, setNote] = useState('');
  const [withKey, setWithKey] = useState(false);
  const [withPass, setWithPass] = useState(false);
  const [state, setState] = useState<'form' | 'sending' | 'sent'>('form');
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    title.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (state === 'sent') done.current?.focus();
  }, [state]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!reason || state !== 'form') return;
    setState('sending');
    setError('');
    try {
      await report(id, {
        reason,
        note: note.trim(),
        key: withKey ? linkKey : undefined,
        passphrase: withKey && withPass && passphrase ? passphrase : undefined,
      });
      setState('sent');
    } catch (e) {
      setState('form');
      setError(
        e instanceof ApiClientError && e.status === 429
          ? 'Too many reports from your network just now. Try again later.'
          : e instanceof ApiClientError && e.status === 404
            ? LINK_NOT_FOUND
            : e instanceof Error
              ? e.message
              : 'Couldn’t send the report. Try again.',
      );
    }
  }

  return (
    <dialog
      className="app-dialog close-link-dialog report-dialog"
      ref={dialog}
      aria-labelledby="report-title"
      onClose={onDismiss}
      onCancel={(event) => {
        if (state === 'sending') event.preventDefault();
      }}
    >
      {state === 'sent' ? (
        <>
          <h2 id="report-title">Thanks for telling us</h2>
          <p className="dialog-detail">
            {withKey && (!needsPassphrase || withPass)
              ? 'We’ll check what this link holds and close it if it breaks our rules.'
              : needsPassphrase
                ? 'We received your report. We need the link key and the transfer passphrase to check what was sent.'
                : 'We received your report. We need the link key to check what was sent.'}
          </p>
          <div className="close-link-actions">
            <button className="primary" ref={done} onClick={() => dialog.current?.close()}>
              Done
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={(event) => void send(event)}>
          <h2 id="report-title" tabIndex={-1} ref={title}>
            <Flag size={19} aria-hidden="true" /> Report this transfer
          </h2>
          <div className="report-body">
            <fieldset className="report-reasons">
              <legend>Why are you reporting this transfer?</legend>
              {REASONS.map(([value, label]) => (
                <label key={value} className="report-choice">
                  <input
                    type="radio"
                    name="reason"
                    required
                    disabled={state === 'sending'}
                    value={value}
                    checked={reason === value}
                    onChange={() => setReason(value)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </fieldset>
            <label className="dialog-field">
              Anything we should know? <small>Optional</small>
              <textarea
                rows={2}
                maxLength={1000}
                disabled={state === 'sending'}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            <div className="report-consent">
              <label className="report-choice">
                <input
                  type="checkbox"
                  aria-describedby="report-key-detail"
                  disabled={state === 'sending'}
                  checked={withKey}
                  onChange={(e) => {
                    setWithKey(e.target.checked);
                    if (!e.target.checked) setWithPass(false);
                  }}
                />
                <span>Include the link key</span>
              </label>
              <p className="dialog-detail" id="report-key-detail">
                The key lets Buraq staff see what was sent. It’s deleted when the report is reviewed or the link ends.
              </p>
              {needsPassphrase && withKey && !passphrase && (
                <p className="dialog-detail">Unlock the transfer first if you also want to share its passphrase.</p>
              )}
              {passphrase && withKey && (
                <label className="report-choice">
                  <input
                    type="checkbox"
                    disabled={state === 'sending'}
                    checked={withPass}
                    onChange={(e) => setWithPass(e.target.checked)}
                  />
                  <span>Include the transfer passphrase too</span>
                </label>
              )}
            </div>
            {error && <p className="error" role="alert">{error}</p>}
          </div>
          <div className="close-link-actions">
            <button
              type="button"
              className="plain"
              disabled={state === 'sending'}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" className="primary" disabled={!reason || state === 'sending'}>
              {state === 'sending' ? 'Sending…' : 'Send report'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
