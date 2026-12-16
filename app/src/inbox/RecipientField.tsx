// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// "Deliver to": handles become chips, and each chip is checked once as it is added, so a typo
// shows before the upload starts rather than after.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { Check, LoaderCircle, MonitorSmartphone, Sparkles, TriangleAlert, X } from 'lucide-react';
import { ViewLoading } from '../components/ViewLoading';
import { inboxKey } from './queries';
import { cleanHandle, recentRecipients, validHandle, type Check as Checked } from './model';
import './inbox.css';

type Status = 'checking' | 'ok' | 'no' | 'error';
export interface RecipientState {
  checking: boolean;
  /** Chips that can't take a delivery; sending would fail on them. */
  blocked: string[];
}

export function RecipientField({
  value,
  account,
  maxRecipients,
  onChange,
  check,
  suggestions = [],
  downloads,
  onRaise,
  passphrase,
  autoUnlock,
  onAutoUnlock,
  onState,
  label = 'Deliver to',
  hint,
  selfOnly = false,
  own,
  onPro,
}: {
  value: string[];
  account?: string;
  maxRecipients: number;
  onChange: (handles: string[]) => void;
  check: (handles: string[], signal?: AbortSignal) => Promise<Checked[]>;
  suggestions?: string[] | null;
  downloads: number;
  /** Raises the download limit to fit everyone, when the caller can. */
  onRaise?: (count: number) => void;
  passphrase: boolean;
  autoUnlock: boolean;
  onAutoUnlock: (on: boolean) => void;
  onState?: (state: RecipientState) => void;
  label?: string;
  hint?: string;
  /** Only the account's own devices. Someone else's handle shows what Pro adds instead. */
  selfOnly?: boolean;
  /** The signed-in handle, which means the same as My devices. */
  own?: string;
  /** Opens Pro, from the note shown when someone else's handle is typed. */
  onPro?: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');

  const [focused, setFocused] = useState(false);
  const [recent] = useState(recentRecipients);
  const [wantsPro, setWantsPro] = useState('');

  const handles = useMemo(() => [...new Set(value)].sort(), [value]);
  const lookup = useQuery({
    queryKey: [...inboxKey(account), 'recipients', handles],
    queryFn: ({ signal }) => check(handles, signal),
    enabled: !!account && handles.length > 0,
    staleTime: 10_000,
    gcTime: 30_000,
    placeholderData: (previous, query) => query?.queryKey[1] === account ? previous : undefined,
  });
  const { data: checked, isPending, isPlaceholderData } = lookup;
  const status = useMemo(() => Object.fromEntries(value.map((h): [string, Status] => {
    const found = checked?.find((r) => h === 'self' ? r.own : r.handle.toLowerCase() === h);
    return [h, found ? found.available ? 'ok' : 'no' : isPending || isPlaceholderData ? 'checking' : 'error'];
  })), [checked, isPending, isPlaceholderData, value]);
  const mine = checked?.find((r) => r.own)?.devices ?? 0;

  useEffect(() => {
    onState?.({
      checking: value.some((h) => status[h] === 'checking'),
      blocked: value.filter((h) => status[h] === 'no'),
    });
  }, [value, status, onState]);

  function add(raw: string) {
    const handles = raw
      .split(/[\s,;]+/)
      .map(cleanHandle)
      .filter(Boolean)
      .map((h) => (selfOnly && h === own ? 'self' : h));
    if (!handles.length) return;
    const bad = handles.find((h) => !validHandle(h));
    if (bad) {
      setError(`“${bad.slice(0, 40)}” isn’t a Buraq handle. Handles are 3 to 32 letters, numbers, dots, dashes or underscores.`);
      return;
    }
    if (selfOnly) {
      const other = handles.find((h) => h !== 'self');
      setWantsPro(other ?? '');
      if (other) {
        setError('');
        setText('');
        if (handles.includes('self') && !value.includes('self')) {
          onChange([...value, 'self']);
        }
        return;
      }
    }
    const fresh = [...new Set(handles)].filter((h) => !value.includes(h));
    const next = [...value, ...fresh];
    if (next.length > maxRecipients) {
      setError(`This link can be delivered to up to ${maxRecipients} recipients.`);
      return;
    }
    setError('');
    setText('');
    if (fresh.length) onChange(next);
  }

  function remove(handle: string) {
    onChange(value.filter((h) => h !== handle));
    setError('');
    input.current?.focus();
  }

  function keys(e: KeyboardEvent<HTMLInputElement>) {
    if ((e.key === 'Enter' || e.key === ',' || e.key === ' ' || (e.key === 'Tab' && text.trim())) && text.trim()) {
      e.preventDefault();
      add(text);
    } else if (e.key === 'Enter') {
      e.preventDefault();
    } else if (e.key === 'Backspace' && !text && value.length) {
      remove(value[value.length - 1]);
    }
  }

  function paste(e: ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData.getData('text');
    if (/[\s,;]/.test(pasted.trim())) {
      e.preventDefault();
      add(text + pasted);
    }
  }

  const typed = cleanHandle(text);
  const offers = selfOnly ? [] : [...new Set([...(suggestions ?? []), ...recent])]
    .filter((h) => !value.includes(h) && (!typed || h.startsWith(typed)))
    .slice(0, 5);
  const missing = value.filter((h) => status[h] === 'no');
  const people = value.length;
  return (
    <div className="rf" data-tour="deliver-inbox">
      <div className="rf-head">
        <label htmlFor={id}>{selfOnly ? 'Send to my devices' : label}</label>
        <small>Optional</small>
      </div>
      <div className="rf-box" data-focused={focused || undefined} onClick={() => input.current?.focus()}>
        {value.map((h) => (
          <span key={h} className="rf-chip" data-state={status[h] ?? 'checking'}>
            {status[h] === 'checking' || !status[h] ? (
              <LoaderCircle size={13} className="rf-spin" aria-label="Checking" />
            ) : status[h] === 'ok' ? (
              <Check size={13} aria-label="Can receive" />
            ) : status[h] === 'no' ? (
              <TriangleAlert size={13} aria-label="Can’t receive" />
            ) : null}
            {h === 'self' ? (
              <>
                <MonitorSmartphone size={13} aria-hidden="true" />
                My devices{mine > 0 && status[h] === 'ok' ? ` · ${mine}` : ''}
              </>
            ) : (
              '@' + h
            )}
            <button type="button" aria-label={`Remove ${h === 'self' ? 'my devices' : '@' + h}`} onClick={(e) => (e.stopPropagation(), remove(h))}>
              <X size={12} />
            </button>
          </span>
        ))}
        <span className="rf-entry">
          <span aria-hidden="true">@</span>
          <input
            ref={input}
            id={id}
            value={text}
            enterKeyHint="done"
            placeholder={selfOnly ? (value.length ? '' : 'your handle') : value.length ? 'Add another' : 'handle'}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={id + '-hint'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={keys}
            onPaste={paste}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              if (text.trim()) add(text);
            }}
          />
        </span>
      </div>
      <div className="rf-offers" aria-label="Suggestions">
        {!value.includes('self') && (!typed || 'my devices'.startsWith(typed)) && (
          <button type="button" className="rf-offer" onMouseDown={(e) => e.preventDefault()} onClick={() => add('self')}>
            <MonitorSmartphone size={13} aria-hidden="true" />
            My devices
          </button>
        )}
        {offers.map((h) => (
          <button type="button" key={h} className="rf-offer" onMouseDown={(e) => e.preventDefault()} onClick={() => add(h)}>
            @{h}
          </button>
        ))}
      </div>
      {suggestions === null && <ViewLoading label="Loading accepted handles…" compact />}
      <p className="rf-hint" id={id + '-hint'}>
        {hint ??
          (selfOnly
            ? 'Lands in your Buraq inbox on every device you’re signed in on, sealed for each one.'
            : 'Lands in their Buraq inbox, sealed for their devices. They still get the link too.')}
      </p>
      {wantsPro && (
        <p className="rf-note rf-upsell" role="status">
          <Sparkles size={14} aria-hidden="true" />
          <span>
            Delivering to @{wantsPro.slice(0, 32)}’s inbox comes with Pro. Your own devices work on every account.
            {onPro && (
              <>
                {' '}
                <button type="button" className="rf-fix" onClick={onPro}>
                  See Pro
                </button>
              </>
            )}
          </span>
        </p>
      )}
      {error && (
        <p className="rf-note rf-note-error" role="alert">
          {error}
        </p>
      )}
      {value.length > 0 && lookup.isError && (
        <p className="rf-note rf-note-error" role="status">
          Couldn’t check these handles. They’ll be checked again when you send.{' '}
          <button type="button" className="rf-fix" onClick={() => void lookup.refetch()}>Try again</button>
        </p>
      )}
      {missing.length > 0 && (
        <p className="rf-note rf-note-error" role="status">
          {missing.map((h) => (h === 'self' ? 'Your devices' : '@' + h)).join(', ')} can’t take deliveries right now. Check the spelling,
          or share the link another way.
        </p>
      )}
      {people > downloads && (
        <p className="rf-note" role="status">
          {people} recipients, {downloads} {downloads === 1 ? 'download' : 'downloads'}. Not everyone could download it.
          {onRaise && (
            <button type="button" className="rf-fix" onClick={() => onRaise(people)}>
              Allow {people}
            </button>
          )}
        </p>
      )}
      {passphrase && people > 0 && (
        <label className="rf-unlock">
          <input type="checkbox" role="switch" checked={autoUnlock} onChange={(e) => onAutoUnlock(e.target.checked)} />
          <span className="rf-switch" aria-hidden="true" />
          <span>
            <strong>Let them skip the passphrase</strong>
            <small>
              {autoUnlock
                ? 'Opens straight from their inbox. Anyone else with the link still needs the passphrase.'
                : 'Off: they type it too, so share it some other way.'}
            </small>
          </span>
        </label>
      )}
    </div>
  );
}
