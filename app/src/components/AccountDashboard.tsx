// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type RefObject } from 'react';
import type { AccountProfile } from '../lib/api';
import { acknowledgeGift, giftPath, upgradePath } from '../lib/billing';
import { billingQuery } from '../lib/billing-queries';
import { formatProDate, proEndingSoon } from '../lib/dates';
import { follow } from '../lib/navigation';
import { marketingOrigin } from '../lib/origins';
import { gbText, money, usePlans } from '../lib/plans';
import { AccountSecurity } from './AccountSecurity';
import { Confetti } from './Confetti';
import { DeleteAccountDialog } from './DeleteAccountDialog';
import { PlanTable } from './PlanTable';
import '../styles/account.css';

interface Props {
  profile: AccountProfile;
  headingRef: RefObject<HTMLHeadingElement | null>;
  busy: string;
  error: string;
  onSignOut: () => void;
  onDeleted: () => void;
  onChange: () => Promise<void>;
}

export function AccountDashboard({ profile, headingRef, busy, error, onSignOut, onDeleted, onChange }: Props) {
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
  const billing = plans?.proBilling;
  const isPro = profile.tier === 'pro';
  const isStarter = !isPro && !!profile.is_new;
  const proUntil = isPro ? formatProDate(profile.pro_until, 'long') : null;
  const proEnding = isPro ? proEndingSoon(profile.pro_until) : null;
  const gift = profile.unseen_gift && profile.unseen_gift.id !== dismissedGift ? profile.unseen_gift : null;
  const giftUntil = gift ? formatProDate(gift.ends_at, 'long') : null;
  const { quota } = profile;
  const payAgain = (
    <a href={marketingOrigin + '/terms/#pro'} target="_blank" rel="noopener noreferrer">
      pay again the same way
    </a>
  );

  return (
    <section className="acct" aria-labelledby="account-heading">
      {gift && <Confetti />}
      <header className="acct-head">
        <div>
          <h1 id="account-heading" ref={headingRef} tabIndex={-1}>
            @{profile.username}
          </h1>
          <p>{isPro ? (proUntil ? `Pro until ${proUntil}` : 'Pro') : 'Free account'}</p>
        </div>
        <button type="button" className="plain acct-button" disabled={!!busy} onClick={onSignOut}>
          {busy || 'Sign out'}
        </button>
      </header>

      {error && (
        <p className="error acct-notice" role="alert">
          {error}
        </p>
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

      <section className="acct-section" aria-labelledby="plan-title">
        <h2 id="plan-title">Your plan</h2>
        <div>
          <PlanTable
            plan={isPro ? 'Pro' : isStarter ? 'First week' : 'Free'}
            amounts={{
              transfer: quota.max_transfer_bytes,
              minutes: quota.max_ttl_minutes,
              downloads: quota.max_downloads,
              live: quota.live_bytes,
              liveLeft: profile.remaining_live_bytes,
              daily: quota.daily_bytes,
              dailyLeft: profile.remaining_daily_bytes,
              people: profile.max_delivery_recipients ?? 0,
              toSelf: !!profile.deliver_to_self,
            }}
            pro={!isPro && billing ? plans?.pro : undefined}
          />
          {proUntil && proEnding && (
            <p className="acct-warn" role="status">
              Pro ends {proEnding.phrase}, on {proUntil}. To keep it without a break, <span className="acct-text">{payAgain}</span>{' '}
              before then.
            </p>
          )}
          {isPro ? (
            <div className="acct-pro">
              <p className="acct-text">
                {proUntil && !proEnding ? (
                  <>It doesn’t renew by itself. To add time, {payAgain}.</>
                ) : (
                  'Pro pays for the servers everyone uses. Thank you.'
                )}
              </p>
              <div>
                {billing && (
                  <a className="plain" href={giftPath} onClick={(e) => follow(e, giftPath)}>
                    Gift Pro
                  </a>
                )}
                <a className="plain acct-button" href={upgradePath} onClick={(e) => follow(e, upgradePath)}>
                  {proUntil ? 'Pro details' : 'Manage billing'}
                </a>
              </div>
            </div>
          ) : (
            <>
              {isStarter && plans?.free && (
                <p className="acct-text acct-week">
                  After your first week this goes up by itself, to {gbText(plans.free.size)} per transfer.
                </p>
              )}
              {billing && (
                <div className="acct-pro">
                  <p className="acct-text">
                    Pro is {money(billing.monthly, billing.currency)} a month, or {money(billing.yearly, billing.currency)} a
                    year. It’s what pays for the servers.
                  </p>
                  <div>
                    <a className="plain" href={giftPath} onClick={(e) => follow(e, giftPath)}>
                      Gift Pro
                    </a>
                    <a className="primary" href={upgradePath} onClick={(e) => follow(e, upgradePath)}>
                      Get Pro
                    </a>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      <AccountSecurity profile={profile} onChange={onChange} />

      <section className="acct-section" aria-labelledby="leave-title">
        <h2 id="leave-title">Delete account</h2>
        <div className="acct-row">
          <span className="acct-text">Closes your open links and removes your passkeys. It can’t be undone.</span>
          <button type="button" className="plain danger" aria-haspopup="dialog" onClick={() => setDeleting(true)}>
            Delete
          </button>
        </div>
      </section>
      {deleting && (
        <DeleteAccountDialog profile={profile} onDismiss={() => setDeleting(false)} onDeleted={onDeleted} />
      )}
    </section>
  );
}
