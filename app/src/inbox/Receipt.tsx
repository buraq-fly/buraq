// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// After the link exists: who it reached, and a way to deliver it to more people.
import { useState } from 'react';
import { Check, MonitorSmartphone, Send, TriangleAlert } from 'lucide-react';
import { RecipientField } from './RecipientField';
import { rememberRecipients, type Check as Checked, type Outcome } from './model';
import './inbox.css';

export function Receipt({ outcomes, own }: { outcomes: Outcome[]; own?: string }) {
  if (!outcomes.length) return null;
  const reached = outcomes.filter((o) => o.status !== 'unavailable');
  const changed = outcomes.filter((o) => o.status === 'unavailable' && o.heldBack);
  const missed = outcomes.filter((o) => o.status === 'unavailable' && !o.heldBack);
  const partial = reached.filter((o) => o.heldBack);
  const name = (h: string) => (h === own ? 'Your devices' : '@' + h);
  return (
    <div className="rc" role="status">
      {reached.length > 0 && (
        <p className="rc-title">
          <Send size={15} aria-hidden="true" />
          In {reached.length === 1 && reached[0].handle !== own ? 'their inbox' : reached.length === 1 ? 'your inbox' : 'their inboxes'}
        </p>
      )}
      <ul className="rc-list">
        {outcomes.map((o) => (
          <li key={o.handle} data-state={o.status === 'unavailable' ? 'no' : 'ok'}>
            {o.status === 'unavailable' ? <TriangleAlert size={13} aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
            {o.handle === own && <MonitorSmartphone size={13} aria-hidden="true" />}
            {name(o.handle)}
            {o.status === 'already_delivered' && <small>already had it</small>}
            {o.heldBack && o.status !== 'unavailable' && <small>verified devices only</small>}
          </li>
        ))}
      </ul>
      {partial.length > 0 && (
        <p className="rc-note">
          {partial.map((o) => name(o.handle)).join(', ')} added a device since you verified them. Only the verified devices got this link.
          Compare safety numbers again to include the new one.
        </p>
      )}
      {changed.length > 0 && (
        <p className="rc-note">
          {changed.map((o) => name(o.handle)).join(', ')} no longer {changed.length === 1 ? 'has' : 'have'} any of the devices you verified,
          so nothing was sent. Compare safety numbers again first.
        </p>
      )}
      {missed.length > 0 && (
        <p className="rc-note">
          {missed.map((o) => name(o.handle)).join(', ')} couldn’t take it. Share the link with {missed.length === 1 ? 'them' : 'those'} another
          way.
        </p>
      )}
    </div>
  );
}

/** Delivers a link that already exists. Open by default only when nothing was delivered yet. */
export function DeliverLink({
  account,
  check,
  maxRecipients,
  deliver,
  canSkipPassphrase,
  locked,
  downloads,
  suggestions,
  own,
  delivered,
  selfOnly = false,
  onPro,
}: {
  account: string;
  maxRecipients: number;
  check: (handles: string[], signal?: AbortSignal) => Promise<Checked[]>;
  deliver: (handles: string[], skipPassphrase: boolean) => Promise<Outcome[]>;
  /** The link has a passphrase and this screen still holds the key that skips it. */
  canSkipPassphrase: boolean;
  locked: boolean;
  downloads: number;
  suggestions: string[] | null;
  own?: string;
  delivered: Outcome[];
  /** Only the account's own devices can receive it. */
  selfOnly?: boolean;
  onPro?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [handles, setHandles] = useState<string[]>([]);
  const [skip, setSkip] = useState(false);
  const [state, setState] = useState({ checking: false, blocked: [] as string[] });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState<Outcome[]>([]);
  const outcomes = [...delivered.filter((d) => !added.some((a) => a.handle === d.handle)), ...added];
  const mine = outcomes.some((o) => o.handle === own && o.status !== 'unavailable');
  if (!open)
    return (
      <div className="dl">
        <Receipt outcomes={outcomes} own={own} />
        {!(selfOnly && mine) && (
          <button
            type="button"
            className="dl-open"
            onClick={() => {
              if (selfOnly) setHandles(['self']);
              setOpen(true);
            }}
          >
            {selfOnly ? <MonitorSmartphone size={15} aria-hidden="true" /> : <Send size={15} aria-hidden="true" />}
            {selfOnly ? 'Send to my devices' : outcomes.length ? 'Deliver to someone else' : 'Deliver to a Buraq handle'}
          </button>
        )}
      </div>
    );
  return (
    <div className="dl dl-form">
      <Receipt outcomes={outcomes} own={own} />
      <RecipientField
        account={account}
        maxRecipients={maxRecipients}
        value={handles}
        onChange={setHandles}
        check={check}
        suggestions={suggestions}
        downloads={downloads}
        passphrase={canSkipPassphrase}
        autoUnlock={skip}
        onAutoUnlock={setSkip}
        onState={setState}
        selfOnly={selfOnly}
        own={own}
        onPro={onPro}
        hint={
          selfOnly
            ? undefined
            : locked && !canSkipPassphrase
              ? 'They will need the passphrase too. Share it some other way.'
              : 'It lands in their Buraq inbox, sealed for their devices.'
        }
      />
      {error && (
        <p className="rf-note rf-note-error" role="alert">
          {error}
        </p>
      )}
      <div className="dl-actions">
        <button
          type="button"
          className="ib-btn ib-btn-primary"
          disabled={!handles.length || sending || state.checking || state.blocked.length > 0}
          onClick={() => {
            setSending(true);
            setError('');
            void deliver(handles, canSkipPassphrase && skip)
              .then((result) => {
                rememberRecipients(handles);
                setAdded((before) => [...before.filter((b) => !result.some((r) => r.handle === b.handle)), ...result]);
                setHandles([]);
                setOpen(false);
              })
              .catch((e) => setError(e instanceof Error ? e.message : 'Delivery did not finish. Try again.'))
              .finally(() => setSending(false));
          }}
        >
          <Send size={15} aria-hidden="true" />
          {sending ? 'Sealing…' : handles.length > 1 ? `Deliver to ${handles.length}` : 'Deliver'}
        </button>
        <button type="button" className="ib-link" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}
