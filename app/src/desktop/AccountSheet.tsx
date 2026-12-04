// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, HeartHandshake, Inbox, LogOut, Sparkles } from 'lucide-react';
import { ViewLoading } from '../components/ViewLoading';
import { usePlans } from '../lib/plans';
import { desktop, duration, on, problem, size, type Account, type Integration, type Problem } from './api';
import { ProblemNote } from './SendPane';
import { downloadsCount } from '../lib/downloads';

const WEBSITE = import.meta.env.VITE_APP_URL || 'http://app.buraq.localhost';

export function AccountPane({
  account,
  proUrl,
  onSignedOut,
  onInbox,
}: {
  account: Account | null | undefined;
  proUrl?: string;
  onSignedOut: () => void;
  onInbox: () => void;
}) {
  const [code, setCode] = useState<{ code: string; url: string; creating: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<Problem | null>(null);
  const [integration, setIntegration] = useState<Integration | null>(null);
  const [loadingIntegration, setLoadingIntegration] = useState(true);
  const [adding, setAdding] = useState(false);
  const creatingRef = useState<{ current: boolean }>({ current: false })[0];

  useEffect(() => {
    let active = true;
    void desktop
      .integration()
      .then((found) => {
        if (active) setIntegration(found);
      })
      .catch((error) => {
        if (active) setIssue(problem(error));
      })
      .finally(() => {
        if (active) setLoadingIntegration(false);
      });
    const off = on.account((event) => {
      if (event.type === 'code') {
        setCopied(false);
        setCode({ code: event.code, url: event.url, creating: creatingRef.current });
      } else if (event.type === 'signedIn') {
        setCode(null);
        setBusy(false);
      } else {
        setCode(null);
        setBusy(false);
        if (!event.problem.cancelled) setIssue(event.problem);
      }
    });
    return () => {
      active = false;
      void off.then((stop) => stop());
    };
  }, [creatingRef]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function signIn(create = false) {
    setIssue(null);
    setBusy(true);
    creatingRef.current = create;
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

  const plans = usePlans();
  const quota = account?.quota;
  const plan = account
    ? account.tier === 'pro'
      ? 'Pro'
      : account.tier === 'free'
        ? account.is_new
          ? 'Free, first week'
          : 'Free'
        : account.tier
    : 'Guest';
  const guest = plans?.anonymous;
  const supportUrl = plans?.catalog.support_url;

  return (
    <div className="d-page d-account-page">
      <header className="d-page-head">
        <div>
          <p className="d-eyebrow" hidden={account === undefined}>
            {plan}
          </p>
          <h1>
            {account === undefined ? (
              'Account'
            ) : account ? (
              <span data-selectable>@{account.username}</span>
            ) : (
              <>
                Sending as a <em>guest.</em>
              </>
            )}
          </h1>
          <p className="d-lede">
            {account
              ? 'Your account, transfer limits, and settings for this computer.'
              : 'Sign in with a passkey in your browser for larger transfers, longer-lasting links, and your Buraq inbox.'}
          </p>
        </div>
      </header>

      {issue && <ProblemNote problem={issue} />}

      <div className="d-account-grid">
        <section className="d-card d-account-card" aria-label="Account and plan">
          {account === undefined ? (
            <ViewLoading label="Loading your account…" compact />
          ) : (
            <>
              <div className="d-card-head">
                <h2>Transfer limits</h2>
                <span className="d-pill">{plan}</span>
              </div>
              <dl className="d-plan">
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
                  <dd>{quota ? downloadsCount(quota.max_downloads) : guest ? downloadsCount(guest.downloads) : '…'}</dd>
                </div>
              </dl>

              {code ? (
                <div className="d-approve" role="status">
                  <p>
                    {code.creating
                      ? 'Your browser opened. Create your account there, then enter this code to connect Buraq:'
                      : 'Your browser opened. Sign in there if needed, then enter this code to connect Buraq:'}
                  </p>
                  <div className="d-code-row">
                    <p className="d-code" data-selectable>
                      {code.code}
                    </p>
                    <button
                      type="button"
                      className="d-secondary"
                      onClick={() => void desktop.copy(code.code).then(() => setCopied(true))}
                    >
                      {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                      {copied ? 'Copied' : 'Copy code'}
                    </button>
                  </div>
                  <div className="d-actions">
                    <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(code.url)}>
                      <ExternalLink size={15} aria-hidden="true" />
                      Open browser again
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
                <div className="d-account-actions">
                  <button
                    type="button"
                    className="d-primary"
                    onClick={() =>
                      void desktop.openUrl(
                        `${WEBSITE}/account#for=${encodeURIComponent(account.username)}`,
                      )
                    }
                  >
                    <ExternalLink size={15} aria-hidden="true" />
                    Manage account
                  </button>
                  <button type="button" className="d-secondary" onClick={onInbox}>
                    <Inbox size={15} aria-hidden="true" />
                    Inbox privacy &amp; devices
                  </button>
                  <button type="button" className="d-ghost-danger" onClick={() => void signOut()}>
                    <LogOut size={15} aria-hidden="true" />
                    Sign out
                  </button>
                </div>
              ) : (
                <div className="d-signin-box">
                  <p className="d-fine">
                    Sign in with your passkey in the browser to connect this app. It keeps its own session, separate
                    from the command-line tool.
                  </p>
                  <div className="d-actions">
                    <button type="button" className="d-primary" disabled={busy} onClick={() => void signIn(false)}>
                      {busy && !creatingRef.current ? 'Opening your browser…' : 'Sign in with your browser'}
                    </button>
                    <button type="button" className="d-secondary" disabled={busy} onClick={() => void signIn(true)}>
                      {busy && creatingRef.current ? 'Opening your browser…' : 'Create a free account'}
                    </button>
                  </div>
                  <p className="d-fine">No email or password needed.</p>
                </div>
              )}
            </>
          )}
        </section>

        <div className="d-account-side">
          {account !== undefined && account?.tier !== 'pro' && (proUrl || supportUrl) && (
            <section className="d-card d-pro-card" aria-labelledby="d-pro-card-title">
              <p className="d-eyebrow">Support Buraq</p>
              <h2 id="d-pro-card-title">Pro pays for the servers.</h2>
              <p className="d-fine">
                Buraq stays free because Pro members and tips cover running costs. Pro also unlocks larger transfers,
                longer links, and direct inbox delivery.
              </p>
              <div className="d-actions">
                {proUrl && (
                  <button type="button" className="d-primary" onClick={() => void desktop.openUrl(proUrl)}>
                    <Sparkles size={15} aria-hidden="true" />
                    See Pro
                  </button>
                )}
                {supportUrl && (
                  <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(supportUrl)}>
                    <HeartHandshake size={15} aria-hidden="true" />
                    Chip in
                  </button>
                )}
              </div>
            </section>
          )}

          <section className="d-card d-integration-card" aria-labelledby="integration-title">
            <h2 id="integration-title">Right-click to send</h2>
            {loadingIntegration ? (
              <ViewLoading label="Loading file manager settings…" compact />
            ) : integration ? (
              <>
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
                  <p className="d-fine">Works from {integration.places.join(', ')}.</p>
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
              </>
            ) : null}
          </section>
        </div>
      </div>
    </div>
  );
}
