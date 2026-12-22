// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { CSSProperties } from 'react';
import { downloadsCount } from '../lib/downloads';
import { gbText, type Terms } from '../lib/plans';
import { humanSize, leftOf } from '../lib/size';
import '../styles/account.css';

export interface PlanAmounts {
  transfer: number;
  minutes: number;
  downloads: number;
  /** Bytes open links may hold at once, and what is left of them for a signed-in account. */
  live: number;
  liveLeft?: number | null;
  /** Bytes that may be uploaded in 24 hours, and what is left. */
  daily: number;
  dailyLeft?: number | null;
  /** Other people one transfer can be delivered to. */
  people: number;
  toSelf: boolean;
}

/** The figures of a plan nobody is signed in to, such as a guest's. */
export function planAmounts(terms: Terms): PlanAmounts {
  return {
    transfer: terms.size * 1e9,
    minutes: terms.days * 1440,
    downloads: terms.downloads,
    live: terms.activeGB * 1e9,
    daily: terms.dailyGB * 1e9,
    people: terms.inbox,
    toSelf: terms.toSelf,
  };
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
function lifetime(minutes: number) {
  const [value, unit] =
    // A day and a bit reads better in hours.
    minutes >= 2880 || minutes === 1440 ? [minutes / 1440, 'day'] : minutes >= 60 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${number.format(value)} ${unit}${value === 1 ? '' : 's'}`;
}
const inboxes = (people: number, toSelf: boolean) =>
  people > 0 ? `Up to ${people} ${people === 1 ? 'person' : 'people'}` : toSelf ? 'Your devices' : 'No';

interface Row {
  name: string;
  yours: string;
  pro?: string;
  total?: number;
  left?: number | null;
}

/** What an account can send, how much of it is in use, and what Pro would make of it. The line
 * under a row that runs out is its meter. */
export function PlanTable({ plan, amounts, pro }: { plan: string; amounts: PlanAmounts; pro?: Terms }) {
  const rows: Row[] = [
    { name: 'Per transfer', yours: humanSize(amounts.transfer), pro: pro && gbText(pro.size) },
    { name: 'Links stay open', yours: lifetime(amounts.minutes), pro: pro && lifetime(pro.days * 1440) },
    { name: 'Downloads per link', yours: downloadsCount(amounts.downloads), pro: pro && downloadsCount(pro.downloads) },
    { name: 'Deliver to inboxes', yours: inboxes(amounts.people, amounts.toSelf), pro: pro && inboxes(pro.inbox, pro.toSelf) },
    {
      name: 'Shared at once',
      yours: humanSize(amounts.live),
      pro: pro && gbText(pro.activeGB),
      total: amounts.live,
      left: amounts.liveLeft,
    },
    {
      name: 'Sent in 24 hours',
      yours: humanSize(amounts.daily),
      pro: pro && gbText(pro.dailyGB),
      total: amounts.daily,
      left: amounts.dailyLeft,
    },
  ];
  return (
    <div className={'plan-table' + (pro ? ' has-pro' : '')} role="table" aria-label="What this plan holds">
      <div role="row">
        <span role="columnheader">
          <span className="visually-hidden">Limit</span>
        </span>
        <span role="columnheader">{plan}</span>
        {pro && <span role="columnheader">Pro</span>}
      </div>
      {rows.map((row) => {
        const metered = !!row.total && row.left !== null && row.left !== undefined;
        const usedBytes = metered ? Math.max(0, row.total! - row.left!) : 0;
        const used = metered ? Math.min(1, usedBytes / row.total!) : 0;
        return (
          <div role="row" key={row.name} className={used > 0.85 ? 'is-low' : undefined}>
            <span role="rowheader">
              {row.name}
              {metered && (
                <small>
                  {used > 0.85
                    ? `${leftOf(row.left!, row.total!).join(' ')} left`
                    : usedBytes > 0
                      ? `${humanSize(usedBytes)} used`
                      : 'None used'}
                </small>
              )}
            </span>
            <span role="cell">{row.yours}</span>
            {pro && <span role="cell">{row.pro}</span>}
            {used > 0 && <i aria-hidden="true" style={{ '--used': String(used) } as CSSProperties} />}
          </div>
        );
      })}
    </div>
  );
}
