// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef } from 'react';
import { ArrowRight, ArrowUpRight, X } from 'lucide-react';
import type { AccountProfile } from '../lib/api';
import type { LimitNotice } from '../lib/limit-notice';
import { follow } from '../lib/navigation';
import { upgradePath } from '../lib/billing';
import { gbText, money, usePlans, type PlanTerms, type Terms } from '../lib/plans';
import { humanSize } from '../lib/size';
import { Lanternwing } from './Lanternwing';
import '../styles/plans.css';
import { downloadsCount } from '../lib/downloads';

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function linkLifetime(minutes: number) {
  if (minutes >= 1440) return `${number.format(minutes / 1440)} days`;
  if (minutes >= 60) return `${number.format(minutes / 60)} hours`;
  return `${minutes} minutes`;
}

export function planName(profile: AccountProfile | null) {
  if (!profile) return 'Guest';
  if (profile.tier === 'pro') return 'Pro';
  return profile.is_new ? 'Free · First week' : 'Free';
}

/** "from $8 a month", or nothing when this server does not sell Pro. */
export function proFrom(plans: PlanTerms | null) {
  const billing = plans?.proBilling;
  return billing ? `from ${money(billing.yearlyMonthly, billing.currency)} a month` : '';
}

export function PlanNudge({ profile, onCompare }: {
  profile: AccountProfile | null;
  onCompare: () => void;
}) {
  const plans = usePlans();
  if (profile?.tier === 'pro' || !plans) return null;
  const { pro, free } = plans;
  const offerPro = !!profile && !!pro;
  if (!offerPro && !free) return null;
  return (
    <button type="button" className={'plan-nudge' + (offerPro ? ' is-pro' : '')} aria-haspopup="dialog" onClick={onCompare}>
      <span className="plan-nudge-icon">
        <ArrowUpRight size={18} aria-hidden="true" />
      </span>
      <span>
        <strong>{offerPro ? 'Explore Buraq Pro' : 'Increase limits for free'}</strong>
        <span className="plan-nudge-note">
          {offerPro
            ? `${gbText(pro.size)} transfers · ${pro.days}-day links${pro.inbox ? ' · inbox delivery' : ''}`
            : `${free!.days}-day links · ${downloadsCount(free!.downloads).toLowerCase()} downloads per link`}
        </span>
      </span>
      <ArrowRight size={17} className="plan-nudge-arrow" aria-hidden="true" />
    </button>
  );
}

export function AccountPlan({ profile, onCompare, previewPro }: {
  profile: AccountProfile | null;
  onCompare: () => void;
  previewPro?: boolean;
}) {
  const plans = usePlans();
  const currentPro = profile?.tier === 'pro' ? profile : null;
  const showPro = (!!profile || !!previewPro) && !!plans?.pro;
  const terms: Terms | undefined = showPro ? plans?.pro : plans?.free;
  if (!terms && !currentPro) return <aside className="account-print is-empty" aria-hidden="true" />;
  const quota = currentPro?.quota;
  const rows: [string, string][] = [
    [linkLifetime(quota?.max_ttl_minutes ?? terms!.days * 1440), 'links stay open'],
    [downloadsCount(quota?.max_downloads ?? terms!.downloads), 'downloads per link'],
    [humanSize(quota?.live_bytes ?? terms!.activeGB * 1e9), 'shared at once'],
    [String(quota?.active_uploads ?? terms!.uploads), 'uploads at the same time'],
  ];
  if (showPro && plans?.pro?.inbox) rows.push(['Encrypted', 'inbox delivery']);
  return (
    <aside className={'account-print' + (showPro ? ' plan-print-pro' : '')} aria-labelledby="account-plan-title">
      <div className="account-art" aria-hidden="true">
        <span className="print-mark">
          <Lanternwing /> Buraq
        </span>
      </div>
      <div className="plan-print-body">
        <p className="plan-print-label">
          <span id="account-plan-title">{showPro ? 'Buraq Pro' : 'Free account'}</span>
          <span>{currentPro ? 'Your plan' : showPro ? proFrom(plans) : 'free, always'}</span>
        </p>
        <p className="plan-print-size">
          <strong>{humanSize(quota?.max_transfer_bytes ?? terms!.size * 1e9)}</strong>
          <span>
            per transfer
            {!showPro && plans?.firstWeek && <small>{gbText(plans.firstWeek.size)} in your first week</small>}
          </span>
        </p>
        <dl className="plan-print-rows">
          {rows.map(([value, label]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {!currentPro && !previewPro && (
          <button className="plan-print-link" type="button" aria-haspopup="dialog" onClick={onCompare}>
            {showPro ? 'Compare Free and Pro' : 'Compare with no account'}
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        )}
      </div>
    </aside>
  );
}

interface PlanCardData {
  name: string;
  size: string;
  fromSize?: string;
  lifetime: string;
  downloads: number;
  space: string;
  inbox: string;
  note: string;
}

function PlanCompare({ current, next }: { current: PlanCardData; next: PlanCardData }) {
  const rows: [string, string, string][] = [
    ['Per transfer', current.size, next.fromSize ? `${next.fromSize} → ${next.size}` : next.size],
    ['Link lifetime', `Up to ${current.lifetime}`, `Up to ${next.lifetime}`],
    ['Downloads per link', downloadsCount(current.downloads), downloadsCount(next.downloads)],
    ['Active sharing space', current.space, next.space],
    ['Deliver to inboxes', current.inbox, next.inbox],
  ];
  return (
    <table className="plan-compare">
      <thead>
        <tr>
          <th scope="col"><span className="visually-hidden">Limit</span></th>
          <th scope="col">{current.name}<small>Now</small></th>
          <th scope="col" className="is-next">{next.name}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, now, then]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{now}</td>
            <td className="is-next">{then}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const inboxReach = (terms?: Terms) =>
  terms?.inbox ? `Up to ${terms.inbox} people` : terms?.toSelf ? 'Your own devices' : 'Receive only';

export function PlanDialog({ profile, notice, returnToSend, showPro, onDismiss }: {
  profile: AccountProfile | null;
  notice?: LimitNotice;
  returnToSend: boolean;
  showPro?: boolean;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const plans = usePlans();
  const { anonymous, firstWeek, free, pro, proBilling } = plans ?? {};
  const offeringPro = (!!profile || !!showPro) && !!pro;
  const compare = !!plans && profile?.tier !== 'pro' && (!notice || notice.comparePlans) && (offeringPro || !!free);
  const heading = notice?.title ?? (offeringPro ? 'Room for the big ones' : 'Increase limits for free');
  const detail = notice?.detail ?? (offeringPro
    ? 'Bigger transfers, longer links and encrypted inbox delivery. Pro is also what keeps Buraq free for everyone else.'
    : 'Create a free account for longer links and more downloads from day one.');
  useEffect(() => {
    const open = () => {
      if (document.getElementById('boot-screen')) return;
      observer.disconnect();
      if (dialog.current && !dialog.current.open) {
        dialog.current.showModal();
        title.current?.focus();
      }
    };
    const observer = new MutationObserver(open);
    observer.observe(document.body, { childList: true });
    open();
    return () => observer.disconnect();
  }, []);

  const guest = anonymous ?? free;
  const current: PlanCardData | null = profile ? {
    name: planName(profile),
    size: humanSize(profile.quota.max_transfer_bytes),
    lifetime: linkLifetime(profile.quota.max_ttl_minutes),
    downloads: profile.quota.max_downloads,
    space: humanSize(profile.quota.live_bytes),
    inbox: profile.max_delivery_recipients
      ? `Up to ${profile.max_delivery_recipients} people`
      : profile.deliver_to_self
        ? 'Your own devices'
        : 'Receive only',
    note: profile.is_new && free
      ? `Your plan stays free. Its transfer limit rises on its own to ${gbText(free.size)} after your first week.`
      : 'Your plan stays free, with steady limits.',
  } : guest ? {
    name: 'Guest',
    size: gbText(guest.size),
    lifetime: linkLifetime(guest.days * 1440),
    downloads: guest.downloads,
    space: gbText(guest.activeGB),
    inbox: 'None',
    note: 'Guest limits can drop when shared capacity is busy.',
  } : null;
  const next: PlanCardData | null = offeringPro ? {
    name: 'Pro',
    size: gbText(pro!.size),
    lifetime: linkLifetime(pro!.days * 1440),
    downloads: pro!.downloads,
    space: gbText(pro!.activeGB),
    inbox: inboxReach(pro),
    note: `Up to ${pro!.uploads} transfers at once, ${pro!.parallel} pieces uploading side by side, and first place in line when the service is busy.`,
  } : free ? {
    name: 'Free account',
    size: gbText(free.size),
    fromSize: firstWeek && firstWeek.size !== free.size ? gbText(firstWeek.size) : undefined,
    lifetime: linkLifetime(free.days * 1440),
    downloads: free.downloads,
    space: firstWeek && firstWeek.activeGB !== free.activeGB ? `${gbText(firstWeek.activeGB)} → ${gbText(free.activeGB)}` : gbText(free.activeGB),
    inbox: free.toSelf ? 'Your own devices' : 'Receive',
    note: `Larger transfers, more space and no person check after ${plans?.firstWeekDays ?? 7} days.`,
  } : null;

  return (
    <dialog
      ref={dialog}
      className={'app-dialog plan-dialog' + (compare ? ' plan-dialog-compare' : '')}
      aria-labelledby="plan-dialog-title"
      aria-describedby="plan-dialog-detail"
      onClose={onDismiss}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialog.current?.close();
      }}
    >
      <div className="plan-dialog-layout">
        <header className="plan-dialog-intro">
          <button className="icon-button plan-close" type="button" aria-label="Close dialog" onClick={() => dialog.current?.close()}>
            <X size={21} aria-hidden="true" />
          </button>
          {compare && !notice && <p className="plan-eyebrow">{offeringPro ? 'Buraq Pro' : 'Free account'}</p>}
          <h2 id="plan-dialog-title" ref={title} tabIndex={-1}>{heading}</h2>
          <p id="plan-dialog-detail">{detail}</p>
        </header>
        {compare && current && next && (
          <div className="plan-dialog-scroll">
            <section className={'plan-hero' + (offeringPro ? ' is-pro' : '')} aria-label={next.name}>
              <div className="plan-hero-art" aria-hidden="true">
                <svg viewBox="0 0 300 160" preserveAspectRatio="none">
                  <path d="M-10 150 C70 150 100 70 160 82 S240 112 310 26" />
                </svg>
                <span className="plan-hero-flyer">
                  <Lanternwing withGlow={false} />
                </span>
              </div>
              <p className="plan-hero-size">
                <strong>
                  {next.fromSize && (
                    <span className="plan-hero-ramp">
                      {next.fromSize} <ArrowRight size={20} aria-hidden="true" />
                      <span className="visually-hidden"> rising to </span>
                    </span>
                  )}
                  {next.size}
                </strong>
                <span>per transfer</span>
              </p>
              <p className="plan-hero-price">
                {offeringPro && proBilling ? (
                  <>
                    <strong>{money(proBilling.yearlyMonthly, proBilling.currency)}</strong> a month, billed yearly ({money(proBilling.yearly, proBilling.currency)}), or {money(proBilling.monthly, proBilling.currency)} monthly
                  </>
                ) : (
                  <><strong>Free</strong>, always</>
                )}
              </p>
              <p className="plan-hero-note">{next.note}</p>
            </section>
            <PlanCompare current={current} next={next} />
            <p className="plan-compare-note">{current.note}</p>
          </div>
        )}
        <footer className="plan-dialog-actions">
          {!compare && (
            <button
              className="primary"
              type="button"
              aria-label={returnToSend ? 'Back to transfer' : undefined}
              onClick={() => dialog.current?.close()}
            >
              {returnToSend ? 'Back' : 'Close'}
            </button>
          )}
          {compare && (offeringPro ? (
            <a className="primary" href={upgradePath} onClick={(event) => {
              follow(event, upgradePath, { returnToSend });
              if (event.defaultPrevented) dialog.current?.close();
            }}>
              Continue to checkout <ArrowRight size={17} aria-hidden="true" />
            </a>
          ) : returnToSend ? (
            <a className="primary" href="/account" onClick={(event) => {
              follow(event, '/account', { returnToSend: true });
              if (event.defaultPrevented) dialog.current?.close();
            }}>
              Create free account <ArrowRight size={17} aria-hidden="true" />
            </a>
          ) : (
            <button className="primary" type="button" onClick={() => {
              dialog.current?.close();
              document.querySelector<HTMLElement>('#identity, .identity-form .primary')?.focus();
            }}>
              Continue with Free <ArrowRight size={17} aria-hidden="true" />
            </button>
          ))}
        </footer>
      </div>
    </dialog>
  );
}
