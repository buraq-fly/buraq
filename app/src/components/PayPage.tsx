// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useState } from 'react';
import { getPaymentConfig } from '../lib/billing';
import { follow } from '../lib/navigation';
import { Lanternwing } from './Lanternwing';
import { IntegrationFrame } from './IntegrationFrame';

/** Where billing links land, such as "update your card" in a failed-payment email. */
export function PayPage({ dark }: { dark: boolean }) {
  const [state, setState] = useState<'loading' | 'open' | 'done' | 'failed'>('loading');
  const [config, setConfig] = useState<Awaited<ReturnType<typeof getPaymentConfig>>>();
  const transaction = new URLSearchParams(location.search).get('_ptxn');

  useEffect(() => {
    if (!transaction) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort();
      setState((current) => current === 'loading' ? 'failed' : current);
    }, 20000);
    void getPaymentConfig(controller.signal)
      .then((value) => { if (!controller.signal.aborted) setConfig(value); })
      .catch(() => { if (!controller.signal.aborted) setState('failed'); });
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [transaction]);

  const broken = !transaction || state === 'failed';
  return (
    <section className="account-copy cli-approval">
      <h1>
        {state === 'done' ? (
          <>
            Thank <em>you.</em>
          </>
        ) : broken ? (
          <>
            Nothing to <em>pay.</em>
          </>
        ) : (
          <>
            Secure <em>checkout.</em>
          </>
        )}
      </h1>
      <p className="lede" role="status">
        {state === 'done'
          ? 'Your payment went through. Your account updates within a minute.'
          : !transaction
            ? 'This link is missing a payment reference.'
            : state === 'failed'
              ? 'That checkout was closed or has expired. Open the link again, or manage billing from your account.'
              : 'Opening your payment.'}
      </p>
      {broken || state === 'done' ? (
        <a className="primary" href="/account" onClick={(e) => follow(e, '/account')}>
          Go to your account
        </a>
      ) : (
        <>
          {state === 'loading' && (
            <div className="loading-state"><Lanternwing mode="preparing" /></div>
          )}
          {config && transaction && (
            <IntegrationFrame
              key={transaction}
              request={{
                operation: 'checkout',
                environment: config.environment,
                token: config.client_token,
                transactionId: transaction,
                theme: dark ? 'dark' : 'light',
                displayMode: 'overlay',
              }}
              height="min(82vh, 760px)"
              onMessage={({ event }) => {
                if (event === 'loaded') setState('open');
                else if (event === 'completed') setState('done');
                else if (event === 'closed' || event === 'failed') {
                  setState((current) => current === 'done' ? current : 'failed');
                }
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
