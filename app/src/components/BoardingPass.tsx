// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { AccountProfile } from '../lib/api';
import type { BillingPeriod } from '../lib/billing';
import { formatProDate } from '../lib/dates';
import { gbText, money, usePlans } from '../lib/plans';
import { humanSize } from '../lib/transfers';
import { Lanternwing } from './Lanternwing';
import { Roll } from './Pricing';
import { downloadsCount } from '../lib/downloads';

const none = { size: 0, days: 0, downloads: 0, dailyGB: 0, activeGB: 0, uploads: 0, inbox: 0, parallel: 0 };
const noPrice = { monthly: 0, yearly: 0, yearlyMonthly: 0, discountPercent: 0, currency: 'USD' };


export interface GiftPassView {
  recipient: string;
  verified: boolean;
  from: string | null;
  note: string;
  issuedUntil?: string | null;
  queued?: boolean;
}

/** The plan as a ticket. Its stub is the price, and it comes away once the pass is issued. */
export function BoardingPass({ profile, period, proUntil, boarded, fresh, status, gift }: {
  profile?: AccountProfile | null;
  period: BillingPeriod | null;
  proUntil?: string | null;
  boarded: boolean;
  fresh: boolean;
  status: string;
  gift?: GiftPassView;
}) {
  const plans = usePlans();
  const pro = plans?.pro ?? none;
  const proBilling = plans?.proBilling ?? noPrice;
  const yearly = period === 'yearly';
  const untilLabel = formatProDate(gift?.issuedUntil ?? proUntil, 'medium');
  const fields: [string, string][] = [
    ['Links stay open', `${pro.days} days`],
    ['Downloads per link', downloadsCount(pro.downloads)],
    ['Sharing space', gbText(pro.activeGB)],
    ['In 24 hours', humanSize(pro.dailyGB * 1e9)],
    ['Uploads at once', String(pro.uploads)],
  ];
  const cleanRecipient = gift?.recipient.trim().replace(/^@+/, '') ?? '';
  const cleanNote = gift?.note.trim() ?? '';

  return (
    <aside
      className={
        'pass' +
        (gift ? ' is-gift' : '') +
        (boarded ? ' boarded' : '') +
        (fresh ? ' fresh' : '')
      }
      aria-label={gift ? 'Buraq Pro gift pass' : 'Buraq Pro allowances'}
    >
      <div className="pass-main">
        <div className="pass-scene" aria-hidden="true">
          <svg viewBox="0 0 520 190" preserveAspectRatio="none">
            <path d="M-10 176 C90 176 120 60 214 78 S360 150 530 34" />
          </svg>
          <div className="pass-flyer">
            <Lanternwing mode="idle" withGlow={false} />
          </div>
          {gift && (
            <span className="pass-tag">
              {boarded ? 'Issued pass' : 'Gift pass'}
            </span>
          )}
        </div>
        <div className="pass-body">
          <div className="pass-route">
            {gift ? (
              <p className="pass-whole pass-gift-to">
                <span>
                  {gift.from ? `From @${gift.from}` : 'From a friend'}
                  {' · '}
                  Buraq Pro ({gbText(pro.size)})
                </span>
                <strong className={cleanRecipient ? '' : 'is-placeholder'}>
                  {cleanRecipient ? `@${cleanRecipient}` : '@their-handle'}
                  {gift.verified && <em className="pass-verified" aria-label="Verified handle">✓</em>}
                </strong>
              </p>
            ) : boarded && profile ? (
              <p className="pass-whole">
                <span>Every transfer, up to</span>
                <strong>{humanSize(profile.quota.max_transfer_bytes)}</strong>
              </p>
            ) : (
              <>
                <p>
                  <span>Today</span>
                  <strong>{profile ? humanSize(profile.quota.max_transfer_bytes) : '15 GB'}</strong>
                </p>
                <i aria-hidden="true" />
                <p>
                  <span>Buraq Pro</span>
                  <strong>{gbText(pro.size)}</strong>
                </p>
              </>
            )}
          </div>
          {gift && cleanNote && (
            <blockquote className="pass-note">“{cleanNote}”</blockquote>
          )}
          <dl className="pass-fields">
            <div className="pass-holder">
              <dt>{gift ? 'Recipient' : 'Account'}</dt>
              <dd>{gift ? (cleanRecipient ? `@${cleanRecipient}` : 'Any Buraq handle') : (profile?.username ?? '-')}</dd>
            </div>
            {fields.map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
      <div className="pass-stub">
        {boarded ? (
          <>
            <p>
              <span>Status</span>
              <strong>{status}</strong>
            </p>
            {gift ? (
              untilLabel ? (
                <p className="pass-end">
                  <span>{gift.queued ? 'Queued until' : 'Active until'}</span>
                  <strong>{untilLabel}</strong>
                </p>
              ) : null
            ) : period ? (
              <p className="pass-end">
                <span>Billed</span>
                <strong>{yearly ? 'Yearly' : 'Monthly'}</strong>
              </p>
            ) : untilLabel ? (
              <p className="pass-end">
                <span>Active until</span>
                <strong>{untilLabel}</strong>
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p>
              <span>{gift ? (yearly ? '1 year · one-time' : '1 month · one-time') : (yearly ? 'One year' : 'One month')}</span>
              <strong className="pass-price">
                <Roll value={money(yearly ? proBilling.yearly : proBilling.monthly, proBilling.currency)} />
              </strong>
            </p>
            <p className="pass-end">
              <span>{gift ? 'Renewal' : 'If you cancel'}</span>
              <b>{gift ? 'Never renews' : 'Open links keep their expiry'}</b>
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
