// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useRef, useState, type FormEvent } from 'react';
import {
  approveCliRequest,
  ApiClientError,
  request,
  type AccountProfile,
  type CliRequest,
} from '../lib/api';
import { logout } from '../lib/logout';
import { limitNotice, type LimitNotice } from '../lib/limit-notice';
import { CheckHuman, siteKey } from './CheckHuman';
import { CodeField, codeReady } from './TerminalCode';
import { follow } from '../lib/navigation';
import { verifyInboxEnrollment, type InboxEnrollment } from '../lib/inbox';

export function CliApproval({
  cli,
  initialCode = '',
  profile,
  onSwitchAccount,
  onLimit,
}: {
  cli: CliRequest | null;
  initialCode?: string;
  profile: AccountProfile | null;
  onSwitchAccount: () => void;
  onLimit: (notice: LimitNotice) => void;
}) {
  const [code, setCode] = useState(initialCode);
  const [token, setToken] = useState('');
  const [widget, setWidget] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const active = useRef(false);
  const guest = cli?.purpose === 'anonymous';
  const inbox = cli?.purpose === 'inbox';
  const app = !!cli?.desktop;
  const where = app ? 'the Buraq app' : 'your terminal';

  async function approve(event: FormEvent) {
    event.preventDefault();
    if (!cli || active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    try {
      if (inbox) {
        const enrollment = await request<InboxEnrollment>('/v1/auth/cli/inbox/options', {
          method: 'POST',
          body: JSON.stringify({ purpose: cli.purpose, request_id: cli.requestId, code: code.trim() }),
        });
        await verifyInboxEnrollment(enrollment);
      } else {
        await approveCliRequest(cli, code.trim(), guest ? token : undefined);
      }
      setDone(true);
    } catch (err) {
      const notice = limitNotice(err, 'account');
      if (notice) onLimit(notice);
      if (err instanceof ApiClientError && err.status === 404) {
        setError(`This request has expired or was already approved. Check ${where}.`);
      } else if (err instanceof ApiClientError && err.status === 400) {
        setError(`That code does not match. Enter the one shown in ${where}.`);
      } else if (err instanceof ApiClientError && err.status === 401) {
        if (inbox) {
          setError('Use the same account as the device and confirm with one of its passkeys.');
        } else if (!guest) {
          onSwitchAccount();
          return;
        }
        if (guest) setError('Please complete the verification again.');
      } else {
        setError(err instanceof Error ? err.message : 'Could not complete verification. Try again.');
      }
      if (guest && err instanceof ApiClientError && err.status !== 400) {
        setToken('');
        setWidget((current) => current + 1);
      }
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  async function switchAccount() {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError('');
    try {
      await logout();
      onSwitchAccount();
    } catch (err) {
      const notice = limitNotice(err, 'account');
      if (notice) onLimit(notice);
      if (err instanceof ApiClientError && err.status === 401) {
        onSwitchAccount();
      } else {
        setError(err instanceof Error ? err.message : 'Could not sign out. Try again.');
      }
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="account-copy cli-approval">
      <h1>
        {!cli ? (
          <>
            Incomplete <em>link.</em>
          </>
        ) : done ? (
          <>
            All <em>set.</em>
          </>
        ) : guest ? (
          <>
            Confirm your <em>upload.</em>
          </>
        ) : inbox ? (
          <>
            Enable <em>inbox.</em>
          </>
        ) : app ? (
          <>
            Connect the <em>app.</em>
          </>
        ) : (
          <>
            Connect your <em>terminal.</em>
          </>
        )}
      </h1>
      {!cli ? (
        <>
          <p className="lede">Part of the address is missing. You can enter the code from your terminal instead.</p>
          <a className="primary" href="/cli" onClick={(e) => follow(e, '/cli')}>
            Enter a code
          </a>
        </>
      ) : done && app ? (
        <>
          <p className="lede" role="status">
            {guest
              ? 'Your upload is confirmed and continuing in the Buraq app. You can close this tab.'
              : inbox
                ? 'Inbox is enabled in the Buraq app on this computer. You can close this tab.'
                : `Buraq on this computer is signed in${profile ? ` as ${profile.username}` : ''} and back on your screen. You can close this tab.`}
          </p>
          {/* The app registers buraq:// to bring its window forward. The address carries nothing. */}
          <a className="primary" href="buraq://open">
            Open Buraq
          </a>
        </>
      ) : done ? (
        <p className="lede" role="status">{inbox ? 'Inbox is enabled on your device. You can close this tab.' : 'Return to your terminal. You can close this tab.'}</p>
      ) : (
        <>
          <p className="lede">
            {guest
              ? `Enter the code shown in ${where}. Only confirm an upload you started yourself.`
              : inbox
                ? `Enter the code shown in ${where}, then confirm with a passkey. Only enable inbox on a device you control.`
                : app
                ? `${profile ? 'You’re signed in. ' : ''}Enter the code shown in the Buraq app to connect it. Only connect an app you opened yourself: it can send and close links as you.`
                : 'Enter the code shown in your terminal. Only approve a sign-in you started yourself: it can send and close links as you.'}
          </p>
          <form className="identity-form" onSubmit={approve}>
            {profile && !guest && (
              <div className="identity-line">
                <strong>{profile.username}</strong>
                <button type="button" className="plain" onClick={switchAccount} disabled={busy}>
                  Switch account
                </button>
              </div>
            )}
            <CodeField
              value={code}
              onChange={setCode}
              disabled={busy}
              autoFocus={!initialCode}
              label={app ? 'App code' : 'Terminal code'}
            />
            {guest && siteKey && <CheckHuman key={widget} action="cli" onToken={setToken} />}
            {error && <p className="error" role="alert">{error}</p>}
            <button className="primary" disabled={busy || !codeReady(code) || (guest && !!siteKey && !token)}>
              {busy ? 'Working…' : guest ? 'Confirm this upload' : inbox ? 'Confirm with a passkey' : app ? 'Connect the app' : 'Connect this terminal'}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
