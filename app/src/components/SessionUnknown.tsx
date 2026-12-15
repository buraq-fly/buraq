// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Shown where the page needs to know who is signed in but could not ask the server. Offline is not
// signed out: offering the sign-in form here would ask someone who is signed in to sign in again.
import { CircleUserRound, RotateCw } from 'lucide-react';
import { errorText } from '../lib/query/client';
import { Lanternwing } from './Lanternwing';

export function SessionUnknown({ error, checking, onRetry }: { error: unknown; checking: boolean; onRetry: () => void }) {
  return (
    <section className="account-page">
      <div className="account-copy">
        <div className="overline">
          <CircleUserRound size={16} />
          Account
        </div>
        <h1 tabIndex={-1}>
          Can’t reach <em>Buraq.</em>
        </h1>
        <p className="lede">We couldn’t check whether you’re signed in. Nothing has changed with your account.</p>
        <p className="error" role="alert">
          {errorText(error)}
        </p>
        <div className="error-actions">
          <button type="button" className="primary" disabled={checking} onClick={onRetry}>
            {checking ? <Lanternwing moving /> : <RotateCw size={17} aria-hidden="true" />}
            {checking ? 'Checking…' : 'Try again'}
          </button>
        </div>
      </div>
    </section>
  );
}
