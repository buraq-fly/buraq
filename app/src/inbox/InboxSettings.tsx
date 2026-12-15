// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Who can deliver to you, the people you let in or kept out, and every device holding an inbox key.
import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BadgeCheck, Check, Globe, KeyRound, Monitor, ShieldCheck, Smartphone, Terminal, UserCheck, UserX } from 'lucide-react';
import { ViewLoading } from '../components/ViewLoading';
import { ago, cleanHandle, policies, validHandle, type InboxSource, type People, type Policy } from './model';
import { devicesQuery, inboxKeys, peopleQuery, refreshInbox, verifiedQuery } from './queries';
import { VerifySheet } from './VerifySheet';

const message = (e: unknown) => (e instanceof Error && e.message ? e.message : 'That did not save. Try again.');
const kinds: Record<string, [typeof Globe, string]> = {
  web: [Globe, 'Browser'],
  desktop: [Monitor, 'Desktop app'],
  cli: [Terminal, 'Command line'],
  android: [Smartphone, 'Android app'],
};

/** A fingerprint in groups of four, so two screens are easy to compare by eye. */
const grouped = (fingerprint: string) => fingerprint.replace(/[^0-9a-z]/gi, '').replace(/(.{4})(?=.)/g, '$1 ');

export function InboxSettings({ source, onBack, onReady }: {
  source: InboxSource;
  onBack: () => void;
  onReady?: () => void;
}) {
  const client = useQueryClient();
  const peopleList = useQuery(peopleQuery(source));
  const deviceList = useQuery(devicesQuery(source));
  const verifiedList = useQuery(verifiedQuery(source));
  const [actionError, setActionError] = useState('');
  const [saved, setSaved] = useState('');
  const [revoking, setRevoking] = useState('');
  const [blockText, setBlockText] = useState('');
  const [verifyText, setVerifyText] = useState('');
  const [verifying, setVerifying] = useState<string | null>(null);

  const change = useMutation({
    mutationFn: ({ work }: { work: () => Promise<void>; note: string; policy?: Policy }) => work(),
    // Choosing a policy shows at once; anything else waits for the server.
    onMutate: async ({ policy }) => {
      if (!policy) return undefined;
      await client.cancelQueries({ queryKey: inboxKeys(source).people });
      const previous = client.getQueryData<People>(inboxKeys(source).people);
      client.setQueryData<People>(inboxKeys(source).people, (p) => (p ? { ...p, policy } : p));
      return { previous };
    },
    onSuccess: (_, { note }) => setSaved(note),
    onError: (e, _vars, saved) => {
      if (saved?.previous) client.setQueryData(inboxKeys(source).people, saved.previous);
      setActionError(message(e));
    },
    // Blocking, revoking or recognizing can change the arrivals and the header count too.
    onSettled: () => refreshInbox(client, source),
  });
  const pending = change.isPending;
  const run = (work: () => Promise<void>, note: string, policy?: Policy) => {
    setActionError('');
    change.mutate({ work, note, policy });
  };

  const people = peopleList.data ?? null;
  const devices = deviceList.data ?? null;
  const verified = verifiedList.data ?? null;
  // The page needs both lists; either failing to load is the page's error.
  const loadFailure = peopleList.error ?? deviceList.error;
  const loadError = loadFailure && !peopleList.isFetching && !deviceList.isFetching ? message(loadFailure) : '';
  const error = actionError || loadError;
  const loading = (!people || !devices) && !error;
  useEffect(() => {
    if (!loading) onReady?.();
  }, [loading, onReady]);
  useEffect(() => {
    if (!saved) return;
    const t = window.setTimeout(() => setSaved(''), 2200);
    return () => clearTimeout(t);
  }, [saved]);

  function choose(policy: Policy) {
    if (!people || people.policy === policy) return;
    run(() => source.setPolicy(policy), 'Saved', policy);
  }

  function block(e: FormEvent) {
    e.preventDefault();
    const handle = cleanHandle(blockText);
    if (!validHandle(handle) || handle === 'self') {
      setActionError('That isn’t a Buraq handle. Handles are 3 to 32 letters, numbers, dots, dashes or underscores.');
      return;
    }
    setBlockText('');
    run(() => source.block(handle), `Blocked @${handle}`);
  }

  function verify(e: FormEvent) {
    e.preventDefault();
    const handle = cleanHandle(verifyText);
    if (!validHandle(handle)) {
      setActionError('That isn’t a Buraq handle. Handles are 3 to 32 letters, numbers, dots, dashes or underscores.');
      return;
    }
    setVerifyText('');
    setVerifying(handle);
  }

  const unknown = devices?.some((d) => d.unacknowledged);
  return (
    <section className="ib ib-settings" aria-labelledby="ib-settings-title">
      <div className="ib-settings-head">
        <button type="button" className="ib-back" onClick={onBack}>
          <ArrowLeft size={17} aria-hidden="true" />
          Inbox
        </button>
        <h1 id="ib-settings-title">
          Privacy <em>&amp; devices</em>
        </h1>
        <p className="ib-saved" role="status">
          {saved && (
            <>
              <Check size={14} aria-hidden="true" />
              {saved}
            </>
          )}
        </p>
      </div>
      {error && (
        <p className="ib-error" role="alert">
          {error}
        </p>
      )}

      {loading && <ViewLoading label="Opening privacy and devices…" />}
      <fieldset className="ib-section ib-policies" disabled={!people || pending} hidden={loading}>
        <legend>
          <span className="ib-section-title">Who can deliver to you</span>
          <span className="ib-section-note">Your own devices can always reach you, unless you choose Nobody.</span>
        </legend>
        {people &&
          policies.map((p) => (
            <label key={p.value} className="ib-policy" data-on={people.policy === p.value || undefined}>
              <input type="radio" name="ib-policy" value={p.value} checked={people.policy === p.value} onChange={() => choose(p.value)} />
              <span className="ib-radio" aria-hidden="true" />
              <span className="ib-policy-text">
                <strong>
                  {p.title}
                  {p.note && <small>{p.note}</small>}
                </strong>
                <span>{p.says}</span>
              </span>
            </label>
          ))}
      </fieldset>

      {people && (
        <section className="ib-section ib-people" aria-label="People">
          <div>
            <h2 className="ib-section-title">
              <UserCheck size={16} aria-hidden="true" />
              Accepted <span>{people.approved.length}</span>
            </h2>
            {people.approved.length === 0 ? (
              <p className="ib-section-note">Accept a request and its sender shows here.</p>
            ) : (
              <ul>
                {people.approved.map((h) => (
                  <li key={h}>
                    <span>@{h}</span>
                    <button type="button" className="ib-link" disabled={pending} onClick={() => run(() => source.forget(h), `Removed @${h} from Accepted`)}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h2 className="ib-section-title">
              <UserX size={16} aria-hidden="true" />
              Blocked <span>{people.blocked.length}</span>
            </h2>
            {people.blocked.length === 0 ? (
              <p className="ib-section-note">Nobody. Blocked people are never told.</p>
            ) : (
              <ul>
                {people.blocked.map((h) => (
                  <li key={h}>
                    <span>@{h}</span>
                    <button type="button" className="ib-link" disabled={pending} onClick={() => run(() => source.unblock(h), `Unblocked @${h}`)}>
                      Unblock
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form className="ib-block-form" onSubmit={block}>
              <label className="visually-hidden" htmlFor="ib-block">
                Block a handle
              </label>
              <span aria-hidden="true">@</span>
              <input
                id="ib-block"
                value={blockText}
                placeholder="Block a handle"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setBlockText(e.target.value)}
              />
              <button type="submit" className="ib-link" disabled={!blockText.trim() || pending}>
                Block
              </button>
            </form>
          </div>
        </section>
      )}

      {people && (
        <section className="ib-section ib-verified" aria-labelledby="ib-verified-title">
          <h2 className="ib-section-title" id="ib-verified-title">
            <BadgeCheck size={16} aria-hidden="true" />
            Verified on this device <span>{verified?.length ?? ''}</span>
          </h2>
          <p className="ib-section-note">
            Buraq hands out the keys deliveries are sealed to. Comparing a safety number with someone proves those keys are
            really theirs. After that, links reach only the devices you checked, and their deliveries show as verified.
          </p>
          {verified && verified.length > 0 && (
            <ul>
              {verified.map((v) => (
                <li key={v.accountId}>
                  <span>
                    @{v.handle}
                    <small>
                      {v.devices === 1 ? 'one device' : v.devices + ' devices'} · verified {ago(v.since)}
                    </small>
                  </span>
                  <button type="button" className="ib-link" disabled={pending} onClick={() => setVerifying(v.handle)}>
                    Check
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="ib-verify-start">
            <form className="ib-block-form" onSubmit={verify}>
              <label className="visually-hidden" htmlFor="ib-verify-handle">
                Verify a handle
              </label>
              <span aria-hidden="true">@</span>
              <input
                id="ib-verify-handle"
                value={verifyText}
                placeholder="Verify a handle"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setVerifyText(e.target.value)}
              />
              <button type="submit" className="ib-link" disabled={!verifyText.trim()}>
                Compare
              </button>
            </form>
            <button type="button" className="ib-link" onClick={() => setVerifying('self')}>
              Verify your own devices
            </button>
          </div>
        </section>
      )}

      <section className="ib-section ib-devices" aria-labelledby="ib-devices-title" hidden={loading}>
        <h2 className="ib-section-title" id="ib-devices-title">
          <KeyRound size={16} aria-hidden="true" />
          Devices that can open deliveries <span>{devices?.length ?? ''}</span>
        </h2>
        {unknown && (
          <div className="ib-alert">
            <ShieldCheck size={20} aria-hidden="true" />
            <div>
              <strong>Is every device here yours?</strong>
              <p>Ones marked New joined since you last looked. Revoke any you don’t recognize.</p>
            </div>
            <button type="button" className="ib-btn" disabled={pending} onClick={() => run(() => source.recognize(), 'Thanks. All recognized')}>
              They’re all mine
            </button>
          </div>
        )}
        <ul className="ib-device-list">
          {devices?.map((d) => {
            const [Icon, kind] = kinds[d.kind] ?? [Monitor, 'Device'];
            return (
              <li key={d.id} className="ib-device" data-new={d.unacknowledged || undefined}>
                <span className="ib-device-icon" aria-hidden="true">
                  <Icon size={18} />
                </span>
                <div className="ib-device-text">
                  <strong>
                    {d.label}
                    {d.current && <small className="ib-tag">This device</small>}
                    {d.unacknowledged && <small className="ib-tag ib-tag-new">New</small>}
                  </strong>
                  <span>
                    {kind !== d.label && kind + ' · '}added {ago(d.created)} · active {ago(d.lastSeen)}
                  </span>
                  <code title="Key fingerprint. Compare it with the one shown on that device.">{grouped(d.fingerprint)}</code>
                </div>
                <button
                  type="button"
                  className={'ib-link' + (revoking === d.id ? ' ib-danger' : '')}
                  disabled={pending}
                  onClick={() => {
                    if (revoking !== d.id) {
                      setRevoking(d.id);
                      return;
                    }
                    setRevoking('');
                    run(() => source.revoke(d.id), d.current ? 'This device will get a new key' : `Revoked ${d.label}`);
                  }}
                  onBlur={() => setRevoking((r) => (r === d.id ? '' : r))}
                >
                  {revoking === d.id ? 'Revoke for good?' : 'Revoke'}
                </button>
              </li>
            );
          })}
        </ul>
        <p className="ib-section-note ib-explain">
          Every device makes its own key, and the private half never leaves it. A delivery is sealed separately for each device you
          have when it is sent, so one you add later can’t open earlier deliveries, and a revoked one can’t open new ones.
        </p>
      </section>
      {verifying && (
        <VerifySheet
          source={source}
          handle={verifying}
          onClose={(changed) => {
            setVerifying(null);
            if (changed) void refreshInbox(client, source);
          }}
        />
      )}
    </section>
  );
}
