// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { follow } from '../lib/navigation';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, Download, Fingerprint, Inbox, KeyRound, Plus } from 'lucide-react';
import {
  ApiClientError,
  beginPasskeyAddition,
  createRecoveryCode,
  deletePasskey,
  verifyRegister,
  type AccountProfile,
} from '../lib/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { passkeysQuery } from '../lib/query/web';
import { createPasskeyCredential, mapWebAuthnError } from '../lib/webauthn';
import { ViewLoading } from './ViewLoading';

/** Set when an account is created, so its first visit here offers a recovery code. */
export const RECOVERY_PROMPT = 'buraq.recovery.prompt';

const reason = (e: unknown) =>
  e instanceof ApiClientError
    ? e.message
    : e instanceof DOMException
      ? mapWebAuthnError(e).message
      : 'Something went wrong. Please try again.';

function RecoveryDialog({ handle, replacing, onClose, onCreated }: {
  handle: string;
  replacing: boolean;
  onClose: () => void;
  onCreated: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState(''),
    [busy, setBusy] = useState(false),
    [kept, setKept] = useState(false),
    [copied, setCopied] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  async function create() {
    setBusy(true);
    setError('');
    try {
      setCode((await createRecoveryCode()).code);
      onCreated();
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  function save() {
    const text = `Buraq recovery code\n\nHandle: ${handle}\nCode: ${code}\n\nUse it once at ${location.origin}/account/recover if you lose your passkeys.\nKeep it private. Anyone with it can open your account.\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `buraq-recovery-${handle}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  return (
    <dialog
      className="app-dialog close-link-dialog recovery-dialog"
      ref={dialog}
      closedby={code || busy ? 'none' : undefined}
      aria-labelledby="recovery-title"
      onClose={onClose}
      onCancel={(e) => {
        if (busy || (code && !kept)) e.preventDefault();
      }}
    >
      <h2 id="recovery-title">{code ? 'Save it somewhere safe' : 'Make a recovery code?'}</h2>
      {code ? (
        <>
          <p className="dialog-detail">Shown once. It works one time, with your handle {handle}.</p>
          <code className="recovery-code" tabIndex={0}>{code}</code>
          <div className="recovery-actions">
            <button
              type="button"
              className="plain"
              onClick={() =>
                void navigator.clipboard
                  .writeText(code)
                  .then(() => setCopied(true))
                  .catch(() => setError('Select the code to copy it.'))
              }
            >
              <Copy size={16} aria-hidden="true" />
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button type="button" className="plain" onClick={save}>
              <Download size={16} aria-hidden="true" />
              Download
            </button>
          </div>
          <label className="recovery-kept">
            <input type="checkbox" checked={kept} onChange={(e) => setKept(e.target.checked)} />
            I’ve saved my recovery code
          </label>
        </>
      ) : (
        <p className="dialog-detail">
          {replacing
            ? 'A new code replaces the one you have.'
            : 'It’s your way back in if you lose your passkeys. With no email, nobody can reset it for you.'}
        </p>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="close-link-actions">
        {code ? (
          <button type="button" className="primary" disabled={!kept} onClick={() => dialog.current?.close()}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="plain" disabled={busy} onClick={() => dialog.current?.close()}>
              Not now
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void create()}>
              {busy ? 'Making…' : replacing ? 'Make a new one' : 'Make one'}
            </button>
          </>
        )}
      </div>
    </dialog>
  );
}

export function AccountSecurity({ profile, onChange }: {
  profile: AccountProfile;
  onChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const passkeys = useQuery(passkeysQuery(profile.account_id));
  const keys = passkeys.data ?? null;
  const [confirming, setConfirming] = useState(''),
    [recovery, setRecovery] = useState(false);
  const change = useMutation({
    mutationFn: ({ task }: { label: string; task: () => Promise<unknown> }) => task(),
    // The passkey count and recovery state live on the profile, so both are fetched again.
    onSuccess: () =>
      Promise.all([client.invalidateQueries({ queryKey: passkeysQuery(profile.account_id).queryKey }), onChange()]),
    onSettled: () => setConfirming(''),
  });
  const busy = change.isPending ? change.variables.label : '';
  const error = change.error
    ? reason(change.error)
    : passkeys.isError && !passkeys.isFetching
      ? 'Couldn’t load your passkeys.'
      : '';

  useEffect(() => {
    try {
      if (sessionStorage.getItem(RECOVERY_PROMPT) && !profile.has_recovery) setRecovery(true);
      sessionStorage.removeItem(RECOVERY_PROMPT);
    } catch {
      /* Storage is optional. */
    }
    // Once per visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function run(label: string, task: () => Promise<unknown>) {
    return change.mutateAsync({ label, task }).catch(() => {
      /* Shown from change.error. */
    });
  }
  const add = () =>
    run('add', async () => {
      const challenge = await beginPasskeyAddition();
      await verifyRegister(challenge.ceremony, await createPasskeyCredential(challenge.options));
    });

  return (
    <section className="security" aria-labelledby="security-title">
      <a className="inbox-card" href="/inbox/settings" onClick={(e) => follow(e, '/inbox/settings')}>
        <span className="inbox-card-icon" aria-hidden="true">
          <Inbox size={19} />
        </span>
        <span>
          <strong>Inbox privacy &amp; devices</strong>
          <small>Who can deliver to @{profile.username}, and which devices hold your inbox keys.</small>
        </span>
        <ChevronRight size={18} aria-hidden="true" />
      </a>
      <div className="security-head">
        <h2 id="security-title">
          Ways <em>back in</em>
        </h2>
        <p>No email and no password, so these are the only keys to your account.</p>
      </div>
      <div className="security-cols">
        <div>
          <h3>Passkeys</h3>
          {!keys && !error && <ViewLoading label="Loading your passkeys…" compact />}
          <ul className="passkeys">
            {keys?.map((key, i) => (
              <li key={key.id}>
                <Fingerprint size={20} aria-hidden="true" />
                <span>
                  <strong>Passkey {i + 1}</strong>
                  {key.backup_state ? 'Synced by your password manager' : 'Stored on one device'}
                </span>
                {keys.length > 1 &&
                  (confirming === key.id ? (
                    <span className="passkey-confirm">
                      <button type="button" className="plain" disabled={!!busy} onClick={() => setConfirming('')}>
                        Keep
                      </button>
                      <button
                        type="button"
                        className="plain danger"
                        disabled={!!busy}
                        onClick={() => void run(key.id, () => deletePasskey(key.id))}
                      >
                        {busy === key.id ? 'Removing…' : 'Remove'}
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="plain"
                      disabled={!!busy}
                      aria-label={`Remove passkey ${i + 1}`}
                      onClick={() => setConfirming(key.id)}
                    >
                      Remove
                    </button>
                  ))}
              </li>
            ))}
          </ul>
          <button type="button" className="plain security-action" disabled={!!busy} onClick={() => void add()}>
            <Plus size={17} aria-hidden="true" />
            {busy === 'add' ? 'Confirm with your passkey…' : 'Add a passkey'}
          </button>
        </div>
        <div>
          <h3>Recovery code</h3>
          <p className="security-text">
            {profile.has_recovery
              ? 'You have a code. If you’ve lost it, make a new one and the old one stops working.'
              : profile.passkey_count > 1
                ? 'For the day you lose every passkey.'
                : 'You have one passkey and no code. If you lose that passkey, the account is gone.'}
          </p>
          <button type="button" className="plain security-action" disabled={!!busy} onClick={() => setRecovery(true)}>
            <KeyRound size={17} aria-hidden="true" />
            {profile.has_recovery ? 'Replace recovery code' : 'Create a recovery code'}
          </button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {recovery && (
        <RecoveryDialog
          handle={profile.username}
          replacing={profile.has_recovery}
          onClose={() => setRecovery(false)}
          onCreated={() => void onChange().catch(() => {})}
        />
      )}
    </section>
  );
}
