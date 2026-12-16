// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// The inbox, shared by the web app and the desktop window. It reads as an arrivals board:
// every delivery is a ticket with a stub to act on. The layout follows the space it is given.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  AtSign,
  BellOff,
  Check,
  Copy,
  Ellipsis,
  Flag,
  Inbox as InboxIcon,
  KeyRound,
  LockKeyhole,
  MonitorSmartphone,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  Undo2,
  UserCheck,
  UserX,
  X,
} from 'lucide-react';
import { Lanternwing } from '../components/Lanternwing';
import { ViewLoading } from '../components/ViewLoading';
import { InboxSetupRequired, ago, bytes, ends, life, motionOk, policies, type Arrival, type InboxSource, type SetupStep, type Snapshot } from './model';
import { InboxSettings } from './InboxSettings';
import { VerifySheet } from './VerifySheet';
import { arrivalsQuery, inboxKeys, refreshInbox, updateArrivals, useInboxWatch } from './queries';
import { useGuideCue } from '../components/Guide';
import { inboxPrivacyCue } from '../components/guide-cues';
import './inbox.css';
import { isUnlimited } from '../lib/downloads';

const message = (e: unknown) =>
  e instanceof Error && e.message ? e.message : 'Something went wrong. Check your connection and try again.';

/** Something done to tickets on the board. */
interface Act {
  ids: string[];
  work: () => Promise<void>;
  after?: string;
  undo?: () => Promise<void>;
  /** False when the tickets stay, as accepted requests do. */
  remove: boolean;
}

/** What the board looks like once `act` has gone through. */
function apply(snap: Snapshot, act: Act): Snapshot {
  if (!act.ids.length) return snap;
  return {
    ...snap,
    items: act.remove
      ? snap.items.filter((i) => !act.ids.includes(i.id))
      : snap.items.map((i) => (act.ids.includes(i.id) ? { ...i, request: false } : i)),
  };
}

interface Toast {
  id: number;
  text: string;
  undo?: () => Promise<void>;
}

export function Inbox({
  source,
  handle,
  settings,
  onSettings,
  onCount,
  onReady,
  onSignIn,
  onCreate,
  onSendToSelf,
  active = true,
}: {
  /** False while the inbox is mounted but another tab is showing. */
  active?: boolean;
  /** Null when nobody is signed in. */
  source: InboxSource | null;
  handle?: string;
  settings: boolean;
  onSettings: (open: boolean) => void;
  onCount?: (unread: number) => void;
  onReady?: () => void;
  onSignIn: () => void;
  onCreate?: () => void;
  /** Offered in the empty state to people who can deliver, so they can try it on themselves. */
  onSendToSelf?: () => void;
}) {
  if (!source) return <Welcome onSignIn={onSignIn} onCreate={onCreate} />;
  if (settings) return <InboxSettings source={source} onBack={() => onSettings(false)} onReady={onReady} />;
  return (
    <Arrivals
      source={source}
      handle={handle}
      active={active}
      onSettings={() => onSettings(true)}
      onCount={onCount}
      onReady={onReady}
      onSendToSelf={onSendToSelf}
    />
  );
}

function Arrivals({
  source,
  handle,
  active,
  onSettings,
  onCount,
  onReady,
  onSendToSelf,
}: {
  source: InboxSource;
  handle?: string;
  active: boolean;
  onSettings: () => void;
  onCount?: (unread: number) => void;
  onReady?: () => void;
  onSendToSelf?: () => void;
}) {
  const client = useQueryClient();
  const list = useQuery(arrivalsQuery(source));
  useInboxWatch(source);
  const [folder, setFolder] = useState<'arrivals' | 'requests'>('arrivals');
  // What the person did that failed. A failed load is the query's own error, below.
  const [actionError, setActionError] = useState('');
  const [settingUp, setSettingUp] = useState(false);
  const [setupStep, setSetupStep] = useState<SetupStep | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const setupCancelled = useRef(false);
  const [leaving, setLeaving] = useState<Set<string>>(() => new Set());
  const [toast, setToast] = useState<Toast | null>(null);
  const [handleCopied, setHandleCopied] = useState(false);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  // The ticket whose buttons are disabled: set on the first click, before the leave animation, so
  // a second click can't send the same action twice.
  const [busy, setBusy] = useState<string | null>(null);
  // Removed here, so a list the server answered before it applied the removal can't bring them
  // back for a moment. Forgotten once a fetched list no longer has them.
  const gone = useRef(new Set<string>());
  // Try again hides the load error until that fetch answers, so the person sees it working.
  const [retrying, setRetrying] = useState(false);

  const action = useMutation({
    mutationKey: [...inboxKeys(source).list, 'act'],
    mutationFn: (act: Act) => act.work(),
    // Optimistic: the ticket leaves the board as soon as its animation ends. A list fetched while
    // the change is in flight cannot bring it back (`inFlight` below), nor one fetched just after
    // (`gone`), and a failure puts the board back as it was and keeps the error on screen until the
    // next successful load, as before. See guides/optimistic-updates.md, "Via the cache".
    onMutate: async (act) => {
      await client.cancelQueries({ queryKey: inboxKeys(source).list });
      const previous = client.getQueryData<Snapshot>(inboxKeys(source).list);
      updateArrivals(client, source, (snap) => apply(snap, act));
      return { previous };
    },
    onError: (e, _act, saved) => {
      if (saved?.previous) client.setQueryData(inboxKeys(source).list, saved.previous);
      setActionError(message(e));
    },
    onSuccess: (_, act) => {
      if (act.remove) for (const id of act.ids) gone.current.add(id);
      // A list fetched while this was in flight may still hold the tickets; it is out of date now.
      updateArrivals(client, source, (snap) => apply(snap, act));
      if (act.after) say(act.after, act.undo);
      return refreshInbox(client, source);
    },
  });
  // Tickets on their way out, and requests being accepted, stay that way while the change is in
  // flight, even if the event stream refetches the list in the meantime.
  const inFlight = useMutationState({
    filters: { mutationKey: [...inboxKeys(source).list, 'act'], status: 'pending' },
    select: (mutation) => mutation.state.variables as Act | undefined,
  });

  const setupRequired = list.error instanceof InboxSetupRequired;
  const snap = useMemo(() => {
    if (setupRequired || !list.data) return null;
    const shown = inFlight.reduce((s, act) => (act ? apply(s, act) : s), list.data);
    return gone.current.size ? { ...shown, items: shown.items.filter((i) => !gone.current.has(i.id)) } : shown;
  }, [list.data, setupRequired, inFlight]);
  // A failed load stays on screen while it is fetched again in the background (the stream, the
  // poll, a reconnect), as before; only Try again clears it until its answer.
  const loadError = list.isError && !retrying ? message(list.error) : '';
  const error = actionError || loadError;

  // Each answer from the server, and only those (not an optimistic change or a rollback): the
  // latest list wins, so an earlier action's failure stops mattering, and deliveries that landed
  // while the screen was open glide in. The first answer after opening the screen just appears.
  const wasFetching = useRef(list.isFetching);
  useEffect(() => {
    const finished = wasFetching.current && !list.isFetching;
    wasFetching.current = list.isFetching;
    if (!finished) return;
    setRetrying(false);
    if (list.status !== 'success' || !list.data) return;
    setActionError('');
    const fetched = list.data.items;
    for (const id of gone.current) if (!fetched.some((i) => i.id === id)) gone.current.delete(id);
    if (seen.current) {
      const landed = fetched.filter((i) => !seen.current!.has(i.id) && !gone.current.has(i.id)).map((i) => i.id);
      if (landed.length) setFresh(new Set(landed));
    }
    seen.current = new Set(fetched.map((i) => i.id));
  }, [list.isFetching]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (setupRequired) onCount?.(0);
    else if (snap) onCount?.(snap.unread);
  }, [snap?.unread, setupRequired, onCount]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const clock = window.setInterval(() => setTick((t) => t + 1), 60000);
    return () => clearInterval(clock);
  }, []);
  // Lets the desktop skip notifications for what is already on screen.
  useEffect(() => {
    source.visible?.(active);
    return () => source.visible?.(false);
  }, [source, active]);

  async function enableInbox() {
    if (settingUp || !source.setup) return;
    setSettingUp(true);
    setActionError('');
    setupCancelled.current = false;
    try {
      await source.setup(setSetupStep);
      if (!setupCancelled.current) await refreshInbox(client, source);
    } catch (e) {
      if (!setupCancelled.current) setActionError(message(e));
    } finally {
      setSettingUp(false);
      setSetupStep(null);
      setCodeCopied(false);
    }
  }

  function cancelSetup() {
    setupCancelled.current = true;
    setSetupStep(null);
    void source.cancelSetup?.();
  }

  const loading = !snap && !error;
  useEffect(() => {
    if (!loading) onReady?.();
  }, [loading, onReady]);

  useEffect(() => {
    if (!toast) return;
    const gone = window.setTimeout(() => setToast(null), toast.undo ? 7000 : 4200);
    return () => clearTimeout(gone);
  }, [toast]);

  const say = (text: string, undo?: () => Promise<void>) => setToast({ id: Date.now(), text, undo });

  async function act(
    ids: string[],
    work: () => Promise<void>,
    after?: string,
    undo?: () => Promise<void>,
    remove = true,
  ) {
    setBusy(ids[0] ?? null);
    setActionError('');
    if (ids.length) {
      setLeaving((s) => new Set([...s, ...ids]));
      if (motionOk()) await new Promise((r) => setTimeout(r, 200));
    }
    try {
      await action.mutateAsync({ ids, work, after, undo, remove });
    } catch {
      /* Shown by onError. */
    } finally {
      setBusy(null);
      setLeaving((s) => {
        const next = new Set(s);
        for (const id of ids) next.delete(id);
        return next;
      });
    }
  }

  const read = useMutation({
    mutationFn: (id: string) => source.read(id),
    onMutate: async (id) => {
      await client.cancelQueries({ queryKey: inboxKeys(source).list });
      updateArrivals(client, source, (s) => ({
        ...s,
        unread: Math.max(0, s.unread - (s.items.some((i) => i.id === id && i.unread) ? 1 : 0)),
        items: s.items.map((i) => (i.id === id ? { ...i, unread: false } : i)),
      }));
    },
    // Opening already worked; only the read mark failed. The next list shows the truth.
    onError: () => refreshInbox(client, source),
  });

  function open(a: Arrival) {
    source.open(a);
    if (a.unread) read.mutate(a.id);
  }

  const items = snap?.items.filter((i) => i.request === (folder === 'requests')) ?? [];
  const newCount = snap?.items.filter((i) => !i.request && i.unread).length ?? 0;
  const who = (a: Arrival) => (a.self ? 'your devices' : a.sender ? '@' + a.sender : 'an unconfirmed sender');

  useGuideCue(active && !loading && !!snap && !setupStep && !verifying ? inboxPrivacyCue() : null);

  if (loading) return active ? <ViewLoading label="Opening your inbox…" /> : null;

  return (
    <section className="ib" aria-labelledby="ib-title">
      <header className="ib-hero">
        <div className="ib-hero-copy">
          <p className="ib-eyebrow">
            <span>Arrivals</span>
            {handle && (
              <button
                type="button"
                className="ib-handle"
                title="Copy your handle to share it"
                onClick={() =>
                  void source.copy('@' + handle).then(() => {
                    setHandleCopied(true);
                    setTimeout(() => setHandleCopied(false), 1800);
                  })
                }
              >
                <AtSign size={13} aria-hidden="true" />
                {handle}
                {handleCopied ? <Check size={13} aria-label="Copied" /> : <Copy size={13} aria-hidden="true" />}
              </button>
            )}
          </p>
          <h1 id="ib-title">
            {newCount > 0 ? (
              <>
                {newCount === 1 ? 'Something' : newCount + ' things'} <em>just landed.</em>
              </>
            ) : (
              <>
                Your <em>arrivals.</em>
              </>
            )}
          </h1>
          <p className="ib-lede">Sealed so only your devices can open them. Nothing downloads until you choose.</p>
        </div>
        <button
          type="button"
          className="ib-icon ib-hero-settings"
          data-tour="inbox-privacy"
          aria-label="Privacy and devices"
          title="Privacy and devices"
          onClick={onSettings}
        >
          <Settings2 size={19} />
        </button>
      </header>

      <div className="ib-bar">
        <div className="ib-folders" role="tablist" aria-label="Inbox folders" data-folder={folder}>
          <span className="ib-folder-pill" aria-hidden="true" />
          <button role="tab" type="button" aria-selected={folder === 'arrivals'} onClick={() => setFolder('arrivals')}>
            Inbox
            {newCount > 0 && <span className="ib-count">{newCount}</span>}
          </button>
          <button role="tab" type="button" aria-selected={folder === 'requests'} onClick={() => setFolder('requests')}>
            Requests
            {(snap?.requests ?? 0) > 0 && <span className="ib-count ib-count-quiet">{snap?.requests}</span>}
          </button>
        </div>
      </div>

      {snap && snap.newDevices > 0 && (
        <aside className="ib-alert" role="status">
          <ShieldCheck size={20} aria-hidden="true" />
          <div>
            <strong>A new device can open your deliveries.</strong>
            <p>If you just signed in somewhere, that is it. If not, revoke it.</p>
          </div>
          <button type="button" className="ib-btn" onClick={onSettings}>
            Review
          </button>
        </aside>
      )}

      {folder === 'requests' && snap && (
        <p className="ib-folder-note">
          <BellOff size={15} aria-hidden="true" />
          First-time senders wait here, without notifications. Accept to let them reach your inbox. Block, and they are never told.
        </p>
      )}

      {setupStep && (
        <section className="ib-setup" aria-labelledby="ib-setup-title">
          <h2 id="ib-setup-title">Approve this device</h2>
          <p>Your browser opened. Enter this code there and confirm with a passkey.</p>
          <div className="ib-setup-code">
            <code data-selectable>{setupStep.code}</code>
            <button
              type="button"
              className="ib-btn"
              onClick={() =>
                void source.copy(setupStep.code).then(() => {
                  setCodeCopied(true);
                  window.setTimeout(() => setCodeCopied(false), 2000);
                })
              }
            >
              {codeCopied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              {codeCopied ? 'Copied' : 'Copy code'}
            </button>
          </div>
          <p className="ib-setup-other">
            On another device, open <span data-selectable>{setupStep.url}</span>
          </p>
          <button type="button" className="ib-btn" onClick={cancelSetup}>
            Cancel
          </button>
        </section>
      )}

      {error && !setupStep && (
        <p className="ib-error" role="alert">
          {error}{' '}
          <button
            type="button"
            className="ib-link"
            disabled={settingUp}
            onClick={() => {
              if (setupRequired && source.setup) void enableInbox();
              else {
                setActionError('');
                setRetrying(true);
                void list.refetch();
              }
            }}
          >
            {setupRequired && source.setup ? (settingUp ? 'Waiting for approval…' : 'Enable inbox') : 'Try again'}
          </button>
        </p>
      )}

      {snap && items.length === 0 && (
        <div className="ib-empty">
          <Lanternwing />
          {folder === 'requests' ? (
            <>
              <h2>
                No one <em>waiting.</em>
              </h2>
              <p>{policies.find((p) => p.value === 'requests')!.says}</p>
              <button type="button" className="ib-link" onClick={onSettings}>
                Choose who can reach you
              </button>
            </>
          ) : (
            <>
              <h2>
                A clear <em>runway.</em>
              </h2>
              <p>
                When someone sends to {handle ? <strong>@{handle}</strong> : 'your handle'}, it lands here, sealed so only your devices
                can open it. No link to lose in a chat.
              </p>
              <div className="ib-empty-actions">
                {handle && (
                  <button
                    type="button"
                    className="ib-btn ib-btn-primary"
                    onClick={() => void source.copy('@' + handle).then(() => say(`Copied @${handle}. Share it with people who send you files.`))}
                  >
                    <AtSign size={16} aria-hidden="true" />
                    Share your handle
                  </button>
                )}
                {onSendToSelf && (
                  <button type="button" className="ib-btn" onClick={onSendToSelf}>
                    <MonitorSmartphone size={16} aria-hidden="true" />
                    Send a file to your devices
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {items.length > 0 && (
        <ol className="ib-list">
          {items.map((a, n) => (
            <Ticket
              key={a.id}
              arrival={a}
              index={n}
              fresh={fresh.has(a.id)}
              leaving={leaving.has(a.id)}
              busy={busy === a.id}
              onOpen={() => open(a)}
              onCopy={() => source.copy(a.link!)}
              onRead={() => void act([], () => source.read(a.id), 'Marked as read on all your devices.')}
              onAccept={() =>
                void act([a.id], () => source.accept(a.id), `${who(a)} can now deliver straight to your inbox.`, undefined, false)
              }
              onDismiss={() =>
                void act([a.id], () => source.dismiss(a.id), a.request ? 'Request removed.' : 'Removed. Its key is gone for good.')
              }
              onBlock={() =>
                void act(
                  snap!.items.filter((i) => i.sender === a.sender).map((i) => i.id),
                  () => source.block(a.sender),
                  `Blocked @${a.sender}. They are not told.`,
                  () => source.unblock(a.sender),
                )
              }
              onReport={() => source.report(a)}
              onVerify={() => setVerifying(a.sender)}
            />
          ))}
        </ol>
      )}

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

      <div className="ib-toast-zone" aria-live="polite">
        {toast && (
          <div className="ib-toast" key={toast.id}>
            <span>{toast.text}</span>
            {toast.undo && (
              <button
                type="button"
                onClick={() => {
                  const undo = toast.undo!;
                  setToast(null);
                  void undo()
                    .then(() => say('Undone. They can reach you again.'))
                    .catch((e) => setActionError(message(e)))
                    .finally(() => void refreshInbox(client, source));
                }}
              >
                <Undo2 size={14} aria-hidden="true" />
                Undo
              </button>
            )}
            <button type="button" className="ib-toast-close" aria-label="Close" onClick={() => setToast(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function Ticket({
  arrival: a,
  index,
  fresh,
  leaving,
  busy,
  onOpen,
  onCopy,
  onRead,
  onAccept,
  onDismiss,
  onBlock,
  onReport,
  onVerify,
}: {
  arrival: Arrival;
  index: number;
  fresh: boolean;
  leaving: boolean;
  busy: boolean;
  onOpen: () => void;
  onCopy: () => Promise<void>;
  onRead: () => void;
  onAccept: () => void;
  onDismiss: () => void;
  onBlock: () => void;
  onReport: () => void;
  onVerify: () => void;
}) {
  const [more, setMore] = useState(false);
  const [blocking, setBlocking] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!blocking) return;
    const off = window.setTimeout(() => setBlocking(false), 4000);
    return () => clearTimeout(off);
  }, [blocking]);
  const spent = a.downloadsLeft === 0;
  const unopenable = a.seal === 'elsewhere' || a.seal === 'invalid';
  const from = a.self ? (a.fromHere ? 'You, from this device' : 'You, from another device') : a.sender ? '@' + a.sender : 'Unconfirmed sender';
  const title =
    a.seal === 'ready' ? a.name : a.seal === 'locked' ? 'Passphrase protected' : a.seal === 'elsewhere' ? 'Sealed for another device' : 'Could not be verified';
  const hint = !a.sender && !a.self ? 'The sender could not be confirmed.' : a.trust === 'unconfirmed'
    ? `You verified @${a.sender}, but this was not sealed by one of their verified devices. Unless they told you about a new device, don't open it.`
    : a.request
    ? `First delivery from @${a.sender}. Nothing opens until you accept.`
    : a.seal === 'locked'
      ? a.self
        ? 'Opens with the passphrase you set.'
        : `@${a.sender} shares the passphrase with you separately.`
      : a.seal === 'elsewhere'
        ? 'It was sealed for your other devices, or for one since removed. Open it on a device that has it.'
        : a.seal === 'invalid'
          ? 'Its key did not check out, so it was not opened. Remove it, or ask for it again.'
          : '';
  const rootLink = !!a.link?.includes('#r.');
  return (
    <li
      className="ib-ticket"
      data-unread={(a.unread && !a.request) || undefined}
      data-seal={a.seal}
      data-trust={a.trust !== 'unverified' ? a.trust : undefined}
      data-request={a.request || undefined}
      data-fresh={fresh || undefined}
      data-leaving={leaving || undefined}
      style={{ '--i': Math.min(index, 8) } as CSSProperties}
      aria-busy={busy}
    >
      <div className="ib-ticket-body">
        <div className="ib-route">
          <span className="ib-avatar" aria-hidden="true">
            {a.self ? <MonitorSmartphone size={15} /> : a.sender.slice(0, 1).toUpperCase()}
          </span>
          <span className="ib-from">{from}</span>
          {a.trust === 'verified' && (
            <button type="button" className="ib-trust" data-trust="verified" title="Sealed by a device you verified" onClick={onVerify}>
              <ShieldCheck size={13} aria-hidden="true" />
              Verified
            </button>
          )}
          {a.trust === 'unverified' && !a.request && !a.self && a.sender && (
            <button
              type="button"
              className="ib-trust"
              data-trust="unverified"
              title={`Compare a safety number with @${a.sender} to confirm who sent this`}
              onClick={onVerify}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              Verify<span className="ib-trust-note">optional</span>
            </button>
          )}
          {a.trust === 'unconfirmed' && a.sender && (
            <button type="button" className="ib-trust" data-trust="unconfirmed" title="Not sealed by a verified device" onClick={onVerify}>
              <ShieldAlert size={13} aria-hidden="true" />
              Unconfirmed
            </button>
          )}
          <time dateTime={new Date(a.created * 1000).toISOString()}>{ago(a.created)}</time>
          {a.unread && !a.request && <span className="ib-new">New</span>}
        </div>
        <h3 className="ib-name" data-selectable>
          {a.seal === 'locked' && <LockKeyhole size={16} aria-hidden="true" />}
          {a.seal === 'invalid' && <TriangleAlert size={16} aria-hidden="true" />}
          <span>{title}</span>
        </h3>
        <p className="ib-facts">
          {a.size !== null && <span>{bytes(a.size)}</span>}
          <span>{ends(a.expires)}</span>
          <span>{spent ? 'no downloads left' : isUnlimited(a.maxDownloads) ? 'no download limit' : `${a.downloadsLeft} of ${a.maxDownloads} downloads left`}</span>
        </p>
        {hint && <p className="ib-hint">{hint}</p>}
        <div className="ib-life" aria-hidden="true">
          <span style={{ transform: `scaleX(${life(a)})` }} />
        </div>
      </div>
      <div className="ib-stub">
        {a.request ? (
          <>
            <button type="button" className="ib-btn ib-btn-primary" disabled={busy} onClick={onAccept}>
              <UserCheck size={16} aria-hidden="true" />
              Accept
            </button>
            <button
              type="button"
              className={'ib-btn' + (blocking ? ' ib-btn-danger' : '')}
              disabled={busy}
              onClick={() => (blocking ? onBlock() : setBlocking(true))}
            >
              <UserX size={16} aria-hidden="true" />
              {blocking ? 'Block for good?' : 'Block'}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="ib-btn ib-btn-primary" disabled={busy || !a.link || spent} onClick={onOpen}>
              {a.seal === 'locked' ? <KeyRound size={16} aria-hidden="true" /> : <ArrowDownToLine size={16} aria-hidden="true" />}
              {spent ? 'All downloaded' : unopenable ? 'Can’t open here' : a.seal === 'locked' ? 'Unlock' : 'Download'}
            </button>
          </>
        )}
        <div className="ib-stub-tools">
          {!a.request && (
            <button
              type="button"
              className="ib-icon"
              disabled={!a.link}
              aria-label={copied ? 'Link copied' : 'Copy link'}
              title={rootLink ? 'Copy link. It opens without the passphrase, so keep it to yourself' : 'Copy link'}
              onClick={() =>
                void onCopy().then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                })
              }
            >
              {copied ? <Check size={17} /> : <Copy size={17} />}
            </button>
          )}
          <button type="button" className="ib-icon" aria-label="More" aria-expanded={more} onClick={() => setMore(!more)}>
            <Ellipsis size={18} />
          </button>
        </div>
      </div>
      {more && (
        <div className="ib-more">
          {a.unread && !a.request && (
            <button type="button" className="ib-link" onClick={onRead}>
              <Check size={14} aria-hidden="true" />
              Mark as read
            </button>
          )}
          {!a.self && a.sender && a.trust === 'unverified' && (
            <button type="button" className="ib-link" onClick={onVerify}>
              <ShieldCheck size={14} aria-hidden="true" />
              Verify @{a.sender}
            </button>
          )}
          {a.link && !a.self && (
            <button type="button" className="ib-link" onClick={onReport}>
              <Flag size={14} aria-hidden="true" />
              Report
            </button>
          )}
          {!a.self && !a.request && a.sender && (
            <button type="button" className={'ib-link' + (blocking ? ' ib-danger' : '')} onClick={() => (blocking ? onBlock() : setBlocking(true))}>
              <UserX size={14} aria-hidden="true" />
              {blocking ? `Block @${a.sender} and remove all they sent?` : `Block @${a.sender}`}
            </button>
          )}
          <button type="button" className="ib-link" onClick={onDismiss}>
            <X size={14} aria-hidden="true" />
            Remove
          </button>
        </div>
      )}
    </li>
  );
}

function Welcome({ onSignIn, onCreate }: { onSignIn: () => void; onCreate?: () => void }) {
  const points: [typeof ShieldCheck, string, string][] = [
    [ShieldCheck, 'Sealed for your devices', 'Each delivery is locked to keys only your devices hold. Buraq can’t open it.'],
    [InboxIcon, 'No link to lose', 'No digging through chats. It waits here until it ends, on every device you use.'],
    [BellOff, 'You choose who gets in', 'Someone new waits quietly in Requests. Block anyone, and they are never told.'],
  ];
  return (
    <section className="ib ib-welcome" aria-labelledby="ib-welcome-title">
      <header className="ib-hero ib-hero-tall">
        <div className="ib-hero-copy">
          <p className="ib-eyebrow">
            <span>Inbox</span>
          </p>
          <h1 id="ib-welcome-title">
            Files that <em>come to you.</em>
          </h1>
          <p className="ib-lede">People send to your handle. It lands here, end-to-end encrypted, ready when you are.</p>
          <div className="ib-hero-actions">
            {onCreate && (
              <button type="button" className="ib-btn ib-btn-primary ib-btn-large" onClick={onCreate}>
                Create a free account
              </button>
            )}
            <button type="button" className={'ib-btn ib-btn-large' + (onCreate ? '' : ' ib-btn-primary')} onClick={onSignIn}>
              Sign in
            </button>
          </div>
          <p className="ib-fine">Sign in with a passkey to receive files here.</p>
        </div>
      </header>
      <ul className="ib-points">
        {points.map(([Icon, title, text], i) => (
          <li key={title} style={{ '--i': i } as CSSProperties}>
            <Icon size={20} aria-hidden="true" />
            <strong>{title}</strong>
            <span>{text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
