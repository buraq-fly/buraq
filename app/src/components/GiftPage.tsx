// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Gift, LockKeyhole, RefreshCw } from 'lucide-react';
import { ApiClientError, type AccountProfile } from '../lib/api';
import {
  checkGiftRecipient,
  refreshGiftBilling,
  startGiftBilling,
  upgradePath,
  type BillingPeriod,
  type GiftCheckResult,
  type GiftRefreshResult,
} from '../lib/billing';
import { billingQuery, paymentConfigQuery } from '../lib/billing-queries';
import { formatProDate } from '../lib/dates';
import { follow, navigate } from '../lib/navigation';
import { gbText, money, usePlans, usePlansSettled } from '../lib/plans';
import { BoardingPass } from './BoardingPass';
import { CheckHuman, siteKey } from './CheckHuman';
import { Confetti } from './Confetti';
import { IntegrationFrame, type IntegrationMessage } from './IntegrationFrame';
import { Lanternwing } from './Lanternwing';
import { Roll } from './Pricing';
import { ViewLoading } from './ViewLoading';
import '../styles/billing.css';

interface Props {
  profile: AccountProfile | null;
  initialPeriod?: BillingPeriod;
  initialHandle?: string;
  dark: boolean;
  /** When embedded inside BillingPage via the mode switch. */
  embedded?: boolean;
  onSwitchToSelf?: () => void;
}

type Step = 'compose' | 'starting' | 'payment' | 'verifying' | 'issued';
type Totals = { subtotal: number; tax: number; total: number; currency: string };

const displayTotal = (amount: number, currency: string) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
const confirmationChecks = 11;
const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/;

function cleanHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').trim();
}

export function GiftPage({
  profile,
  initialPeriod = 'yearly',
  initialHandle = '',
  dark,
  embedded = false,
  onSwitchToSelf,
}: Props) {
  const signedIn = !!profile;
  const billing = useQuery({ ...billingQuery(profile?.account_id), enabled: signedIn });
  const publicConfig = useQuery({ ...paymentConfigQuery, enabled: !signedIn });
  const config = signedIn ? billing : publicConfig;
  const env = config.data?.environment ?? null;
  const clientToken = config.data?.client_token ?? null;
  const giftsEnabled = config.data ? !!config.data.gifts_enabled : null;
  const sentHistory = signedIn ? billing.data?.gifts_sent ?? [] : [];

  const [handleInput, setHandleInput] = useState(() => cleanHandle(initialHandle));
  const [checkedHandle, setCheckedHandle] = useState('');
  const [checkState, setCheckState] = useState<'idle' | 'checking' | 'done'>('idle');
  const [checkResult, setCheckResult] = useState<GiftCheckResult | null>(null);

  const [period, setPeriod] = useState<BillingPeriod>(initialPeriod);
  const [showSender, setShowSender] = useState(true);
  const [note, setNote] = useState('');
  const [needsHuman, setNeedsHuman] = useState(!profile);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [humanKey, setHumanKey] = useState(0);

  const [step, setStep] = useState<Step>('compose');
  const [paymentError, setError] = useState('');
  const error = paymentError || (config.isError ? 'Could not load gift checkout right now. Try again in a moment.' : '');
  const [statusMessage, setStatusMessage] = useState('');
  const [paymentPending, setPaymentPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [paymentHeight, setPaymentHeight] = useState(490);
  const [transaction, setTransaction] = useState<string | null>(null);
  const [receiptToken, setReceiptToken] = useState<string | null>(null);
  const [issued, setIssued] = useState<GiftRefreshResult | null>(null);

  const work = useRef<AbortController>(null);
  const handleCheck = useRef<AbortController>(null);
  const frameHeading = useRef<HTMLHeadingElement>(null);

  const plans = usePlans();
  const plansSettled = usePlansSettled();
  const pro = plans?.pro ?? { size: 0, days: 0 };
  const proBilling = plans?.proBilling ?? {
    monthly: 0,
    yearly: 0,
    yearlyMonthly: 0,
    discountPercent: 0,
    currency: 'USD',
  };
  const dollars = (amount: number) => money(amount, proBilling.currency);
  const yearly = period === 'yearly';
  const price = yearly ? proBilling.yearly : proBilling.monthly;
  const annualSavings = proBilling.monthly * 12 - proBilling.yearly;
  const atPayment = step === 'payment';
  const normalized = cleanHandle(handleInput);
  const handleSyntaxOk = HANDLE_RE.test(normalized);
  const verifiedEligible =
    checkState === 'done' &&
    checkResult?.eligible === true &&
    checkedHandle.toLowerCase() === normalized.toLowerCase();

  useEffect(() => {
    setNeedsHuman(!signedIn);
  }, [signedIn]);

  useEffect(
    () => () => {
      work.current?.abort();
      handleCheck.current?.abort();
    },
    [],
  );

  // Auto-check prefilled handle once config loads for signed-in users.
  const prefillChecked = useRef(false);
  useEffect(() => {
    if (
      !prefillChecked.current &&
      signedIn &&
      giftsEnabled &&
      initialHandle &&
      HANDLE_RE.test(cleanHandle(initialHandle))
    ) {
      prefillChecked.current = true;
      void verifyHandle(cleanHandle(initialHandle));
    }
  }, [signedIn, giftsEnabled, initialHandle]);

  function onHandleChange(value: string) {
    const next = value.replace(/^@+/, '');
    if (cleanHandle(next).toLowerCase() !== normalized.toLowerCase()) handleCheck.current?.abort();
    setHandleInput(next);
    setError('');
    if (cleanHandle(next).toLowerCase() !== checkedHandle.toLowerCase()) {
      setCheckState('idle');
      setCheckResult(null);
    }
  }

  async function verifyHandle(rawOverride?: string): Promise<GiftCheckResult | null> {
    const target = cleanHandle(rawOverride ?? handleInput);
    if (!HANDLE_RE.test(target)) {
      setError('Enter a valid Buraq handle (3 to 32 letters, numbers, dots, hyphens or underscores).');
      return null;
    }
    if (needsHuman && siteKey && !turnstileToken) {
      setError('Complete the quick human check first.');
      return null;
    }
    handleCheck.current?.abort();
    const controller = new AbortController();
    handleCheck.current = controller;
    setCheckState('checking');
    setError('');
    setStatusMessage('');
    try {
      const result = await checkGiftRecipient(target, {
        signedIn,
        turnstile: turnstileToken || undefined,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return null;
      setCheckedHandle(result.handle ?? target);
      setCheckResult(result);
      setCheckState('done');
      if (result.handle) setHandleInput(result.handle);
      if (needsHuman) {
        // Turnstile tokens are single-use; refresh widget so checkout gets a fresh token.
        setTurnstileToken('');
        setHumanKey((k) => k + 1);
      }
      return result;
    } catch (err) {
      if (controller.signal.aborted) {
        if (needsHuman && handleCheck.current === controller) {
          setTurnstileToken('');
          setHumanKey((k) => k + 1);
        }
        return null;
      }
      setCheckState('idle');
      if (err instanceof ApiClientError && err.code === 'verification_required') {
        setNeedsHuman(true);
        setTurnstileToken('');
        setHumanKey((k) => k + 1);
        setError('Complete the quick human check to look up this handle.');
      } else if (err instanceof ApiClientError && err.code === 'rate_limited') {
        setError('Too many handle checks in a short time. Wait a little and try again.');
      } else {
        setError('Could not check that handle right now. Try again in a moment.');
      }
      return null;
    }
  }

  async function confirmGift(txnId: string, receipt: string | null, repeat: boolean) {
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
        const reply = await refreshGiftBilling(txnId, receipt, {
          signedIn,
          signal: controller.signal,
        });
        setPaymentPending(reply.payment_pending);
        if (reply.state === 'active' || reply.state === 'pending') {
          setIssued(reply);
          setTransaction(null);
          setStep('issued');
          if (signedIn) void billing.refetch();
          return;
        }
        if (reply.state === 'canceled' || reply.state === 'revoked') {
          setTransaction(null);
          setStep('compose');
          setStatusMessage('That checkout was canceled. Nothing was charged.');
          return;
        }
        if (!reply.payment_pending) {
          setStep('compose');
          setStatusMessage('Waiting for payment confirmation.');
          return;
        }
        if (attempt + 1 < checks) await delay(5000);
      }
    } catch {
      if (!controller.signal.aborted) {
        setError('Could not confirm the gift right now. Try checking again in a moment.');
      }
    } finally {
      if (work.current === controller) work.current = null;
      setStep((cur) => (cur === 'verifying' ? 'compose' : cur));
    }
  }

  async function openCheckout() {
    if (!clientToken || !giftsEnabled || work.current) return;
    if (!handleSyntaxOk) {
      setError('Enter the Buraq handle you want to gift Pro to.');
      return;
    }
    if (needsHuman && siteKey && !turnstileToken) {
      setError('Complete the quick human check before continuing to payment.');
      return;
    }
    if (!verifiedEligible) {
      const checked = await verifyHandle();
      if (!checked?.eligible) return;
      if (needsHuman && siteKey) {
        // Guest token was consumed by verifyHandle; prompt to tick once more for checkout.
        setStatusMessage(`@${checked.handle} is ready. Complete the check once more to open payment.`);
        return;
      }
    }
    const controller = new AbortController();
    work.current = controller;
    setStep('starting');
    setLoaded(false);
    setPaymentHeight(490);
    setTotals(null);
    setError('');
    setStatusMessage('');
    try {
      const created = await startGiftBilling(
        {
          handle: checkedHandle || normalized,
          period,
          show_sender: signedIn && showSender,
          note: note.trim(),
        },
        {
          signedIn,
          turnstile: turnstileToken || undefined,
          signal: controller.signal,
        },
      );
      controller.signal.throwIfAborted();
      setTransaction(created.transaction_id);
      setReceiptToken(created.receipt_token);
      setCheckedHandle(created.recipient_handle);
      setHandleInput(created.recipient_handle);
      setStep('payment');
    } catch (err) {
      if (!controller.signal.aborted) {
        setStep('compose');
        if (err instanceof ApiClientError && err.code === 'verification_required') {
          setNeedsHuman(true);
          setTurnstileToken('');
          setHumanKey((k) => k + 1);
          setError('Complete the human check to open secure checkout.');
        } else if (err instanceof ApiClientError && err.status === 409) {
          setError('That handle cannot receive a gift right now (already on an active renewing Pro plan, or your own account).');
        } else if (err instanceof ApiClientError && err.status === 404) {
          setError('No active Buraq account matches that handle.');
        } else {
          setError('Could not open secure checkout. Try again in a moment.');
        }
      }
    } finally {
      if (work.current === controller) work.current = null;
    }
  }

  function closePayment() {
    setTransaction(null);
    setStep('compose');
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
      case 'completed': {
        const txnId = transaction;
        const receipt = receiptToken;
        setTransaction(null);
        void confirmGift(txnId, receipt, true);
        break;
      }
      case 'failed':
        closePayment();
        setError('Secure checkout could not load. Try again in a moment.');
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

  function resetForAnother() {
    setIssued(null);
    setTransaction(null);
    setReceiptToken(null);
    setHandleInput('');
    setCheckedHandle('');
    setCheckState('idle');
    setCheckResult(null);
    setNote('');
    setError('');
    setStatusMessage('');
    setStep('compose');
    if (needsHuman) {
      setTurnstileToken('');
      setHumanKey((k) => k + 1);
    }
  }

  const backHref = profile ? '/account' : '/';
  const backLabel = profile ? 'Account' : 'Send files';
  const backNav = (
    <a className="plain" href={backHref} onClick={(e) => follow(e, backHref)}>
      <ArrowLeft size={16} aria-hidden="true" />
      {backLabel}
    </a>
  );

  if ((giftsEnabled === null || !plansSettled) && !error) {
    return (
      <section className="bill">
        {!embedded && <div className="bill-nav">{backNav}</div>}
        <ViewLoading label="Loading gift pass…" />
      </section>
    );
  }

  const isIssued = step === 'issued' && !!issued;
  const issuedUntil = formatProDate(issued?.ends_at, 'long');
  const issuedStarts = formatProDate(issued?.starts_at, 'long');

  return (
    <section className="bill" aria-labelledby="gift-title">
      {!embedded && (
        <div className="bill-nav">
          {backNav}
          {env === 'sandbox' && <p className="bill-sandbox">Sandbox, test payments only</p>}
        </div>
      )}

      {isIssued && <Confetti />}

      <div className="bill-head">
        {embedded && onSwitchToSelf && (
          <div className="bill-mode" role="tablist" aria-label="Who this Pro pass is for">
            <button type="button" role="tab" aria-selected={false} onClick={onSwitchToSelf}>
              For myself
            </button>
            <button type="button" role="tab" aria-selected={true} className="is-on">
              <Gift size={15} aria-hidden="true" />
              Gift to a handle
            </button>
          </div>
        )}
        <h1 id="gift-title">
          {isIssued ? (
            <>
              Pass issued for <em>@{issued.recipient_handle}.</em>
            </>
          ) : (
            <>
              Send someone <em>a Pro pass.</em>
            </>
          )}
        </h1>
        <p className="lede">
          {isIssued
            ? issued.state === 'pending'
              ? `Queued cleanly after their current Pro time. It starts ${issuedStarts} and runs until ${issuedUntil}. Never renews.`
              : `Every Pro limit is live on @${issued.recipient_handle} right now, active until ${issuedUntil}. One-time payment, never renews.`
            : `Give a collaborator or friend ${gbText(pro.size)} transfers, ${pro.days}-day links and direct inbox delivery. One-time payment, no email needed, never renews.`}
        </p>
      </div>

      <div className="bill-sheet">
        <BoardingPass
          period={period}
          boarded={isIssued}
          fresh={isIssued}
          status={issued?.state === 'pending' ? 'Queued' : 'Active'}
          gift={{
            recipient: issued?.recipient_handle || checkedHandle || handleInput,
            verified: isIssued || verifiedEligible,
            from: signedIn && showSender ? profile.username : null,
            note,
            issuedUntil: issued?.ends_at,
            queued: issued?.state === 'pending',
          }}
        />

        <div className="desk">
          {isIssued ? (
            <>
              <div className="desk-head">
                <h2>Gift confirmed</h2>
                <span className="desk-state">{issued.state === 'pending' ? 'Queued' : 'Active now'}</span>
              </div>
              <p className="desk-text">
                @{issued.recipient_handle} will see the pass the next time they open Buraq. Because this is a one-time
                gift, neither of you will be charged again.
              </p>
              <dl className="desk-facts">
                <div>
                  <dt>Recipient</dt>
                  <dd>@{issued.recipient_handle}</dd>
                </div>
                <div>
                  <dt>Pass length</dt>
                  <dd>{issued.period === 'yearly' ? '1 year of Pro' : '1 month of Pro'}</dd>
                </div>
                {issuedUntil && (
                  <div>
                    <dt>{issued.state === 'pending' ? 'Active through' : 'Active until'}</dt>
                    <dd>{issuedUntil}</dd>
                  </div>
                )}
                <div>
                  <dt>Renewal</dt>
                  <dd>One-time gift, never renews</dd>
                </div>
              </dl>
              <div className="desk-actions">
                <button className="desk-pay" type="button" onClick={resetForAnother}>
                  <Gift size={17} aria-hidden="true" />
                  Gift another pass
                </button>
                <a className="desk-second" href={backHref} onClick={(e) => follow(e, backHref)}>
                  {backLabel}
                </a>
              </div>
            </>
          ) : paymentPending ? (
            <div className="desk-pending">
              <Lanternwing mode="preparing" />
              <h2>Issuing their pass</h2>
              <p className="desk-text" role="status">
                Payment is finalizing. You can wait here or come back in a moment.
              </p>
              {transaction && (
                <button
                  className="desk-second"
                  type="button"
                  disabled={step === 'verifying'}
                  onClick={() => void confirmGift(transaction, receiptToken, false)}
                >
                  <RefreshCw size={16} aria-hidden="true" />
                  {step === 'verifying' ? 'Checking…' : 'Check gift status'}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="desk-head">
                <h2 ref={frameHeading} tabIndex={-1}>
                  {atPayment ? `Payment for @${checkedHandle || normalized}` : 'Who is this pass for?'}
                </h2>
                <span className="desk-steps" aria-label={atPayment ? 'Step 2 of 2' : 'Step 1 of 2'}>
                  <i className="on" />
                  <i className={atPayment ? 'on' : ''} />
                </span>
              </div>

              {!atPayment && (
                <>
                  <div className="gift-field">
                    <label htmlFor="gift-handle">Recipient’s Buraq handle</label>
                    <div className={'gift-handle-row' + (verifiedEligible ? ' is-ok' : '')}>
                      <span className="gift-at" aria-hidden="true">@</span>
                      <input
                        id="gift-handle"
                        type="text"
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={33}
                        placeholder="their-handle"
                        value={handleInput}
                        disabled={!giftsEnabled || step !== 'compose'}
                        onChange={(e) => onHandleChange(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && handleSyntaxOk) {
                            e.preventDefault();
                            void verifyHandle();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="gift-check-btn"
                        disabled={!giftsEnabled || !handleSyntaxOk || checkState === 'checking' || step !== 'compose'}
                        onClick={() => void verifyHandle()}
                      >
                        {checkState === 'checking' ? (
                          'Checking…'
                        ) : verifiedEligible ? (
                          <>
                            <Check size={15} aria-hidden="true" />
                            Verified
                          </>
                        ) : (
                          'Check'
                        )}
                      </button>
                    </div>

                    {checkState === 'done' && checkResult && (
                      <div
                        className={'gift-status ' + (checkResult.eligible ? 'ok' : 'warn')}
                        role="status"
                      >
                        {checkResult.eligible ? (
                          <>
                            <Check size={15} aria-hidden="true" />
                            <span>
                              <strong>@{checkResult.handle}</strong> is on Buraq.{' '}
                              {checkResult.stacks
                                ? 'This pass will stack right after their current Pro time.'
                                : 'Pro activates as soon as payment finishes.'}
                            </span>
                          </>
                        ) : checkResult.reason === 'self' ? (
                          <span>
                            That’s your own handle.{' '}
                            <button
                              type="button"
                              className="gift-inline-btn"
                              onClick={() =>
                                onSwitchToSelf ? onSwitchToSelf() : navigate(`${upgradePath}?billing=${period}`)
                              }
                            >
                              Upgrade your own account instead
                            </button>
                          </span>
                        ) : checkResult.reason === 'already_subscribed' ? (
                          <span>
                            <strong>@{checkResult.handle}</strong> already has an active renewing Pro plan, so you don’t
                            need to buy them a pass right now.
                          </span>
                        ) : (
                          <span>
                            No active Buraq account matches that handle. Ask them for the exact handle shown in their
                            Account view.
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <fieldset
                    className={'fares ' + period}
                    disabled={!giftsEnabled || step !== 'compose'}
                  >
                    <legend className="visually-hidden">Gift pass length</legend>
                    <label>
                      <input
                        type="radio"
                        name="gift-period"
                        checked={yearly}
                        onChange={() => setPeriod('yearly')}
                      />
                      <span className="fare">
                        <span className="fare-name">
                          1 year <small>{proBilling.discountPercent}% off</small>
                        </span>
                        <span className="fare-price">
                          {dollars(proBilling.yearly)}
                          <small>once</small>
                        </span>
                        <span className="fare-note">One-time · never renews</span>
                      </span>
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="gift-period"
                        checked={!yearly}
                        onChange={() => setPeriod('monthly')}
                      />
                      <span className="fare">
                        <span className="fare-name">1 month</span>
                        <span className="fare-price">
                          {dollars(proBilling.monthly)}
                          <small>once</small>
                        </span>
                        <span className="fare-note">One-time · never renews</span>
                      </span>
                    </label>
                  </fieldset>

                  <div className="gift-extras">
                    {signedIn ? (
                      <label className="gift-toggle">
                        <input
                          type="checkbox"
                          checked={showSender}
                          disabled={step !== 'compose'}
                          onChange={(e) => setShowSender(e.target.checked)}
                        />
                        <span>
                          Sign the pass as <strong>@{profile.username}</strong>
                          <small>{showSender ? 'They will see who sent it.' : 'Sent anonymously.'}</small>
                        </span>
                      </label>
                    ) : (
                      <p className="gift-signin-hint">
                        Gifting without signing in sends the pass anonymously.{' '}
                        <a href="/account/sign-in" onClick={(e) => follow(e, '/account/sign-in')}>
                          Sign in
                        </a>{' '}
                        to sign it with your handle.
                      </p>
                    )}

                    <div className="gift-note-field">
                      <label htmlFor="gift-note">
                        Short note <span>(optional)</span>
                      </label>
                      <input
                        id="gift-note"
                        type="text"
                        maxLength={140}
                        placeholder="For the raw footage, enjoy."
                        value={note}
                        disabled={!giftsEnabled || step !== 'compose'}
                        onChange={(e) => setNote(e.target.value)}
                      />
                      {note.length > 90 && (
                        <small className="gift-note-count">{140 - note.length} left</small>
                      )}
                    </div>
                  </div>

                  {needsHuman && siteKey && (
                    <div className="gift-human">
                      <CheckHuman key={humanKey} action="send" onToken={setTurnstileToken} />
                    </div>
                  )}

                  <dl className="bill-lines" aria-live="polite">
                    <div>
                      <dt>Buraq Pro gift, {yearly ? '12 months' : '1 month'}</dt>
                      <dd>{dollars(yearly ? proBilling.monthly * 12 : proBilling.monthly)}</dd>
                    </div>
                    <div className={'bill-saving' + (yearly ? '' : ' closed')} aria-hidden={!yearly}>
                      <dt>Yearly savings</dt>
                      <dd>−{dollars(annualSavings)}</dd>
                    </div>
                    <div className="bill-total">
                      <dt>
                        One-time total <small>before tax</small>
                      </dt>
                      <dd>
                        <Roll value={dollars(price)} />
                      </dd>
                    </div>
                  </dl>

                  {giftsEnabled === false && (
                    <p className="desk-text">Gift passes are not enabled on this server yet.</p>
                  )}

                  <button
                    className="desk-pay"
                    type="button"
                    disabled={
                      !giftsEnabled ||
                      step !== 'compose' ||
                      !handleSyntaxOk ||
                      (checkState === 'done' && !checkResult?.eligible)
                    }
                    onClick={() => void openCheckout()}
                  >
                    {step === 'verifying'
                      ? 'Checking gift status…'
                      : step === 'starting'
                        ? 'Opening secure checkout…'
                        : 'Continue to payment'}
                    <ArrowRight size={18} aria-hidden="true" />
                  </button>

                  {!giftsEnabled && error && (
                    <button
                      className="desk-link"
                      type="button"
                      onClick={() => {
                        setError('');
                        void config.refetch();
                      }}
                    >
                      Retry loading gift checkout
                    </button>
                  )}
                </>
              )}

              {atPayment && (
                <>
                  <dl className="bill-lines" aria-live="polite">
                    <div>
                      <dt>
                        Pro gift for @{checkedHandle || normalized}, {yearly ? '1 year' : '1 month'}
                      </dt>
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
                        One-time total {!totals && <small>before tax</small>}
                      </dt>
                      <dd>
                        {totals ? displayTotal(totals.total, totals.currency) : dollars(price)}
                      </dd>
                    </div>
                  </dl>
                  <button className="desk-link" type="button" onClick={closePayment}>
                    Change recipient or length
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
            {transaction && env && clientToken && (
              <IntegrationFrame
                key={transaction}
                request={{
                  operation: 'checkout',
                  transactionId: transaction,
                  environment: env,
                  token: clientToken,
                  theme: dark ? 'dark' : 'light',
                  displayMode: 'inline',
                }}
                height={paymentHeight}
                onMessage={paymentMessage}
              />
            )}
          </div>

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

          {!isIssued && (
            <p className="desk-foot">
              <LockKeyhole size={15} aria-hidden="true" />
              <span>
                One-time payment handled by our payment provider. Never renews. Open links keep their expiry after the
                pass ends.
              </span>
            </p>
          )}

          {signedIn && sentHistory.length > 0 && !atPayment && (
            <div className="gift-history">
              <h3>Passes you’ve gifted</h3>
              <ul>
                {sentHistory.map((item) => {
                  const until = formatProDate(item.ends_at, 'medium');
                  return (
                    <li key={item.id}>
                      <div>
                        <strong>@{item.recipient_handle}</strong>
                        <span>{item.period === 'yearly' ? '1 year' : '1 month'}</span>
                      </div>
                      <span className={'gift-pill ' + item.state}>
                        {item.state === 'active'
                          ? until
                            ? `Active until ${until}`
                            : 'Active'
                          : item.state === 'pending'
                            ? 'Queued'
                            : item.state === 'ended'
                              ? 'Ended'
                              : item.state === 'revoked'
                                ? 'Refunded'
                                : 'Canceled'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
