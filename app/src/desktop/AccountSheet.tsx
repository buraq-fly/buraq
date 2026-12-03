// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { ViewLoading } from '../components/ViewLoading';
import { usePlans } from '../lib/plans';
import { desktop, duration, on, problem, size, type Account, type Integration, type Problem } from './api';
import { ProblemNote } from './SendPane';

const WEBSITE = import.meta.env.VITE_APP_URL || 'http://app.buraq.localhost';

export function AccountSheet({
  account,
  onClose,
  onSignedOut,
  onInbox,
}: {
  account: Account | null | undefined;
  onClose: () => void;
  onSignedOut: () => void;
  onInbox:()=>void;
}) {
  const [code, setCode] = useState<{ code: string; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<Problem | null>(null);
  const [integration, setIntegration] = useState<Integration | null>(null);
  const [loadingIntegration, setLoadingIntegration] = useState(true);
  const [adding, setAdding] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    void desktop.integration()
      .then((found) => { if (active) setIntegration(found); })
      .catch((error) => { if (active) setIssue(problem(error)); })
      .finally(() => { if (active) setLoadingIntegration(false); });
    const off = on.account((event) => {
      if (event.type === 'code') setCode({ code: event.code, url: event.url });
      else if (event.type === 'signedIn') {
        setCode(null);
        setBusy(false);
      } else {
        setCode(null);
        setBusy(false);
        if (!event.problem.cancelled) setIssue(event.problem);
      }
    });
    dialog.current?.focus();
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', escape);
    return () => {
      active = false;
      window.removeEventListener('keydown', escape);
      void off.then((stop) => stop());
    };
  }, [onClose]);

  async function signIn(create = false) {
    setIssue(null);
    setBusy(true);
    try {
      await desktop.signIn(create);
    } catch (error) {
      setBusy(false);
      setIssue(problem(error));
    }
  }

  async function signOut() {
    setIssue(null);
    try {
      await desktop.signOut();
      onSignedOut();
    } catch (error) {
      setIssue(problem(error));
    }
  }

  async function toggle(enabled: boolean) {
    try {
      setIntegration(await desktop.setIntegration(enabled));
    } catch (error) {
      setIssue(problem(error));
    }
  }

  const quota = account?.quota;
  const plan = account ? (account.tier === 'pro' ? 'Pro' : account.tier === 'free' ? (account.is_new ? 'Free, first week' : 'Free') : account.tier) : 'Guest';
  const guest = usePlans()?.anonymous;

  return (
    <div className="d-sheet-backdrop" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="d-sheet d-account" role="dialog" aria-labelledby="account-title" tabIndex={-1} ref={dialog}>
        <button type="button" className="d-icon d-close" aria-label="Close" onClick={onClose}>
          <X size={18} />
        </button>
        <p className="d-eyebrow" hidden={account === undefined}>{plan}</p>
        <h2 id="account-title">{account === undefined ? 'Account' : account ? account.username : 'Sending as a guest'}</h2>

        {account === undefined && <ViewLoading label="Loading your account…" compact />}
        <dl className="d-plan" hidden={account === undefined}>
          <div>
            <dt>Per transfer</dt>
            <dd>{quota ? size(quota.max_transfer_bytes) : guest ? size(guest.size * 1e9) : '…'}</dd>
          </div>
          <div>
            <dt>Links last up to</dt>
            <dd>{quota ? duration(quota.max_ttl_minutes) : guest ? duration(guest.days * 1440) : '…'}</dd>
          </div>
          <div>
            <dt>Downloads per link</dt>
            <dd>{quota ? quota.max_downloads.toLocaleString() : guest ? guest.downloads.toLocaleString() : '…'}</dd>
          </div>
        </dl>

        {code ? (
          <div className="d-approve">
            <p>Your browser opened. Approve there, after checking it shows this code:</p>
            <p className="d-code" data-selectable>
              {code.code}
            </p>
            <div className="d-actions">
              <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(code.url)}>
                Open the browser again
              </button>
              <button
                type="button"
                className="d-text-button"
                onClick={() => {
                  void desktop.cancelSignIn();
                  setCode(null);
                  setBusy(false);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : account ? (
          <div className="d-actions">
            <button
              type="button"
              className="d-secondary"
              onClick={() =>
                void desktop.openUrl(
                  `${WEBSITE}/account${account ? `#for=${encodeURIComponent(account.username)}` : ''}`,
                )
              }
            >
              <ExternalLink size={16} aria-hidden="true" />
              Manage account
            </button>
            <button type="button" className="d-text-button" onClick={onInbox}>
              Inbox privacy &amp; devices
            </button>
            <button type="button" className="d-text-button" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        ) : account === null ? (
          <>
            <p className="d-lede">
              Use your passkey in the browser to sign in to this app. The command line has its own sign-in.
            </p>
            <button type="button" className="d-primary d-wide" disabled={busy} onClick={() => void signIn()}>
              {busy ? 'Opening your browser…' : 'Sign in with your browser'}
            </button>
            <p className="d-fine">
              No account yet?{' '}
              <button
                type="button"
                className="d-text-button"
                disabled={busy}
                onClick={() => void signIn(true)}
              >
                Create one free
              </button>
              , no email needed.
            </p>
          </>
        ) : null}

        {issue && <ProblemNote problem={issue} />}

        {account !== undefined && loadingIntegration && <ViewLoading label="Loading file manager settings…" compact />}
        {account !== undefined && integration && (
          <section className="d-setting" aria-labelledby="integration-title">
            <h3 id="integration-title">Right-click to send</h3>
            {integration.switchable ? (
              <label className="d-switch">
                <input
                  type="checkbox"
                  checked={integration.enabled}
                  onChange={(event) => void toggle(event.target.checked)}
                />
                <span>
                  <strong>Send with Buraq in the file manager</strong>
                  <small>
                    {integration.places.length
                      ? `In ${integration.places.join(', ')}.`
                      : 'No supported file manager found.'}
                  </small>
                </span>
              </label>
            ) : (
              <p className="d-fine">In {integration.places.join(', ')}.</p>
            )}
            {integration.note && <p className="d-fine">{integration.note}</p>}
            {integration.upgrade && integration.enabled && (
              <button
                type="button"
                className="d-secondary"
                disabled={adding}
                onClick={() => {
                  setAdding(true);
                  void desktop
                    .addExtension()
                    .then(setIntegration)
                    .catch((error) => setIssue(problem(error)))
                    .finally(() => setAdding(false));
                }}
              >
                {adding ? 'Waiting for your password…' : 'Add to the top of the Files menu'}
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
