// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { UserRoundX } from 'lucide-react';
import { ApiClientError, deleteAccount, type AccountProfile } from '../lib/api';
import { mapWebAuthnError } from '../lib/webauthn';
import { upgradePath } from '../lib/billing';
import { follow } from '../lib/navigation';

export function DeleteAccountDialog({ profile, onDismiss, onDeleted }: {
  profile: AccountProfile;
  onDismiss: () => void;
  onDeleted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const working = useRef(false);
  const [typed, setTyped] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState(''),
    [subscribed, setSubscribed] = useState(false);
  const matches = typed.trim().toLowerCase() === profile.username.toLowerCase();

  useLayoutEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!matches || working.current) return;
    working.current = true;
    setPending(true);
    setError('');
    try {
      await deleteAccount();
      dialog.current?.close();
      onDeleted();
    } catch (e) {
      // The server refuses while a subscription or payment is still open.
      if (e instanceof ApiClientError && e.status === 409) setSubscribed(true);
      else if (e instanceof DOMException) setError(mapWebAuthnError(e).message);
      else setError(e instanceof Error ? e.message : 'Try again in a moment.');
      working.current = false;
      setPending(false);
    }
  }

  return (
    <dialog
      className="app-dialog close-link-dialog"
      ref={dialog}
      closedby={pending ? 'none' : undefined}
      aria-labelledby="delete-account-title"
      aria-describedby="delete-account-detail"
      onClose={onDismiss}
      onCancel={(event) => {
        if (working.current) event.preventDefault();
      }}
    >
      <span className="dialog-symbol is-error" aria-hidden="true"><UserRoundX size={20} /></span>
      <h2 id="delete-account-title">Delete your account?</h2>
      {subscribed ? (
        <>
          <p id="delete-account-detail" className="dialog-detail">
            Cancel your subscription in the billing portal first. Once the subscription has ended you can delete
            the account here.
          </p>
          <div className="close-link-actions">
            <button className="plain" onClick={() => dialog.current?.close()}>
              Keep account
            </button>
            <a
              className="primary"
              href={upgradePath}
              onClick={(event) => {
                follow(event, upgradePath);
                if (event.defaultPrevented) dialog.current?.close();
              }}
            >
              Go to billing
            </a>
          </div>
        </>
      ) : (
        <form onSubmit={(event) => void confirm(event)}>
          <p id="delete-account-detail" className="dialog-detail">
            Your open links close and their files are deleted. Your passkeys and sessions are
            removed. This can’t be undone.
          </p>
          <label className="dialog-field" htmlFor="delete-account-name">
            Type <strong>{profile.username}</strong> to confirm
            <input
              id="delete-account-name"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={typed}
              disabled={pending}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          {error && <p className="error" role="alert">Couldn’t delete the account. {error}</p>}
          <div className="close-link-actions">
            <button type="button" className="plain" disabled={pending} onClick={() => dialog.current?.close()}>
              Keep account
            </button>
            <button className="primary close-link-confirm" disabled={!matches || pending}>
              {pending ? 'Confirming…' : 'Delete account'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
