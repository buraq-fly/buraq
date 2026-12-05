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


/** The plan as a ticket. Its stub is the price, and it comes away once the account is on Pro. */
export function BoardingPass({ profile, period, proUntil, boarded, fresh, status }: {
  profile: AccountProfile;
  period: BillingPeriod | null;
  proUntil?: string | null;
  boarded: boolean;
  fresh: boolean;
  status: string;
}) {
  const plans = usePlans();
  const pro = plans?.pro ?? none;
  const proBilling = plans?.proBilling ?? noPrice;
  const yearly = period === 'yearly';
  const untilLabel = formatProDate(proUntil, 'medium');
  const fields: [string, string][] = [
    ['Links stay open', `${pro.days} days`],
    ['Downloads per link', downloadsCount(pro.downloads)],
    ['Sharing space', gbText(pro.activeGB)],
    ['In 24 hours', humanSize(pro.dailyGB * 1e9)],
    ['Uploads at once', String(pro.uploads)],
  ];
  return (
    <aside
      className={'pass' + (boarded ? ' boarded' : '') + (fresh ? ' fresh' : '')}
      aria-label="Buraq Pro allowances"
    >
      <div className="pass-main">
        <div className="pass-scene" aria-hidden="true">
          <svg viewBox="0 0 520 190" preserveAspectRatio="none">
            <path d="M-10 176 C90 176 120 60 214 78 S360 150 530 34" />
          </svg>
          <div className="pass-flyer">
            <Lanternwing mode="idle" withGlow={false} />
          </div>
        </div>
        <div className="pass-body">
          <div className="pass-route">
            {boarded ? (
              <p className="pass-whole">
                <span>Every transfer, up to</span>
                <strong>{humanSize(profile.quota.max_transfer_bytes)}</strong>
              </p>
            ) : (
              <>
                <p>
                  <span>Today</span>
                  <strong>{humanSize(profile.quota.max_transfer_bytes)}</strong>
                </p>
                <i aria-hidden="true" />
                <p>
                  <span>Buraq Pro</span>
                  <strong>{gbText(pro.size)}</strong>
                </p>
              </>
            )}
          </div>
          <dl className="pass-fields">
            <div className="pass-holder">
              <dt>Account</dt>
              <dd>{profile.username}</dd>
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
            {period ? (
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
              <span>{yearly ? 'One year' : 'One month'}</span>
              <strong className="pass-price">
                <Roll value={money(yearly ? proBilling.yearly : proBilling.monthly, proBilling.currency)} />
              </strong>
            </p>
            <p className="pass-end">
              <span>If you cancel</span>
              <b>Open links keep their expiry</b>
            </p>
          </>
        )}
      </div>
    </aside>
  );
}
