// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { billingQuery } from '../lib/query/web';
import { ArrowLeft, ArrowRight, ArrowUpRight, Gift, LockKeyhole, RefreshCw } from 'lucide-react';
import { getMe, type AccountProfile } from '../lib/api';
import {
  billingPortal,
  refreshBilling,
  startBilling,
  type BillingPeriod,
  type BillingStatus,
} from '../lib/billing';
import { formatProDate, proEndingSoon } from '../lib/dates';
import { follow } from '../lib/navigation';
import { marketingOrigin } from '../lib/origins';
import { gbText, money, usePlans, usePlansSettled } from '../lib/plans';
import { safeHttpsUrl } from '../lib/urls';
import { Confetti } from './Confetti';
import { GiftPage } from './GiftPage';
import { Lanternwing } from './Lanternwing';
import { ViewLoading } from './ViewLoading';
import { IntegrationFrame, type IntegrationMessage } from './IntegrationFrame';
import { BoardingPass } from './BoardingPass';
import { Roll } from './Pricing';
import '../styles/billing.css';

interface Props {
  profile: AccountProfile;
  initialPeriod: BillingPeriod;
  initialMode?: 'self' | 'gift';
  dark: boolean;
  onProfile: (profile: AccountProfile) => void;
}

type Step = 'choose' | 'starting' | 'payment' | 'verifying';
type Totals = { subtotal: number; tax: number; total: number; currency: string };

const displayTotal = (amount: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
const confirmationChecks = 11;
const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export function BillingPage({ profile, initialPeriod, initialMode = 'self', dark, onProfile }: Props) {
  const [mode, setMode] = useState<'self' | 'gift'>(initialMode);
  const client = useQueryClient();
  const billingQ = useQuery(billingQuery(profile.account_id));
  const billing = billingQ.data ?? null;
  const setBilling = (reply: BillingStatus) => client.setQueryData(billingQuery(profile.account_id).queryKey, reply);
  const [period, setPeriod] = useState<BillingPeriod>(initialPeriod);
  const [step, setStep] = useState<Step>('choose');
  const [actionError, setError] = useState('');
  // A billing load that failed with nothing to show is the page's error, until a retry starts.
  const loadFailed = !billing && billingQ.isError && !billingQ.isFetching;
  const error = actionError || (loadFailed ? 'Couldn’t load billing. Try again in a moment.' : '');
  const [statusMessage, setStatusMessage] = useState('');
  const [paymentPending, setPaymentPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [hasAttemptedPayment, setHasAttemptedPayment] = useState(false);
  const [portalUrl, setPortalUrl] = useState('');
  const [checkingPortal, setCheckingPortal] = useState(false);

  const [transaction, setTransaction] = useState<string | null>(null);
  const [paymentHeight, setPaymentHeight] = useState(490);
  const work = useRef<AbortController>(null);
  const frameHeading = useRef<HTMLHeadingElement>(null);
  const justUpgraded = useRef(false);

  const plans = usePlans();
  const plansSettled = usePlansSettled();
  const pro = plans?.pro ?? { size: 0, days: 0 };
  const proBilling = plans?.proBilling ?? { monthly: 0, yearly: 0, yearlyMonthly: 0, discountPercent: 0, currency: 'USD' };
  const dollars = (amount: number) => money(amount, proBilling.currency);
  const state = billing?.checkout?.state;
  const yearly = period === 'yearly';
  const price = yearly ? proBilling.yearly : proBilling.monthly;
  const annualSavings = proBilling.monthly * 12 - proBilling.yearly;
  const proActive = profile.tier === 'pro';
  const isStarter = !proActive && !!profile.is_new;
  const billingManaged = proActive || state === 'paused';
  const atPayment = step === 'payment';

  useEffect(
    () => () => {
      work.current?.abort();
    },
    [],
  );

  async function verify(repeat: boolean) {
    if (work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setStep('verifying');
    setError('');
    setStatusMessage('');
    if (repeat) setPaymentPending(true);
    try {
      const checks = repeat ? confirmationChecks : 1;
      for (let attempt = 0; attempt < checks; attempt++) {
        controller.signal.throwIfAborted();
        const reply = await refreshBilling(controller.signal);
        setBilling(reply);
        setPaymentPending(reply.payment_pending);
        const current = await getMe(controller.signal);
        if (current) onProfile(current);
        if (
          current?.tier === 'pro' ||
          reply.checkout?.state === 'canceled' ||
          reply.checkout?.state === 'paused'
        ) {
          setTransaction(null);
          setStep('choose');
          return;
        }
        if (!reply.payment_pending) {
          setStatusMessage(
            reply.checkout ? 'Your checkout is ready to resume.' : 'There’s no payment to confirm.',
          );
          return;
        }
        if (attempt + 1 < checks) await delay(6000);
      }
    } catch {
      if (!controller.signal.aborted) {
        setError('Couldn’t check your payment status. Try again in a moment.');
      }
    } finally {
      if (work.current === controller) work.current = null;
      if (!controller.signal.aborted) setStep('choose');
    }
  }

  async function openPayment() {
    if (!billing?.client_token || work.current) return;
    const controller = new AbortController();
    work.current = controller;
    setStep('starting');
    setLoaded(false);
    setPaymentHeight(490);
    setTotals(null);
    setError('');
    setStatusMessage('');
    try {
      const result = await startBilling(period, controller.signal);
      setHasAttemptedPayment(true);
      if (!result.transaction_id) {
        work.current = null;
        justUpgraded.current = true;
        void verify(true);
        return;
      }
      controller.signal.throwIfAborted();
      setTransaction(result.transaction_id);
      setStep('payment');
    } catch {
      if (!controller.signal.aborted) {
        setStep('choose');
        setError('Couldn’t open secure checkout. Try again in a moment.');
      }
    } finally {
      if (work.current === controller) work.current = null;
    }
  }

  function closePayment() {
    setTransaction(null);
    setStep('choose');
    setTotals(null);
    setError('');
  }

  function paymentMessage(message: IntegrationMessage) {
    if (!transaction) return;
    switch (message.event) {
      case 'totals':
        setTotals(message);
        break;
      case 'height':
        setPaymentHeight(message.height);
        break;
      case 'loaded':
        setLoaded(true);
        if (window.matchMedia('(max-width: 860px)').matches) frameHeading.current?.focus();
        break;
      case 'completed':
        setTransaction(null);
        justUpgraded.current = true;
        // Verify with Buraq's API before changing the account's status.
        void verify(true);
        break;
      case 'failed':
        closePayment();
        setError('Secure checkout couldn’t load. Try again in a moment.');
        break;
      case 'closed':
        closePayment();
    }
  }

  useEffect(() => {
    if (step !== 'payment' || loaded) return;
    const timer = window.setTimeout(() => {
      closePayment();
      setError('Secure checkout took too long to load. Try again.');
    }, 20000);
    return () => window.clearTimeout(timer);
  }, [step, loaded]);

  async function manage() {
    if (checkingPortal) return;
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    setCheckingPortal(true);
    setError('');
    try {
      const { url: served } = await billingPortal(AbortSignal.timeout(8000));
      // The tab shares this page's origin until it navigates, so only an HTTPS address may load.
      const url = safeHttpsUrl(served);
      if (!url) throw new Error('The billing portal address is not HTTPS.');
      if (tab) tab.location.href = url;
      else setPortalUrl(url);
    } catch {
      tab?.close();
      setError('Couldn’t open the billing portal. Try again in a moment.');
    } finally {
      setCheckingPortal(false);
    }
  }

  const cycle = billing?.checkout?.period;
  const activeGift = billing?.gifts_received?.[0] ?? null;
  const proUntilDate = formatProDate(profile.pro_until, 'long');
  const giftedPro = proActive && !cycle && !!activeGift;
  const manualPro = proActive && !cycle && !giftedPro && !!proUntilDate;
  const manualEnding = (manualPro || giftedPro) ? proEndingSoon(profile.pro_until) : null;
  const statusLabel =
    state === 'past_due'
      ? 'Payment attention needed'
      : state === 'paused'
        ? 'Paused'
        : manualEnding
          ? 'Ending soon'
          : 'Active';
  const backToAccount = (
    <a className="plain" href="/account" onClick={(e) => follow(e, '/account')}>
      <ArrowLeft size={16} aria-hidden="true" />
      Account
    </a>
  );

  if (mode === 'gift' && billing?.gifts_enabled) {
    return (
      <section className="bill">
        <div className="bill-nav">
          {backToAccount}
          {billing.environment === 'sandbox' && (
            <p className="bill-sandbox">Sandbox, test payments only</p>
          )}
        </div>
        <GiftPage
          embedded
          profile={profile}
          initialPeriod={period}
          dark={dark}
          onSwitchToSelf={() => setMode('self')}
        />
      </section>
    );
  }

  if ((!billing || !plansSettled) && !error) {
    return (
      <section className="bill">
        <div className="bill-nav">{backToAccount}</div>
        <ViewLoading label="Loading billing…" />
      </section>
    );
  }

  return (
    <section className="bill" aria-labelledby="billing-title">
      <div className="bill-nav">
        {backToAccount}
        {billing?.environment === 'sandbox' && (
          <p className="bill-sandbox">Sandbox, test payments only</p>
        )}
      </div>

      {proActive && justUpgraded.current && <Confetti />}
      <div className="bill-head">
        {billing?.gifts_enabled && !atPayment && (
          <div className="bill-mode" role="tablist" aria-label="Who this Pro pass is for">
            <button type="button" role="tab" aria-selected={true} className="is-on">
              For myself
            </button>
            <button type="button" role="tab" aria-selected={false} onClick={() => setMode('gift')}>
              <Gift size={15} aria-hidden="true" />
              Gift to a handle
            </button>
          </div>
        )}
        <h1 id="billing-title">
          {proActive ? (
            justUpgraded.current ? (
              <>
                You’re on <em>board.</em>
              </>
            ) : (
              <>
                Your <em>Pro plan.</em>
              </>
            )
          ) : isStarter ? (
            <>
              Full size, <em>right away.</em>
            </>
          ) : (
            <>
              Room for <em>the big ones.</em>
            </>
          )}
        </h1>
        <p className="lede">
          {proActive
            ? justUpgraded.current
              ? 'Thank you. You just helped keep Buraq free of ads and tracking. Every Pro limit is active.'
              : 'Thank you for keeping Buraq free of ads and tracking. Every Pro limit is active.'
            : `One encrypted link for up to ${gbText(pro.size)}, open for as long as ${pro.days} days. Pro also pays for the servers behind everyone’s free transfers.`}
        </p>
      </div>

      <div className="bill-sheet">
        <BoardingPass
          profile={profile}
          period={billingManaged ? (cycle ?? null) : period}
          proUntil={(manualPro || giftedPro) ? profile.pro_until : null}
          boarded={proActive}
          fresh={justUpgraded.current}
          status={statusLabel}
        />

        <div className="desk">
          {billingManaged ? (
            <>
              <div className="desk-head">
                <h2>
                  {state === 'paused'
                    ? 'Subscription paused'
                    : justUpgraded.current
                      ? 'Payment confirmed'
                      : giftedPro
                        ? 'Gifted Pro pass'
                        : manualPro
                          ? 'Pro access'
                          : 'Subscription'}
                </h2>
                <span
                  className={
                    'desk-state' + (state === 'past_due' || state === 'paused' || manualEnding ? ' warn' : '')
                  }
                >
                  {statusLabel}
                </span>
              </div>
              {manualEnding && (
                <p className="desk-warn" role="status">
                  Your Pro period ends {manualEnding.phrase}, on {proUntilDate}.{' '}
                  {giftedPro ? (
                    'It does not renew automatically, and links you already sent keep their original expiry.'
                  ) : (
                    <>
                      To keep Pro without a break,{' '}
                      <a href={marketingOrigin + '/terms/#pro'} target="_blank" rel="noopener noreferrer">
                        pay again the same way
                      </a>{' '}
                      before then.
                    </>
                  )}
                </p>
              )}
              <p className="desk-text">
                {state === 'past_due' ? (
                  'Your latest payment needs attention. Update your payment method in the billing portal.'
                ) : state === 'paused' ? (
                  'Open the billing portal to review or resume your subscription.'
                ) : giftedPro ? (
                  <>
                    {activeGift.from_handle
                      ? `Gifted by @${activeGift.from_handle}. `
                      : 'Gifted to your account. '}
                    Active until {proUntilDate}. One-time gift, does not renew automatically.
                    {activeGift.note ? ` “${activeGift.note}”` : ''}
                  </>
                ) : manualPro ? (
                  manualEnding ? (
                    <>
                      Any new period starts after this one, and links you already sent keep their original expiry.
                    </>
                  ) : (
                    <>
                      Active until {proUntilDate}. It doesn’t renew on its own. To add time,{' '}
                      <a href={marketingOrigin + '/terms/#pro'} target="_blank" rel="noopener noreferrer">
                        pay again the same way
                      </a>
                      ; any new period starts after this one.
                    </>
                  )
                ) : (
                  'Invoices, your card and the billing period are in the billing portal.'
                )}
              </p>
              <dl className="desk-facts">
                <div>
                  <dt>Account</dt>
                  <dd>{profile.username}</dd>
                </div>
                {cycle && (
                  <div>
                    <dt>Billing</dt>
                    <dd>
                      {cycle === 'yearly'
                        ? `${dollars(proBilling.yearly)} every year`
                        : `${dollars(proBilling.monthly)} every month`}
                    </dd>
                  </div>
                )}
                {proUntilDate && (
                  <div>
                    <dt>Active until</dt>
                    <dd>{proUntilDate}</dd>
                  </div>
                )}
                {(manualPro || giftedPro) && (
                  <div>
                    <dt>Renewal</dt>
                    <dd>Does not renew automatically</dd>
                  </div>
                )}
                {billing?.checkout?.changes_at && (
                  <div>
                    <dt>Scheduled change</dt>
                    <dd>
                      {new Date(billing.checkout.changes_at).toLocaleDateString(undefined, {
                        dateStyle: 'long',
                      })}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>{manualPro || giftedPro ? 'When Pro ends' : 'If you cancel'}</dt>
                  <dd>Open links keep their expiry</dd>
                </div>
              </dl>
              <div className="desk-actions">
                {billing?.can_manage && (
                  <button
                    className="desk-pay"
                    type="button"
                    disabled={checkingPortal}
                    onClick={() => void manage()}
                  >
                    {checkingPortal && <span className="btn-spinner" aria-hidden="true" />}
                    Open billing portal
                    {!checkingPortal && <ArrowUpRight size={18} aria-hidden="true" />}
                  </button>
                )}
                {billing?.gifts_enabled && (
                  <button
                    className={billing.can_manage ? 'desk-second' : 'desk-pay'}
                    type="button"
                    onClick={() => setMode('gift')}
                  >
                    <Gift size={16} aria-hidden="true" />
                    Gift Pro to a handle
                  </button>
                )}
                {proActive && (
                  <a className="desk-second" href="/" onClick={(event) => follow(event, '/')}>
                    Send files
                  </a>
                )}
              </div>
            </>
          ) : paymentPending ? (
            <div className="desk-pending">
              <Lanternwing mode="preparing" />
              <h2>Confirming your payment</h2>
              <p className="desk-text" role="status">
                Your payment is being finalized. You can wait here or come back in a moment.
              </p>
              <button
                className="desk-second"
                type="button"
                disabled={step === 'verifying'}
                onClick={() => void verify(false)}
              >
                {step === 'verifying' ? (
                  <span className="btn-spinner" aria-hidden="true" />
                ) : (
                  <RefreshCw size={16} aria-hidden="true" />
                )}
                Check payment status
              </button>
            </div>
          ) : (
            <>
              <div className="desk-head">
                <h2 ref={frameHeading} tabIndex={-1}>
                  {atPayment ? 'Payment details' : 'Choose a billing period'}
                </h2>
                <span className="desk-steps" aria-label={atPayment ? 'Step 2 of 2' : 'Step 1 of 2'}>
                  <i className="on" />
                  <i className={atPayment ? 'on' : ''} />
                </span>
              </div>

              {!atPayment && (
                <>
                  <fieldset
                    className={'fares ' + period}
                    disabled={!billing?.enabled || step !== 'choose'}
                  >
                    <legend className="visually-hidden">Billing period</legend>
                    <label>
                      <input
                        type="radio"
                        name="billing-period"
                        checked={yearly}
                        onChange={() => setPeriod('yearly')}
                      />
                      <span className="fare">
                        <span className="fare-name">
                          Yearly <small>{proBilling.discountPercent}% off</small>
                        </span>
                        <span className="fare-price">
                          {dollars(proBilling.yearlyMonthly)}
                          <small>a month</small>
                        </span>
                        <span className="fare-note">{dollars(proBilling.yearly)} once a year</span>
                      </span>
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="billing-period"
                        checked={!yearly}
                        onChange={() => setPeriod('monthly')}
                      />
                      <span className="fare">
                        <span className="fare-name">Monthly</span>
                        <span className="fare-price">
                          {dollars(proBilling.monthly)}
                          <small>a month</small>
                        </span>
                        <span className="fare-note">Charged every month</span>
                      </span>
                    </label>
                  </fieldset>

                  <dl className="bill-lines" aria-live="polite">
                    <div>
                      <dt>Buraq Pro, {yearly ? '12 months' : '1 month'}</dt>
                      <dd>{dollars(yearly ? proBilling.monthly * 12 : proBilling.monthly)}</dd>
                    </div>
                    <div className={'bill-saving' + (yearly ? '' : ' closed')} aria-hidden={!yearly}>
                      <dt>Yearly discount</dt>
                      <dd>−{dollars(annualSavings)}</dd>
                    </div>
                    <div className="bill-total">
                      <dt>
                        Due today <small>before tax</small>
                      </dt>
                      <dd>
                        <Roll value={dollars(price)} />
                      </dd>
                    </div>
                  </dl>

                  {billing && !billing.enabled && (
                    <p className="desk-text">Checkout isn’t available right now. Your current plan keeps working.</p>
                  )}

                  <button
                    className="desk-pay"
                    type="button"
                    disabled={!billing?.enabled || step !== 'choose'}
                    onClick={() => void openPayment()}
                  >
                    {step !== 'choose' && <span className="btn-spinner" aria-hidden="true" />}
                    Continue to payment
                    {step === 'choose' && <ArrowRight size={18} aria-hidden="true" />}
                  </button>

                  {(state === 'checkout' || hasAttemptedPayment) && step === 'choose' && (
                    <button className="desk-link" type="button" onClick={() => void verify(false)}>
                      Check payment status
                    </button>
                  )}
                  {!billing && error && (
                    <button
                      className="desk-link"
                      type="button"
                      onClick={() => {
                        setError('');
                        void billingQ.refetch();
                      }}
                    >
                      Retry billing
                    </button>
                  )}
                </>
              )}

              {atPayment && (
                <>
                  <dl className="bill-lines" aria-live="polite">
                    <div>
                      <dt>Buraq Pro, {yearly ? 'yearly' : 'monthly'}</dt>
                      <dd>
                        {totals ? displayTotal(totals.subtotal, totals.currency) : dollars(price)}
                      </dd>
                    </div>
                    {totals && (
                      <div>
                        <dt>Tax</dt>
                        <dd>{displayTotal(totals.tax, totals.currency)}</dd>
                      </div>
                    )}
                    <div className="bill-total">
                      <dt>
                        Due today {!totals && <small>before tax</small>}
                      </dt>
                      <dd>
                        {totals ? displayTotal(totals.total, totals.currency) : dollars(price)}
                      </dd>
                    </div>
                  </dl>
                  <button className="desk-link" type="button" onClick={closePayment}>
                    Change billing period
                  </button>
                  {!loaded && (
                    <div className="desk-loading" role="status">
                      <Lanternwing mode="preparing" />
                      Loading the secure payment form…
                    </div>
                  )}
                </>
              )}
            </>
          )}

          <div className={'paddle-checkout-frame' + (atPayment ? ' open' : '')}>
            {transaction && billing?.environment && billing.client_token && (
              <IntegrationFrame
                key={transaction}
                request={{
                  operation: 'checkout',
                  transactionId: transaction,
                  environment: billing.environment,
                  token: billing.client_token,
                  theme: dark ? 'dark' : 'light',
                  displayMode: 'inline',
                }}
                height={paymentHeight}
                onMessage={paymentMessage}
              />
            )}
          </div>

          {!billingManaged && billing?.can_manage && (
            <button
              className="desk-second"
              type="button"
              disabled={checkingPortal}
              onClick={() => void manage()}
            >
              {checkingPortal && <span className="btn-spinner" aria-hidden="true" />}
              Open billing portal
              {!checkingPortal && <ArrowUpRight size={16} aria-hidden="true" />}
            </button>
          )}
          {portalUrl && (
            <a className="desk-link" href={portalUrl} target="_blank" rel="noopener">
              Open billing portal in a new tab
              <ArrowUpRight size={15} aria-hidden="true" />
            </a>
          )}
          {statusMessage && (
            <p className="desk-text" role="status">
              {statusMessage}
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {!billingManaged && (
            <p className="desk-foot">
              <LockKeyhole size={15} aria-hidden="true" />
              <span>
                Payments are handled by our payment provider.{' '}
                <a href={marketingOrigin + '/terms/#refunds'} target="_blank" rel="noopener noreferrer">
                  14-day refund
                </a>{' '}
                on your first payment, cancel anytime.
              </span>
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
