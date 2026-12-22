// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { PlanTable, planAmounts, type PlanAmounts } from '../components/PlanTable';
import { ViewLoading } from '../components/ViewLoading';
import { GuideReplayButton } from '../components/Guide';
import { formatProDate, proEndingSoon } from '../lib/dates';
import { marketingOrigin, sourceUrl } from '../lib/origins';
import { gbText, money, usePlans } from '../lib/plans';
import {
  desktop,
  on,
  problem,
  type Account,
  type Problem,
} from './api';
import { ProblemNote } from './SendPane';
import { desktopAccount } from './queries';

const WEBSITE = import.meta.env.VITE_APP_URL || 'http://app.buraq.localhost';
const integrationOptions = queryOptions({ queryKey: ['desktop', 'integration'], queryFn: desktop.integration });
const autostartOptions = queryOptions({ queryKey: ['desktop', 'autostart'], queryFn: desktop.autostartSetting });
const nearbyOptions = queryOptions({ queryKey: ['desktop', 'nearby'], queryFn: desktop.nearbySetting });

/** One setting of this computer: what it does on the left, the switch on the right. */
function Setting({ title, note, checked, disabled, onChange }: {
  title: string;
  note: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label className="acct-row d-switch">
      <span>
        <strong>{title}</strong>
        <small>{note}</small>
      </span>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    </label>
  );
}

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
  const client = useQueryClient();
  const { data: integration, isPending: loadingIntegration, error: integrationError } = useQuery(integrationOptions);
  const autostartQuery = useQuery(autostartOptions);
  const nearbyQuery = useQuery(nearbyOptions);
  const autostart = autostartQuery.data;
  const nearby = nearbyQuery.data;
  const [dismissedGift, setDismissedGift] = useState<number | null>(null);
  const creatingRef = useRef(false);

  const autostartChange = useMutation({
    mutationFn: desktop.setAutostart,
    onSuccess: (next) => client.setQueryData(autostartOptions.queryKey, next),
    onError: (error) => setIssue(problem(error)),
  });
  const nearbyChange = useMutation({
    mutationFn: desktop.setNearby,
    onSuccess: (next) => client.setQueryData(nearbyOptions.queryKey, next),
    onError: (error) => setIssue(problem(error)),
  });
  const integrationChange = useMutation({
    mutationFn: desktop.setIntegration,
    onSuccess: (next) => client.setQueryData(integrationOptions.queryKey, next),
    onError: (error) => setIssue(problem(error)),
  });
  const extension = useMutation({
    mutationFn: desktop.addExtension,
    onSuccess: (next) => client.setQueryData(integrationOptions.queryKey, next),
    onError: (error) => setIssue(problem(error)),
  });
  const signOut = useMutation({
    mutationFn: desktop.signOut,
    onSuccess: onSignedOut,
    onError: (error) => setIssue(problem(error)),
  });
  const acknowledge = useMutation({
    mutationFn: desktop.acknowledgeGift,
    onSuccess: () => client.invalidateQueries({ queryKey: desktopAccount.queryKey }),
  });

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
    return () => void off.then((stop) => stop()).catch(() => {});
  }, []);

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

  const plans = usePlans();
  const quota = account?.quota;
  const isPro = account?.tier === 'pro';
  const isStarter = !!account && !isPro && !!account.is_new;
  const billing = plans?.proBilling;
  const supportUrl = plans?.catalog.support_url;
  const siteOrigin =
    import.meta.env.VITE_MARKETING_URL ||
    (supportUrl ? new URL(supportUrl).origin : marketingOrigin);
  const proUntil = isPro ? formatProDate(account.pro_until, 'long') : null;
  const proEnding = isPro ? proEndingSoon(account.pro_until) : null;
  const gift = account?.unseen_gift && account.unseen_gift.id !== dismissedGift ? account.unseen_gift : null;
  const giftUntil = gift ? formatProDate(gift.ends_at, 'long') : null;
  const go = (url: string) => () => void desktop.openUrl(url);
  const payAgain = (
    <button type="button" onClick={go(siteOrigin + '/terms/#pro')}>
      pay again the same way
    </button>
  );
  const amounts: PlanAmounts | null =
    account && quota
      ? {
          transfer: quota.max_transfer_bytes,
          minutes: quota.max_ttl_minutes,
          downloads: quota.max_downloads,
          live: quota.live_bytes,
          liveLeft: account.remaining_live_bytes,
          daily: quota.daily_bytes,
          dailyLeft: account.remaining_daily_bytes,
          people: account.max_delivery_recipients ?? 0,
          toSelf: !!account.deliver_to_self,
        }
      : account === null && plans?.anonymous
        ? planAmounts(plans.anonymous)
        : null;

  return (
    <div className="d-page acct">
      <header className="acct-head">
        <div>
          <h1>
            {account === undefined ? (
              'Account'
            ) : account ? (
              <span data-selectable>@{account.username}</span>
            ) : (
              'No account yet'
            )}
          </h1>
          <p>
            {account === undefined
              ? 'Loading your account…'
              : account
                ? isPro
                  ? proUntil
                    ? `Pro until ${proUntil}`
                    : 'Pro'
                  : 'Free account'
                : 'You’re sending as a guest. A free account needs only a handle and a passkey, no email and no password.'}
          </p>
        </div>
        {account ? (
          <button
            type="button"
            className="d-secondary"
            disabled={signOut.isPending}
            onClick={() => {
              setIssue(null);
              signOut.mutate();
            }}
          >
            {signOut.isPending ? 'Signing out…' : 'Sign out'}
          </button>
        ) : (
          account === null &&
          !code && (
            <div className="d-actions">
              <button type="button" className="d-secondary" disabled={busy} onClick={() => void signIn(false)}>
                {busy && !creatingRef.current ? 'Opening your browser…' : 'Sign in'}
              </button>
              <button type="button" className="d-primary" disabled={busy} onClick={() => void signIn(true)}>
                {busy && creatingRef.current ? 'Opening your browser…' : 'Create an account'}
              </button>
            </div>
          )
        )}
      </header>

      {(issue || integrationError) && (
        <div className="acct-notice">
          <ProblemNote problem={issue ?? problem(integrationError)} />
        </div>
      )}

      {code && !account && (
        <div className="d-approve acct-notice" role="status">
          <p>
            {code.creating
              ? 'Your browser opened. Create your account there, then enter this code:'
              : 'Your browser opened. Sign in there if you need to, then enter this code:'}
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
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="d-actions">
            <button type="button" className="d-secondary" onClick={go(code.url)}>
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
      )}

      {gift && (
        <aside className="acct-gift" role="status" aria-label="Gifted Pro pass">
          <div>
            <h2>
              {gift.from_handle ? '@' + gift.from_handle : 'Someone'} gave you{' '}
              {gift.period === 'yearly' ? 'a year' : 'a month'} of Pro.
            </h2>
            {gift.note && <blockquote>“{gift.note}”</blockquote>}
            <p>{giftUntil ? `Yours until ${giftUntil}. ` : ''}It never renews.</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setDismissedGift(gift.id);
              acknowledge.mutate(gift.id);
            }}
          >
            Got it
          </button>
        </aside>
      )}

      {amounts && (
        <section className="acct-section" aria-labelledby="plan-title">
          <h2 id="plan-title">{account ? 'Your plan' : 'What you can send'}</h2>
          <div>
            <PlanTable
              plan={isPro ? 'Pro' : isStarter ? 'First week' : account ? 'Free' : 'Guest'}
              amounts={amounts}
              pro={!isPro && proUrl ? plans?.pro : undefined}
            />
            {proUntil && proEnding && (
              <p className="acct-warn" role="status">
                Pro ends {proEnding.phrase}, on {proUntil}. To keep it without a break,{' '}
                <span className="acct-text">{payAgain}</span> before then.
              </p>
            )}
            {isStarter && plans?.free && (
              <p className="acct-text acct-week">
                After your first week this goes up by itself, to {gbText(plans.free.size)} per transfer.
              </p>
            )}
            {(isPro || proUrl) && (
              <div className="acct-pro">
                <p className="acct-text">
                  {isPro ? (
                    proUntil && !proEnding ? (
                      <>It doesn’t renew by itself. To add time, {payAgain}.</>
                    ) : (
                      'Pro pays for the servers everyone uses. Thank you.'
                    )
                  ) : billing ? (
                    `Pro is ${money(billing.monthly, billing.currency)} a month, or ${money(billing.yearly, billing.currency)} a year. It’s what pays for the servers.`
                  ) : (
                    'Pro is what pays for the servers.'
                  )}
                </p>
                <div>
                  <button type="button" className={isPro ? 'd-secondary' : 'd-text-button'} onClick={go(`${WEBSITE}/gift`)}>
                    Gift Pro
                  </button>
                  {!isPro && proUrl && (
                    <button type="button" className="d-primary" onClick={go(proUrl)}>
                      Get Pro
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {account && (
        <section className="acct-section" aria-labelledby="access-title">
          <h2 id="access-title">Account</h2>
          <div>
            <button type="button" className="acct-row" onClick={onInbox}>
              <span>
                <strong>Inbox privacy and devices</strong>
                <small>Who can send to @{account.username}, and which devices can open it.</small>
              </span>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="acct-row"
              onClick={go(`${WEBSITE}/account#for=${encodeURIComponent(account.username)}`)}
            >
              <span>
                <strong>Passkeys, recovery code and billing</strong>
                <small>Opens in your browser.</small>
              </span>
              <ExternalLink size={17} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      <section className="acct-section" aria-labelledby="computer-title">
        <h2 id="computer-title">This computer</h2>
        <div>
          {(autostartQuery.isPending || nearbyQuery.isPending || loadingIntegration) && (
            <ViewLoading label="Loading settings…" compact />
          )}
          {integration &&
            (integration.switchable ? (
              <Setting
                title="Send with Buraq in the right-click menu"
                note={[
                  integration.places.length ? `In ${integration.places.join(', ')}.` : 'No supported file manager found.',
                  integration.note,
                ]
                  .filter(Boolean)
                  .join(' ')}
                checked={integration.enabled}
                disabled={integrationChange.isPending || extension.isPending}
                onChange={(on) => integrationChange.mutate(on)}
              />
            ) : (
              <div className="acct-row">
                <span>
                  <strong>Send with Buraq in the right-click menu</strong>
                  <small>
                    In {integration.places.join(', ')}. {integration.note}
                  </small>
                </span>
              </div>
            ))}
          {integration?.upgrade && integration.enabled && (
            <div className="acct-row">
              <span>
                <strong>Put it at the top of the Files menu</strong>
                <small>Files needs one small system package for this. Your computer asks for your password.</small>
              </span>
              <button
                type="button"
                className="d-secondary"
                disabled={extension.isPending || integrationChange.isPending}
                onClick={() => extension.mutate()}
              >
                {extension.isPending ? 'Waiting…' : 'Add'}
              </button>
            </div>
          )}
          {nearby && (
            <Setting
              title="Use Nearby when possible"
              note="On the same network, files go straight between Buraq apps and skip the internet. Six-word codes work either way."
              checked={nearby.enabled}
              disabled={nearbyChange.isPending}
              onChange={(on) => nearbyChange.mutate(on)}
            />
          )}
          {autostart && (
            <Setting
              title="Start when you sign in"
              note={[
                `Waits quietly in your ${autostart.place}, so deliveries and Nearby work without opening Buraq.`,
                autostart.note,
              ]
                .filter(Boolean)
                .join(' ')}
              checked={autostart.enabled}
              disabled={autostartChange.isPending || (!autostart.available && !autostart.enabled)}
              onChange={(on) => autostartChange.mutate(on)}
            />
          )}
          {(autostartQuery.isError || nearbyQuery.isError) && (
            <div className="acct-row">
              <span className="acct-text">Some settings couldn’t be opened.</span>
              <button
                type="button"
                className="d-secondary"
                onClick={() => {
                  if (autostartQuery.isError) void autostartQuery.refetch();
                  if (nearbyQuery.isError) void nearbyQuery.refetch();
                }}
              >
                Try again
              </button>
            </div>
          )}
        </div>
      </section>

      <nav className="d-account-foot" aria-label="About Buraq">
        {supportUrl && (
          <button type="button" onClick={go(supportUrl)}>
            Chip in
          </button>
        )}
        <button type="button" onClick={go(siteOrigin + '/privacy/')}>
          Privacy
        </button>
        <button type="button" onClick={go(siteOrigin + '/terms/')}>
          Terms
        </button>
        <button type="button" onClick={go(sourceUrl)}>
          Source code
        </button>
        <GuideReplayButton />
      </nav>
    </div>
  );
}
