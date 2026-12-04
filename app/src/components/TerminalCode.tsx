// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useState, type FormEvent } from 'react';
import { ApiClientError, findCliRequest } from '../lib/api';
import { limitNotice, type LimitNotice } from '../lib/limit-notice';
import { navigate } from '../lib/navigation';

/** Groups a terminal code as it is typed, and reads the usual look-alikes the way the server does. */
export function tidyCode(input: string): string {
  const clean = input
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, '')
    .slice(0, 8);
  return clean.length > 4 ? clean.slice(0, 4) + '-' + clean.slice(4) : clean;
}
export const codeReady = (code: string) => code.length === 9;

export function CodeField({ value, onChange, disabled, autoFocus, label = 'Terminal code' }: {
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  label?: string;
}) {
  return (
    <label>
      {label}
      <input
        className="terminal-code"
        value={value}
        onChange={(e) => onChange(tidyCode(e.target.value))}
        placeholder="XXXX-XXXX"
        disabled={disabled}
        autoFocus={autoFocus}
        data-autofocus={autoFocus || undefined}
        required
        maxLength={16}
        autoCapitalize="characters"
        autoComplete="one-time-code"
        autoCorrect="off"
        spellCheck={false}
      />
    </label>
  );
}

/** The short page people type by hand, from a phone or another computer. */
export function TerminalCode({ onLimit }: { onLimit: (notice: LimitNotice) => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function find(event: FormEvent) {
    event.preventDefault();
    if (busy || !codeReady(code)) return;
    setBusy(true);
    setError('');
    try {
      const cli = await findCliRequest(code);
      navigate(`/account/cli#${cli.purpose}/${cli.requestId}`, { cliCode: code });
    } catch (err) {
      const notice = limitNotice(err, 'account');
      if (notice) onLimit(notice);
      setError(
        err instanceof ApiClientError && (err.status === 404 || err.status === 400)
          ? 'No terminal is waiting for that code. Check it, or run the command again for a new one.'
          : err instanceof Error
            ? err.message
            : 'Could not check that code. Try again.',
      );
      setBusy(false);
    }
  }

  return (
    <section className="account-copy cli-approval">
      <h1>
        Connect a <em>terminal.</em>
      </h1>
      <p className="lede">Enter the code Buraq is showing in your terminal.</p>
      <form className="identity-form" onSubmit={find}>
        <CodeField value={code} onChange={setCode} disabled={busy} autoFocus />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={busy || !codeReady(code)}>
          {busy ? 'Looking…' : 'Continue'}
        </button>
      </form>
    </section>
  );
}
