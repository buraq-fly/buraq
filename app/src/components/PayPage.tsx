// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { paymentConfigQuery } from '../lib/billing-queries';
import { follow } from '../lib/navigation';
import { Lanternwing } from './Lanternwing';
import { IntegrationFrame } from './IntegrationFrame';

/** Where billing links land, such as "update your card" in a failed-payment email. */
export function PayPage({ dark }: { dark: boolean }) {
  const [state, setState] = useState<'loading' | 'open' | 'done' | 'failed'>('loading');
  const transaction = new URLSearchParams(location.search).get('_ptxn');
  const { data: config, isError } = useQuery({ ...paymentConfigQuery, enabled: !!transaction });
  const broken = !transaction || isError || state === 'failed';
  useEffect(() => {
    if (!transaction || state !== 'loading') return;
    const timeout = window.setTimeout(() => setState('failed'), 20_000);
    return () => window.clearTimeout(timeout);
  }, [state, transaction]);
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
            : isError
              ? 'Could not reach checkout. Try the payment link again in a moment.'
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
