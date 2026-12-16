// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type CSSProperties, type RefObject } from 'react';
import { ArrowRight, ArrowUpRight, Fingerprint, Gift, LogOut, Send } from 'lucide-react';
import type { AccountProfile } from '../lib/api';
import { acknowledgeGift, giftPath, upgradePath, type BillingPeriod } from '../lib/billing';
import { billingQuery } from '../lib/billing-queries';
import { formatProDate, proEndingSoon } from '../lib/dates';
import { follow } from '../lib/navigation';
import { marketingOrigin } from '../lib/origins';
import { gbText, money, usePlans } from '../lib/plans';
import { leftOf } from '../lib/size';
import { humanSize } from '../lib/transfers';
import { Ceiling } from './Ceiling';
import { Confetti } from './Confetti';
import { AccountSecurity } from './AccountSecurity';
import { DeleteAccountDialog } from './DeleteAccountDialog';
import { Lanternwing } from './Lanternwing';
import { PeriodSwitch, Roll } from './Pricing';
import '../styles/account.css';
import { downloadsCount } from '../lib/downloads';

export { leftOf };

interface Props {
  profile: AccountProfile;
  headingRef: RefObject<HTMLHeadingElement | null>;
  busy: string;
  error: string;
  onSignOut: () => void;
  onDeleted: () => void;
  onChange: () => Promise<void>;
  onCompare: () => void;
}

const none = { size: 0, days: 0, downloads: 0, dailyGB: 0, activeGB: 0, uploads: 0, inbox: 0, parallel: 0 };
const noPrice = { monthly: 0, yearly: 0, yearlyMonthly: 0, discountPercent: 0, currency: 'USD' };

const numFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function lifetime(minutes: number): [string, string] {
  if (minutes >= 1440) return [numFmt.format(minutes / 1440), minutes === 1440 ? 'day' : 'days'];
  if (minutes >= 60) return [numFmt.format(minutes / 60), minutes === 60 ? 'hour' : 'hours'];
  return [String(minutes), 'min'];
}

function split(bytes: number): [string, string] {
  const [value, unit] = humanSize(bytes).split(' ');
  return [value, unit];
}

function Gauge({ title, left, total, used, note }: {
  title: string;
  left: number;
  total: number;
  used: string;
  note: string;
}) {
  const [value, unit] = leftOf(left, total);
  const open = total > 0 ? Math.min(1, Math.max(0, left / total)) : 0;
  return (
    <div className={'gauge' + (open < 0.15 ? ' is-low' : '')}>
      <h3>{title}</h3>
      <p className="gauge-figure">
        <strong>
          {value}
          <small>{unit}</small>
        </strong>
        <span>left of {humanSize(total)}</span>
      </p>
      <div
        className="gauge-rule"
        role="progressbar"
        aria-label={title + ' left'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(open * 100)}
        style={{ '--open': String(open) } as CSSProperties}
      >
        <i />
        <b />
      </div>
      <p className="gauge-note">
        <span>{used}</span>
        {note && <span>{note}</span>}
      </p>
    </div>
  );
}

export function AccountDashboard({ profile, headingRef, busy, error, onSignOut, onDeleted, onChange, onCompare }: Props) {
  const [period, setPeriod] = useState<BillingPeriod>('yearly');
  const [deleting, setDeleting] = useState(false);
  const [dismissedGift, setDismissedGift] = useState<number | null>(null);
  const client = useQueryClient();
  const acknowledge = useMutation({
    mutationFn: acknowledgeGift,
    onSuccess: async () => {
      const { queryKey } = billingQuery(profile.account_id);
      await Promise.all([onChange(), client.invalidateQueries({ queryKey })]);
    },
  });
  const plans = usePlans();
  const free = plans?.free ?? none;
  const pro = plans?.pro ?? none;
  const proBilling = plans?.proBilling ?? noPrice;
  const sellsPro = !!plans?.pro && !!plans.proBilling;
  const isPro = profile.tier === 'pro';
  const isStarter = !isPro && !!profile.is_new;
  const proUntil = isPro ? formatProDate(profile.pro_until, 'long') : null;
  const proEnding = isPro ? proEndingSoon(profile.pro_until) : null;
  const unseenGift = profile.unseen_gift && profile.unseen_gift.id !== dismissedGift ? profile.unseen_gift : null;
  const unseenGiftUntil = unseenGift ? formatProDate(unseenGift.ends_at, 'long') : null;
  const { quota } = profile;
  const yearly = period === 'yearly';
  const upgradeHref = `${upgradePath}?billing=${period}`;
  const spaceUsed = Math.max(0, quota.live_bytes - profile.remaining_live_bytes);
  const dayUsed = Math.max(0, quota.daily_bytes - profile.remaining_daily_bytes);
  // The hero always shows the plan you have. Pro's figures live in the panel beside it.
  const [size, unit] = split(quota.max_transfer_bytes);
  const [life, lifeUnit] = lifetime(quota.max_ttl_minutes);

  function dismissGift(id: number) {
    setDismissedGift(id);
    acknowledge.mutate(id);
  }

  return (
    <section className="acct" aria-labelledby="account-heading">
      {unseenGift && <Confetti />}
      <div className="acct-head">
        <div>
          <p className="overline">
            <Fingerprint size={16} aria-hidden="true" />
            Account
          </p>
          <h1 id="account-heading" ref={headingRef} tabIndex={-1}>
            Your <em>account.</em>
          </h1>
        </div>
        <div className="acct-id">
          <p>
            <strong>{profile.username}</strong>
            <span>
              {profile.passkey_count} {profile.passkey_count === 1 ? 'passkey' : 'passkeys'}, no password
            </span>
          </p>
          <button type="button" className="plain" disabled={!!busy} onClick={onSignOut}>
            {busy ? (
              <>
                <Lanternwing moving />
                {busy}
              </>
            ) : (
              <>
                <LogOut size={16} aria-hidden="true" />
                Sign out
              </>
            )}
          </button>
        </div>
      </div>

      {error && (
        <p className="error acct-error" role="alert">
          {error}
        </p>
      )}

      {unseenGift && (
        <aside className="acct-gift-arrival" role="status" aria-label="Gifted Pro pass">
          <div className="acct-gift-body">
            <p className="acct-gift-kicker">
              <Gift size={15} aria-hidden="true" />
              Pro pass received
            </p>
            <h2>
              {unseenGift.from_handle ? (
                <>
                  <strong>@{unseenGift.from_handle}</strong> gifted you{' '}
                  <em>{unseenGift.period === 'yearly' ? 'a year of Pro.' : 'a month of Pro.'}</em>
                </>
              ) : (
                <>
                  Someone gifted you{' '}
                  <em>{unseenGift.period === 'yearly' ? 'a year of Pro.' : 'a month of Pro.'}</em>
                </>
              )}
            </h2>
            {unseenGift.note && <blockquote className="acct-gift-note">“{unseenGift.note}”</blockquote>}
            <p className="acct-gift-meta">
              All Pro limits are open{unseenGiftUntil ? ` until ${unseenGiftUntil}` : ''}. One-time gift, never renews.
            </p>
          </div>
          <button type="button" className="acct-gift-ok" onClick={() => dismissGift(unseenGift.id)}>
            Got it
          </button>
        </aside>
      )}

      <div className={'vista' + (isPro ? ' is-pro' : '')}>
        <div className="vista-scene">
          <div className="vista-art" aria-hidden="true" />
          <div className="vista-shade" aria-hidden="true" />
          <Ceiling
            here={isPro ? 'pro' : isStarter ? 'start' : 'free'}
            starter={isStarter}
            upgradeHref={upgradeHref}
          />
          <div className="vista-copy">
            <h2>{isPro ? 'Buraq Pro' : 'Free account'}</h2>
            <p className="vista-size">
              <strong>
                <Roll value={size} />
                <small>{unit}</small>
              </strong>
              <span>per transfer</span>
            </p>
            <p className="vista-note">
              {isPro
                ? 'Full size on every link, from the browser, desktop app and command line.'
                : isStarter
                    ? `Rises to ${gbText(free.size)} on its own after your first week. Free forever.`
                    : 'Guaranteed size, even at busy times. Free forever.'}
            </p>
            <a className="vista-send" href="/" onClick={(e) => follow(e, '/')}>
              <Send size={16} aria-hidden="true" />
              Send files
            </a>
          </div>
        </div>
        <dl className="vista-facts">
          <div>
            <dt>Links stay open</dt>
            <dd>
              {life} <small>{lifeUnit}</small>
            </dd>
          </div>
          <div>
            <dt>Downloads per link</dt>
            <dd>{downloadsCount(quota.max_downloads)}</dd>
          </div>
          <div>
            <dt>Uploads in progress</dt>
            <dd>
              {profile.active_uploads} <small>of {quota.active_uploads}</small>
            </dd>
          </div>
          {profile.remaining_creates_this_hour !== undefined && (
            <div>
              <dt>New links this hour</dt>
              <dd>
                {profile.remaining_creates_this_hour} <small>left</small>
              </dd>
            </div>
          )}
        </dl>
      </div>

      <div className="acct-body">
        <section className="room" aria-labelledby="room-title">
          <h2 id="room-title">
            Room <em>to share</em>
          </h2>
          <Gauge
            title="Active sharing space"
            left={profile.remaining_live_bytes}
            total={quota.live_bytes}
            used={
              spaceUsed > 0
                ? `${humanSize(spaceUsed)} held by open links. Close one to free its space.`
                : 'No open links are using space.'
            }
            note={isStarter ? `${gbText(free.activeGB)} after week one` : ''}
          />
          <Gauge
            title="Uploads in 24 hours"
            left={profile.remaining_daily_bytes}
            total={quota.daily_bytes}
            used={
              dayUsed > 0
                ? `${humanSize(dayUsed)} sent in the last 24 hours. It returns as each upload ages out.`
                : 'Nothing sent in the last 24 hours.'
            }
            note={isStarter ? `${gbText(free.dailyGB)} after week one` : ''}
          />
        </section>

        {isPro ? (
          <aside className="climb is-member" aria-labelledby="climb-title">
            <div className="climb-head">
              <h2 id="climb-title">
                All limits <em>open.</em>
              </h2>
              <p>Thank you. Your membership keeps Buraq running, with generous free limits and no ads.</p>
            </div>
            {proUntil && proEnding && (
              <p className="climb-warn" role="status">
                Your Pro period ends {proEnding.phrase}, on {proUntil}. To keep Pro without a break,{' '}
                <a href={marketingOrigin + '/terms/#pro'} target="_blank" rel="noopener noreferrer">
                  pay again the same way
                </a>{' '}
                before then.
              </p>
            )}
            <dl className="climb-table is-single">
              <div>
                <dt>Works in</dt>
                <dd>Browser, desktop and CLI</dd>
              </div>
              <div>
                <dt>Uploads at once</dt>
                <dd>{quota.active_uploads}</dd>
              </div>
              {proUntil && (
                <div>
                  <dt>Pro until</dt>
                  <dd>{proUntil}</dd>
                </div>
              )}
              <div>
                <dt>{proUntil ? 'When Pro ends' : 'If you cancel'}</dt>
                <dd>Open links keep their expiry</dd>
              </div>
            </dl>
            <a className="climb-cta" href={upgradePath} onClick={(e) => follow(e, upgradePath)}>
              {proUntil ? 'Pro details' : 'Manage billing'}
              <ArrowUpRight size={18} aria-hidden="true" />
            </a>
            <p className="climb-foot">
              {sellsPro && (
                <a href={giftPath} onClick={(e) => follow(e, giftPath)}>
                  Gift Pro to a handle
                </a>
              )}
              {proUntil && !proEnding && (
                <span>
                  To add time,{' '}
                  <a href={marketingOrigin + '/terms/#pro'} target="_blank" rel="noopener noreferrer">
                    pay again the same way
                  </a>
                  .
                </span>
              )}
            </p>
          </aside>
        ) : sellsPro && (
          <aside className="climb" aria-labelledby="climb-title">
            <div className="climb-head">
              <h2 id="climb-title">
                Climb <em>to Pro.</em>
              </h2>
              <PeriodSwitch name="account-period" period={period} onChange={setPeriod} />
            </div>
            <p className="climb-price">
              <strong>
                <Roll value={money(yearly ? proBilling.yearlyMonthly : proBilling.monthly, proBilling.currency)} />
              </strong>
              <span>
                a month
                <small>{yearly ? `${money(proBilling.yearly, proBilling.currency)} billed yearly` : 'Billed monthly'}</small>
              </span>
            </p>
            <dl className="climb-table">
              <Step name="Per transfer" from={humanSize(quota.max_transfer_bytes)} to={`${gbText(pro.size)}`} />
              <Step name="Links stay open" from={`${life} ${lifeUnit}`} to={`${pro.days} days`} />
              <Step name="Sharing space" from={humanSize(quota.live_bytes)} to={gbText(pro.activeGB)} />
              <Step name="In 24 hours" from={humanSize(quota.daily_bytes)} to={humanSize(pro.dailyGB * 1e9)} />
              <Step
                name="Downloads per link"
                from={downloadsCount(quota.max_downloads)}
                to={downloadsCount(pro.downloads)}
              />
            </dl>
            <a className="climb-cta" href={upgradeHref} onClick={(e) => follow(e, upgradeHref)}>
              Upgrade to Pro
              <ArrowRight size={18} aria-hidden="true" />
            </a>
            <p className="climb-foot">
              <a href={giftPath} onClick={(e) => follow(e, giftPath)}>
                Gift Pro to a handle
              </a>
              <button type="button" aria-haspopup="dialog" onClick={onCompare}>
                Compare plans
              </button>
            </p>
          </aside>
        )}
      </div>

      <AccountSecurity profile={profile} onChange={onChange} />

      <div className="acct-leave">
        <p>Deleting your account closes your open links and removes your passkeys.</p>
        <button
          type="button"
          className="plain danger"
          aria-haspopup="dialog"
          onClick={() => setDeleting(true)}
        >
          Delete account
        </button>
      </div>
      {deleting && (
        <DeleteAccountDialog
          profile={profile}
          onDismiss={() => setDeleting(false)}
          onDeleted={onDeleted}
        />
      )}
    </section>
  );
}

function Step({ name, from, to }: { name: string; from: string; to: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>
        <span className="visually-hidden">from </span>
        <s>{from}</s>
        <ArrowRight size={13} aria-hidden="true" />
        <span className="visually-hidden"> to </span>
        <strong>{to}</strong>
      </dd>
    </div>
  );
}
