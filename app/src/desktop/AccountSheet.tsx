// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { keys } from '../lib/query/keys';
import { settingsQueries } from './queries';
import { Check, Copy, ExternalLink, Gift, HeartHandshake, Inbox, LogOut, Sparkles } from 'lucide-react';
import { ViewLoading } from '../components/ViewLoading';
import { GuideReplayButton } from '../components/Guide';
import { formatProDate, proEndingSoon } from '../lib/dates';
import { marketingOrigin, sourceUrl } from '../lib/origins';
import { gbText, usePlans } from '../lib/plans';
import { humanSize, leftOf } from '../lib/size';
import {
  desktop,
  duration,
  on,
  problem,
  size,
  type Account,
  type AutostartSetting,
  type Integration,
  type NearbySetting,
  type Problem,
} from './api';
import { ProblemNote } from './SendPane';
import { downloadsCount } from '../lib/downloads';

const WEBSITE = import.meta.env.VITE_APP_URL || 'http://app.buraq.localhost';

function UsageBar({ title, left, total, used }: { title: string; left: number; total: number; used: string }) {
  const [value, unit] = leftOf(left, total);
  const open = total > 0 ? Math.min(1, Math.max(0, left / total)) : 0;
  return (
    <div className={'d-gauge' + (open < 0.15 ? ' is-low' : '')}>
      <div className="d-gauge-head">
        <span>{title}</span>
        <strong>
          {value} {unit} <small>left of {humanSize(total)}</small>
        </strong>
      </div>
      <div
        className="d-gauge-track"
        role="progressbar"
        aria-label={title + ' left'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(open * 100)}
        style={{ '--open': String(open) } as CSSProperties}
      >
        <i />
      </div>
      <p className="d-fine">{used}</p>
    </div>
  );
}

/** A switch on a setting: what to run, and what it should look like meanwhile. */
interface SettingChange {
  key: readonly unknown[];
  run: () => Promise<unknown>;
  optimistic?: (current: unknown) => unknown;
}

export function AccountPane({
  account,
  proUrl,
  onSignedOut,
  onInbox,
  accountIssue = null,
  checking = false,
  onRetry,
}: {
  account: Account | null | undefined;
  proUrl?: string;
  onSignedOut: () => void;
  onInbox: () => void;
  /** Why nobody knows whether this computer is signed in. Offline is not signed out. */
  accountIssue?: Problem | null;
  checking?: boolean;
  onRetry?: () => void;
}) {
  const [code, setCode] = useState<{ code: string; url: string; creating: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<Problem | null>(null);
  const client = useQueryClient();
  // Settings for this computer. Each switch shows its new position at once and goes back if the
  // native side refuses; the answer it gives is what the cache keeps.
  const integrationQ = useQuery(settingsQueries.integration());
  const integration = integrationQ.data ?? null;
  const loadingIntegration = integrationQ.isPending && !integrationQ.isError;
  const autostart = useQuery(settingsQueries.autostart()).data ?? null;
  const nearby = useQuery(settingsQueries.nearby()).data ?? null;
  useEffect(() => {
    if (integrationQ.isError) setIssue(problem(integrationQ.error));
  }, [integrationQ.isError, integrationQ.error]);
  const setting = useMutation({
    mutationFn: ({ run }: SettingChange) => run(),
    onMutate: async ({ key, optimistic }) => {
      if (!optimistic) return undefined;
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData(key);
      client.setQueryData(key, optimistic);
      return { previous };
    },
    onSuccess: (saved, { key }) => client.setQueryData(key, saved),
    onError: (error, { key }, saved) => {
      if (saved) client.setQueryData(key, saved.previous);
      setIssue(problem(error));
    },
  });
  const change = (key: readonly unknown[], run: () => Promise<unknown>, optimistic?: (current: never) => unknown) => {
    setIssue(null);
    setting.mutate({ key, run, optimistic: optimistic as SettingChange['optimistic'] });
  };
  // Its own mutation, so flipping another switch while the password prompt is open can't re-enable
  // this button and open a second prompt.
  const extension = useMutation({
    mutationFn: () => desktop.addExtension(),
    onMutate: () => setIssue(null),
    onSuccess: (saved) => client.setQueryData(settingsQueries.integration().queryKey, saved),
    onError: (error) => setIssue(problem(error)),
  });
  const adding = extension.isPending;
  const [dismissedGift, setDismissedGift] = useState<number | null>(null);
  const acknowledge = useMutation({
    mutationFn: (id: number) => desktop.acknowledgeGift(id),
    // The banner is gone at once; the account catches up once the native side agrees.
    onSuccess: () => client.invalidateQueries({ queryKey: keys.desktop.account }),
  });
  const creatingRef = useState<{ current: boolean }>({ current: false })[0];

  useEffect(() => {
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

  function toggle(enabled: boolean) {
    change(settingsQueries.integration().queryKey, () => desktop.setIntegration(enabled), (current: Integration) => ({
      ...current,
      enabled,
    }));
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
  const siteOrigin =
    import.meta.env.VITE_MARKETING_URL ||
    (supportUrl ? new URL(supportUrl).origin : marketingOrigin);
  const proUntil = account?.tier === 'pro' ? formatProDate(account.pro_until, 'long') : null;
  const proEnding = account?.tier === 'pro' ? proEndingSoon(account.pro_until) : null;
  const isStarter = !!account && account.tier !== 'pro' && !!account.is_new;
  const hasLiveGauge = !!account && !!quota && account.remaining_live_bytes !== null && quota.live_bytes > 0;
  const hasDailyGauge = !!account && !!quota && account.remaining_daily_bytes !== null && quota.daily_bytes > 0;
  const liveUsed = hasLiveGauge ? Math.max(0, quota.live_bytes - account.remaining_live_bytes!) : 0;
  const dayUsed = hasDailyGauge ? Math.max(0, quota.daily_bytes - account.remaining_daily_bytes!) : 0;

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
            ) : accountIssue ? (
              <>
                Can’t reach <em>Buraq.</em>
              </>
            ) : (
              <>
                Sending as a <em>guest.</em>
              </>
            )}
          </h1>
          <p className="d-lede">
            {account
              ? 'Your account, transfer limits, and settings for this computer.'
              : accountIssue
                ? 'This computer couldn’t check your account. Nothing has changed with it.'
              : 'Sign in with a passkey in your browser for larger transfers, longer-lasting links, and your Buraq inbox.'}
          </p>
        </div>
      </header>

      {issue && <ProblemNote problem={issue} />}

      {account?.unseen_gift && account.unseen_gift.id !== dismissedGift && (
        <aside className="d-gift-banner" role="status" aria-label="Gifted Pro pass">
          <div>
            <p className="d-eyebrow">
              <Gift size={14} aria-hidden="true" />
              Pro pass received
            </p>
            <strong>
              {account.unseen_gift.from_handle
                ? `@${account.unseen_gift.from_handle} gifted you ${account.unseen_gift.period === 'yearly' ? 'a year' : 'a month'} of Buraq Pro.`
                : `Someone gifted you ${account.unseen_gift.period === 'yearly' ? 'a year' : 'a month'} of Buraq Pro.`}
            </strong>
            {account.unseen_gift.note && <blockquote>“{account.unseen_gift.note}”</blockquote>}
            <p>
              All Pro limits are active
              {formatProDate(account.unseen_gift.ends_at, 'long')
                ? ` until ${formatProDate(account.unseen_gift.ends_at, 'long')}`
                : ''}
              . One-time gift, never renews.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              const id = account.unseen_gift!.id;
              setDismissedGift(id);
              acknowledge.mutate(id);
            }}
          >
            Got it
          </button>
        </aside>
      )}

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
                {proUntil && (
                  <div>
                    <dt>Pro until</dt>
                    <dd>{proUntil}</dd>
                  </div>
                )}
              </dl>

              {proUntil && proEnding && (
                <div className="d-warn" role="status">
                  <strong>Your Pro period ends {proEnding.phrase}, on {proUntil}.</strong>
                  <span>
                    To keep Pro without a break,{' '}
                    <button
                      type="button"
                      className="d-text-button"
                      onClick={() => void desktop.openUrl(siteOrigin + '/terms/#pro')}
                    >
                      pay again the same way
                    </button>{' '}
                    before then.
                  </span>
                </div>
              )}
              {proUntil && !proEnding && (
                <p className="d-fine">
                  Does not renew automatically. To add time,{' '}
                  <button
                    type="button"
                    className="d-text-button"
                    onClick={() => void desktop.openUrl(siteOrigin + '/terms/#pro')}
                  >
                    pay again the same way
                  </button>
                  ; any new period starts after this one.
                </p>
              )}
              {isStarter && plans?.free && (
                <p className="d-fine">
                  Rises to {gbText(plans.free.size)} on its own after your first week. Free forever.
                </p>
              )}

              {(hasLiveGauge || hasDailyGauge) && (
                <div className="d-gauges" aria-label="Room to share">
                  {hasLiveGauge && (
                    <UsageBar
                      title="Active sharing space"
                      left={account.remaining_live_bytes!}
                      total={quota.live_bytes}
                      used={
                        liveUsed > 0
                          ? `${humanSize(liveUsed)} held by open links. Close one to free its space.`
                          : 'No open links are using space.'
                      }
                    />
                  )}
                  {hasDailyGauge && (
                    <UsageBar
                      title="Uploads in 24 hours"
                      left={account.remaining_daily_bytes!}
                      total={quota.daily_bytes}
                      used={
                        dayUsed > 0
                          ? `${humanSize(dayUsed)} sent in the last 24 hours.`
                          : 'Nothing sent in the last 24 hours.'
                      }
                    />
                  )}
                </div>
              )}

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
              ) : accountIssue ? (
                <div className="d-signin-box">
                  <ProblemNote problem={accountIssue} />
                  <div className="d-actions">
                    <button type="button" className="d-primary" disabled={checking} onClick={onRetry}>
                      {checking ? 'Checking…' : 'Try again'}
                    </button>
                  </div>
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
          {account !== undefined && (proUrl || supportUrl) && (
            <section className="d-card d-pro-card" aria-labelledby="d-pro-card-title">
              <p className="d-eyebrow">{account?.tier === 'pro' ? 'Buraq Pro' : 'Support Buraq'}</p>
              <h2 id="d-pro-card-title">
                {account?.tier === 'pro' ? 'Share Pro with a friend.' : 'Pro pays for the servers.'}
              </h2>
              <p className="d-fine">
                {account?.tier === 'pro'
                  ? 'Send a one-time 1-month or 1-year Pro pass to any Buraq handle. Never renews.'
                  : 'Buraq stays free because Pro members and tips cover running costs. Pro also unlocks larger transfers, longer links, and direct inbox delivery.'}
              </p>
              <div className="d-actions">
                {account?.tier !== 'pro' && proUrl && (
                  <button type="button" className="d-primary" onClick={() => void desktop.openUrl(proUrl)}>
                    <Sparkles size={15} aria-hidden="true" />
                    See Pro
                  </button>
                )}
                <button
                  type="button"
                  className={account?.tier === 'pro' ? 'd-primary' : 'd-secondary'}
                  onClick={() => void desktop.openUrl(`${WEBSITE}/gift`)}
                >
                  <Gift size={15} aria-hidden="true" />
                  Gift Pro
                </button>
                {account?.tier !== 'pro' && supportUrl && (
                  <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(supportUrl)}>
                    <HeartHandshake size={15} aria-hidden="true" />
                    Chip in
                  </button>
                )}
              </div>
            </section>
          )}

          {autostart && (
            <section className="d-card" aria-labelledby="autostart-title">
              <h2 id="autostart-title">Start at login</h2>
              <label className="d-switch">
                <input
                  type="checkbox"
                  checked={autostart.enabled}
                  disabled={!autostart.available && !autostart.enabled}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    change(settingsQueries.autostart().queryKey, () => desktop.setAutostart(enabled), (current: AutostartSetting) => ({
                      ...current,
                      enabled,
                    }));
                  }}
                />
                <span>
                  <strong>Start Buraq in the background</strong>
                  <small>
                    Opens quietly in your {autostart.place} when you sign in, so inbox notifications, Nearby
                    transfers, and right-click sends are ready right away.
                  </small>
                </span>
              </label>
              {autostart.note && <p className="d-fine">{autostart.note}</p>}
            </section>
          )}

          {nearby && (
            <section className="d-card" aria-labelledby="nearby-title">
              <h2 id="nearby-title">Nearby</h2>
              <label className="d-switch">
                <input
                  type="checkbox"
                  checked={nearby.enabled}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    change(settingsQueries.nearby().queryKey, () => desktop.setNearby(enabled), (current: NearbySetting) => ({
                      ...current,
                      enabled,
                    }));
                  }}
                />
                <span>
                  <strong>Use Nearby when possible</strong>
                  <small>
                    On the same network, links you send reach other Buraq apps straight from this computer, and links
                    you open come straight from the sender’s. Encrypted the whole way, and it skips the internet.
                  </small>
                </span>
              </label>
              <p className="d-fine">Six-word nearby codes work either way.</p>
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
                    onClick={() => extension.mutate()}
                  >
                    {adding ? 'Waiting for your password…' : 'Add to the top of the Files menu'}
                  </button>
                )}
              </>
            ) : null}
          </section>
        </div>
      </div>

      <nav className="d-account-foot" aria-label="About Buraq">
        <button type="button" onClick={() => void desktop.openUrl(siteOrigin + '/privacy/')}>
          Privacy
        </button>
        <button type="button" onClick={() => void desktop.openUrl(siteOrigin + '/terms/')}>
          Terms
        </button>
        <button type="button" onClick={() => void desktop.openUrl(sourceUrl)}>
          Source code
        </button>
        <GuideReplayButton />
      </nav>
    </div>
  );
}
