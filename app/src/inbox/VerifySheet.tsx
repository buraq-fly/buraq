// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Compares a safety number with someone, out of band. When both screens show the same digits,
// the device keys deliveries are sealed to are the ones that person really has.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, Copy, Globe, Monitor, ShieldAlert, ShieldCheck, Smartphone, Terminal, X } from 'lucide-react';
import { ApiClientError } from '../lib/api';
import { ViewLoading } from '../components/ViewLoading';
import { ago, safetyGroups, type InboxSource, type Verification } from './model';
import { inboxKey } from './queries';

const kinds: Record<string, [typeof Globe, string]> = {
  web: [Globe, 'Browser'],
  desktop: [Monitor, 'Desktop app'],
  cli: [Terminal, 'Command line'],
  android: [Smartphone, 'Android app'],
};

function problem(e: unknown) {
  if (e instanceof ApiClientError && e.status === 404) {
    return 'You can verify people you have exchanged deliveries with, accepted, or can deliver to.';
  }
  return e instanceof Error && e.message ? e.message : 'That did not load. Check your connection and try again.';
}

export function VerifySheet({
  source,
  handle,
  onClose,
}: {
  source: InboxSource;
  /** A handle, or `self` for your own devices. */
  handle: string;
  onClose: (changed: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const client = useQueryClient();
  const key = [...inboxKey(source.account), 'verification', handle] as const;
  const verification = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.verify(handle, signal),
    gcTime: 0,
  });
  const found = verification.data;
  const setFound = (next: Verification) => client.setQueryData<Verification>(key, (current) => current && next);
  const [actionError, setError] = useState('');
  const error = actionError || (verification.error ? problem(verification.error) : '');
  const change = useMutation({ mutationFn: (work: () => Promise<void>) => work() });
  const busy = change.isPending;
  const [copied, setCopied] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const changed = useRef(false);

  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);

  async function run(work: () => Promise<void>) {
    setError('');
    try {
      await change.mutateAsync(work);
      changed.current = true;
    } catch (e) {
      setError(problem(e));
    }
  }

  const name = found ? (found.own ? 'your devices' : '@' + found.handle) : handle === 'self' ? 'your devices' : '@' + handle;
  const current = found?.verifiedAt != null && found.added === 0;
  const groups = found ? safetyGroups(found.safetyNumber) : [];

  return (
    <dialog
      ref={dialog}
      className="ib-verify"
      aria-labelledby="ib-verify-title"
      onClose={() => onClose(changed.current)}
      onClick={(event) => {
        if (event.target === event.currentTarget) dialog.current?.close();
      }}
    >
      <div className="ib-verify-body">
        <header className="ib-verify-head">
          <span className="ib-verify-seal" aria-hidden="true">
            <ShieldCheck size={20} />
          </span>
          <h2 id="ib-verify-title">
            Verify <em>{name}</em>
          </h2>
          <button type="button" className="ib-icon" aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={18} />
          </button>
        </header>

        <p className="ib-verify-lede">
          {found?.own
            ? 'Open Verify on another of your devices and check that it shows the same number.'
            : `Compare this number with ${name} in person, on a call, or over another channel you trust. If both screens match, your deliveries reach only their real devices.`}
        </p>

        {!found && !error && <ViewLoading label="Working out the safety number…" compact />}

        {error && (
          <p className="ib-error" role="alert">
            {error}{' '}
            {verification.isError && !(verification.error instanceof ApiClientError && verification.error.status === 404) && (
              <button type="button" className="ib-link" disabled={verification.isFetching}
                onClick={() => { setError(''); void verification.refetch(); }}>
                Try again
              </button>
            )}
          </p>
        )}

        {found && (
          <>
            {found.verifiedAt != null && (
              <p className="ib-verify-state" data-tone={found.added > 0 ? 'warn' : 'good'} role="status">
                {found.added > 0 ? <ShieldAlert size={16} aria-hidden="true" /> : <ShieldCheck size={16} aria-hidden="true" />}
                {found.added > 0
                  ? `${found.added === 1 ? 'A device was' : found.added + ' devices were'} added since you verified ${ago(found.verifiedAt)}. Until you compare again, links go only to the verified ones.`
                  : found.removed > 0
                    ? `Verified ${ago(found.verifiedAt)}. ${found.removed === 1 ? 'One device is' : found.removed + ' devices are'} gone since; the rest are unchanged.`
                    : `Verified ${ago(found.verifiedAt)}. Nothing changed since.`}
              </p>
            )}

            {found.devices.length === 0 ? (
              <p className="ib-section-note">There are no inbox devices for {name} yet, so there is nothing to compare.</p>
            ) : (
              <>
                <div className="ib-safety" aria-label={'Safety number ' + groups.join(' ')} data-selectable>
                  {groups.map((g, i) => (
                    <span key={i} style={{ '--i': i } as CSSProperties}>
                      {g}
                    </span>
                  ))}
                </div>
                <p className="ib-verify-note">
                  Covers {found.devices.length === 1 ? 'one device' : found.devices.length + ' devices'}
                  {found.own ? '' : ` of theirs and ${found.myDevices === 1 ? 'one' : found.myDevices} of yours`}. Adding or
                  removing a device changes it.
                </p>
                {/* The service names someone's devices only once they accepted you or sent you something. */}
                {found.devices.every((d) => d.created) && (
                  <ul className="ib-verify-devices">
                    {found.devices.map((d) => {
                      const [Icon, kind] = kinds[d.kind] ?? [Monitor, 'Device'];
                      return (
                        <li key={d.id}>
                          <Icon size={15} aria-hidden="true" />
                          <span>{d.label}</span>
                          <small>
                            {kind !== d.label ? kind + ' · ' : ''}added {ago(d.created)}
                          </small>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>

      {found && found.devices.length > 0 && (
        <footer className="ib-verify-actions">
          {found.verifiedAt != null && (
            <button
              type="button"
              className="ib-link"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await source.unverify(found.accountId);
                  setFound({ ...found, verifiedAt: null, added: 0, removed: 0 });
                })
              }
            >
              Stop verifying
            </button>
          )}
          <span className="ib-verify-spacer" />
          <button
            type="button"
            className="ib-btn"
            onClick={() =>
              void source.copy(groups.join(' ')).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              })
            }
          >
            {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          {confirmed || current ? (
            <button type="button" className="ib-btn ib-btn-primary" onClick={() => dialog.current?.close()}>
              <Check size={16} aria-hidden="true" />
              Done
            </button>
          ) : (
            <button
              type="button"
              className="ib-btn ib-btn-primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await source.confirmVerified(found);
                  setConfirmed(true);
                  setFound({ ...found, verifiedAt: Math.floor(Date.now() / 1000), added: 0, removed: 0 });
                })
              }
            >
              <ShieldCheck size={16} aria-hidden="true" />
              They match
            </button>
          )}
        </footer>
      )}
    </dialog>
  );
}
