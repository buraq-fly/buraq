// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { RecipientField, type RecipientState } from '../inbox/RecipientField';
import { DeliverLink } from '../inbox/Receipt';
import { rememberRecipients, type Outcome } from '../inbox/model';
import { marketingOrigin } from '../lib/origins';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { Archive, Check, Copy, File as FileIcon, FolderOpen, Plus, QrCode, Send, X } from 'lucide-react';
import { Lanternwing } from '../components/Lanternwing';
import { ViewLoading } from '../components/ViewLoading';
import { PassphraseInput } from '../components/PassphraseInput';
import type { TransferOptions } from '../lib/api';
import { usePlans } from '../lib/plans';
import {
  counted,
  desktop,
  duration,
  on,
  problem,
  remaining,
  size,
  type Account,
  type Problem,
  type Selection,
  type JobEvent,
  type Sent,
} from './api';

/** Paths handed over from outside, with when they came. */
export interface Incoming {
  paths: string[];
  at: number;
}

type Phase =
  | { name: 'idle' }
  | { name: 'scanning' }
  | { name: 'chosen'; selection: Selection }
  | { name: 'sending'; selection: Selection; job: number }
  | { name: 'sent'; selection: Selection }
  | { name: 'failed'; selection: Selection; problem: Problem };

interface Verify {
  code: string;
  url: string;
}

/** Launches this close together came from one multi-file right-click. */
const GATHER_MS = 2500;

export function SendPane({
  account,
  incoming,
  onAccount,
}: {
  account: Account | null | undefined;
  incoming: Incoming | null;
  onAccount: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });
  const plans = usePlans();
  const [scanProblem, setScanProblem] = useState<Problem | null>(null);
  const [over, setOver] = useState(false);
  const [ttl, setTtl] = useState<number>();
  const [downloads, setDownloads] = useState<number>();
  const [optionState, setOptionState] = useState<{ key: string; options?: TransferOptions | null; error?: Problem }>();
  const [revision, retryOptions] = useState(0);
  const signedIn = !!account;
  const sender = account?.username ?? '';
  const accountLoaded = account !== undefined;
  const optionsKey = sender + ':' + revision;
  const { options, error: optionsError } = optionState?.key === optionsKey ? optionState : {};
  const canDeliver = account?.max_delivery_recipients ?? 0;
  useEffect(() => {
    if (!accountLoaded) return;
    let active = true;
    void desktop.transferOptions(signedIn)
      .then((options) => { if (active) setOptionState({ key: optionsKey, options }); })
      .catch((error) => { if (active) setOptionState({ key: optionsKey, error: problem(error) }); });
    return () => { active = false; };
  }, [accountLoaded, signedIn, optionsKey]);
  const [locking, setLocking] = useState(false);
  const [recipients, setRecipients] = useState<string[]>([]);
  const [includePassphrase, setIncludePassphrase] = useState(false);
  const [recipientState, setRecipientState] = useState<RecipientState>({ checking: false, blocked: [] });
  const [delivered, setDelivered] = useState<Outcome[]>([]);
  const checkHandles = useCallback((handles: string[]) => desktop.inboxCheck(handles), []);
  useEffect(() => {
    const toSelf = () => setRecipients((r) => (r.includes('self') ? r : [...r, 'self']));
    window.addEventListener('buraq:deliver-self', toSelf);
    return () => window.removeEventListener('buraq:deliver-self', toSelf);
  }, []);
  const [passphrase, setPassphrase] = useState('');
  const [approvedHandles, setApprovedHandles] = useState<string[] | null>(null);
  useEffect(() => {
    setApprovedHandles(null);
    if (!canDeliver) return;
    let active = true;
    void desktop
      .inboxSettings()
      .then((s) => {
        if (active) setApprovedHandles(s.approved.map((p) => p.handle));
      })
      .catch(() => { if (active) setApprovedHandles([]); });
    return () => {
      active = false;
    };
  }, [sender, canDeliver]);
  const [link, setLink] = useState<{ link: string; copied: boolean; sent: Sent } | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [activity, setActivity] = useState('Uploading');
  const [now, setNow] = useState(0);
  const [verify, setVerify] = useState<Verify | null>(null);
  const [queued, setQueued] = useState<string[] | null>(null);
  useEffect(() => {
    if (phase.name !== 'sending') return;
    const tick = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(tick);
  }, [phase.name]);
  const lastArrival = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const samples = useRef<[number, number][]>([]);
  const jobRef = useRef<number | null>(null);
  /** Events that beat the job number back from Rust, replayed once it is known. */
  const early = useRef<JobEvent[]>([]);
  const handle = useRef<(event: JobEvent) => void>(() => {});

  const maxBytes = options?.max_transfer_bytes ?? account?.quota?.max_transfer_bytes;
  const chosenTtl = options
    ? Math.max(options.min_ttl_minutes, Math.min(ttl ?? options.default_ttl_minutes, options.max_ttl_minutes))
    : undefined;
  const chosenDownloads = options
    ? Math.min(downloads ?? options.default_downloads, options.max_downloads)
    : undefined;
  const ttlChoices = options && chosenTtl !== undefined
    ? [...new Set([...options.ttl_choices, chosenTtl])].sort((a, b) => a - b)
    : [];
  const downloadChoices = options && chosenDownloads !== undefined
    ? [...new Set([...options.download_choices, chosenDownloads])].sort((a, b) => a - b)
    : [];

  const choose = useCallback(async (paths: string[]) => {
    setScanProblem(null);
    setPhase({ name: 'scanning' });
    try {
      setPhase({ name: 'chosen', selection: await desktop.scan(paths) });
    } catch (error) {
      setScanProblem(problem(error));
      setPhase({ name: 'idle' });
    }
  }, []);

  // Files handed over from a right-click or the tray. Several launches in quick succession are
  // one selection; arrivals during a send wait their turn.
  useEffect(() => {
    if (!incoming) return;
    const gathering = incoming.at - lastArrival.current < GATHER_MS;
    lastArrival.current = incoming.at;
    const current = phaseRef.current;
    if (current.name === 'sending') {
      setQueued((waiting) => [...(waiting ?? []), ...incoming.paths]);
      return;
    }
    const paths =
      gathering && current.name === 'chosen'
        ? [...new Set([...current.selection.paths, ...incoming.paths])]
        : incoming.paths;
    void choose(paths);
  }, [incoming, choose]);

  // Dropping onto the window.
  useEffect(() => {
    const off = getCurrentWebview().onDragDropEvent((event) => {
      const kind = event.payload.type;
      if (kind === 'enter' || kind === 'over') setOver(true);
      else if (kind === 'leave') setOver(false);
      else if (kind === 'drop') {
        setOver(false);
        if (event.payload.paths.length && phaseRef.current.name !== 'sending') {
          void choose(event.payload.paths);
        }
      }
    });
    return () => void off.then((stop) => stop());
  }, [choose]);

  // What the running send reports.
  handle.current = (event: JobEvent) => {
    switch (event.type) {
      case 'link':
        setLink({ link: event.link, copied: event.copied, sent: event.sent });
        setDelivered(event.sent.delivered ?? []);
        if (event.sent.delivered?.length) rememberRecipients(event.sent.delivered.map((d) => d.handle));
        break;
      case 'verify':
        setVerify({ code: event.code, url: event.url });
        break;
      case 'verified':
        setVerify(null);
        break;
      case 'activity':
        setActivity(event.label);
        break;
      case 'progress': {
        const now = performance.now();
        samples.current = [...samples.current.filter(([at]) => now - at < 4000), [now, event.done]];
        setProgress({ done: event.done, total: event.total });
        break;
      }
      case 'done':
        setVerify(null);
        setPhase((current) =>
          current.name === 'sending' ? { name: 'sent', selection: current.selection } : current,
        );
        break;
      case 'failed':
        setVerify(null);
        setPhase((current) => {
          if (current.name !== 'sending') return current;
          if (event.problem.cancelled) return { name: 'chosen', selection: current.selection };
          return { name: 'failed', selection: current.selection, problem: event.problem };
        });
        setLink(null);
        break;
    }
  };
  useEffect(() => {
    const off = on.job((event) => {
      if (event.job === jobRef.current) handle.current(event);
      else if (jobRef.current === null) early.current = [...early.current.slice(-50), event];
    });
    return () => void off.then((stop) => stop());
  }, []);

  // A send finished with more waiting: take them up.
  useEffect(() => {
    if (queued && phase.name !== 'sending' && phase.name !== 'scanning') {
      const paths = queued;
      setQueued(null);
      void choose(paths);
    }
  }, [queued, phase.name, choose]);

  async function start() {
    if (options === undefined || (phase.name !== 'chosen' && phase.name !== 'failed')) return;
    const selection = phase.selection;
    setLink(null);
    setProgress({ done: 0, total: 0 });
    setActivity('Uploading');
    samples.current = [];
    jobRef.current = null;
    early.current = [];
    try {
      const job = await desktop.send(selection.id, {
        ttlMinutes: chosenTtl,
        maxDownloads: chosenDownloads,
        passphrase: locking ? passphrase : undefined,
        recipients: canDeliver > 0 ? recipients : [],
        includePassphrase: locking && includePassphrase && recipients.length > 0,
      });
      jobRef.current = job;
      setPhase({ name: 'sending', selection, job });
      const caught = early.current.filter((event) => event.job === job);
      early.current = [];
      for (const event of caught) handle.current(event);
    } catch (error) {
      setPhase({ name: 'failed', selection, problem: problem(error) });
    }
  }

  function reset() {
    jobRef.current = null;
    early.current = [];
    setLink(null);
    setPassphrase('');
    setLocking(false);
    setRecipients([]);
    setIncludePassphrase(false);
    setDelivered([]);
    setPhase({ name: 'idle' });
  }

  async function pick(folder: boolean) {
    setScanProblem(null);
    try {
      const selection = await desktop.pick(folder);
      if (selection) setPhase({ name: 'chosen', selection });
    } catch (error) {
      setScanProblem(problem(error));
    }
  }

  const fraction = progress.total ? progress.done / progress.total : 0;
  const speed = (() => {
    const list = samples.current;
    if (list.length < 2) return 0;
    const [t0, b0] = list[0];
    const [t1, b1] = list[list.length - 1];
    return now - t1 < 2000 && t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  })();

  if (phase.name === 'idle' || phase.name === 'scanning') {
    return (
      <div className="d-pane">
        <section className={'d-drop' + (over ? ' over' : '')} aria-label="Choose what to send">
          <div className="d-drop-art" aria-hidden="true" />
          <div className="d-drop-body">
            <Lanternwing mode={phase.name === 'scanning' ? 'preparing' : over ? 'ready' : 'idle'} />
            <h1>
              {phase.name === 'scanning' ? (
                'Looking through your files…'
              ) : over ? (
                <>
                  Let go to <em>send.</em>
                </>
              ) : (
                <>
                  What are you <em>sending?</em>
                </>
              )}
            </h1>
            <p>Drop files or folders here, or right-click them anywhere and choose Send with Buraq.</p>
            <div className="d-actions">
              <button
                type="button"
                className="d-primary"
                disabled={phase.name === 'scanning'}
                onClick={() => void pick(false)}
              >
                <Plus size={17} aria-hidden="true" />
                Choose files
              </button>
              <button
                type="button"
                className="d-secondary"
                disabled={phase.name === 'scanning'}
                onClick={() => void pick(true)}
              >
                <FolderOpen size={17} aria-hidden="true" />
                Folder
              </button>
            </div>
            {account === undefined || (options === undefined && !optionsError) ? (
              <ViewLoading label="Loading transfer limits…" compact />
            ) : (
              <p className="d-fine">{maxBytes !== undefined && `Up to ${size(maxBytes)}. `}Encrypted on this computer before it leaves.</p>
            )}
          </div>
        </section>
        {scanProblem && <ProblemNote problem={scanProblem} />}
      </div>
    );
  }

  const selection = phase.selection;
  const tooBig = maxBytes !== undefined && selection.size > maxBytes;

  return (
    <div className="d-pane">
      <section className="d-card d-file" aria-label="What you are sending">
        <span className="d-file-icon" aria-hidden="true">
          {selection.packed ? <Archive size={20} /> : <FileIcon size={20} />}
        </span>
        <div className="d-file-text">
          <h2 data-selectable>{selection.name}</h2>
          <p>
            {counted(selection)} · {size(selection.size)}
            {selection.packed && ' · sent as one ZIP'}
          </p>
        </div>
        {(phase.name === 'chosen' || phase.name === 'failed') && (
          <button type="button" className="d-icon" aria-label="Choose something else" onClick={reset}>
            <X size={18} />
          </button>
        )}
      </section>

      {(phase.name === 'chosen' || phase.name === 'failed') && (optionsError ? (
        <>
          <ProblemNote problem={optionsError} />
          <button type="button" className="d-secondary" onClick={() => retryOptions((n) => n + 1)}>Retry</button>
        </>
      ) : options === undefined ? (
        <ViewLoading label="Loading link settings…" compact />
      ) : (
        <>
          <section className="d-card d-settings" aria-label="Link settings">
            {chosenTtl !== undefined && <Chips
              label="Link works for"
              options={ttlChoices.map((minutes) => ({ value: minutes, label: duration(minutes) }))}
              value={chosenTtl}
              onChange={setTtl}
            />}
            {chosenDownloads !== undefined && <Chips
              label="Downloads"
              options={downloadChoices.map((count) => ({ value: count, label: count.toLocaleString() }))}
              value={chosenDownloads}
              onChange={setDownloads}
            />}
            <label className="d-switch">
              <input type="checkbox" checked={locking} onChange={(event) => setLocking(event.target.checked)} />
              <span>
                <strong>Add a passphrase</strong>
                <small>They need it as well as the link. Share it some other way.</small>
              </span>
            </label>
            {locking && (
              <PassphraseInput
                id="send-passphrase"
                autoFocus
                placeholder="A phrase they will type"
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
              />
            )}
          </section>
          {!account && (
            <p className="d-note">
              Sending as a guest.{' '}
              <button type="button" className="d-text-button" onClick={onAccount}>
                Sign in
              </button>{' '}
              {plans?.free ? `for links that last up to ${duration(plans.free.days * 1440)}.` : 'to send from your account.'}
            </p>
          )}
          {tooBig && (
            <ProblemNote
              problem={{
                message: `This is larger than your ${size(maxBytes ?? 0)} limit.`,
                hint: 'Choose fewer files or send them in parts.',
                cancelled: false,
                passphrase: false,
                missing: false,
              }}
            />
          )}
          {canDeliver > 0 ? (
            <section className="d-card d-settings" aria-label="Deliver to">
              <RecipientField
                maxRecipients={canDeliver}
                value={recipients}
                onChange={setRecipients}
                check={checkHandles}
                suggestions={approvedHandles}
                downloads={chosenDownloads ?? 0}
                onRaise={(count) => setDownloads(downloadChoices.find((n) => n >= count) ?? options?.max_downloads)}
                passphrase={locking}
                autoUnlock={includePassphrase}
                onAutoUnlock={setIncludePassphrase}
                onState={setRecipientState}
              />
            </section>
          ) : (
            account && (
              <button type="button" className="deliver-teaser" onClick={() => void desktop.openUrl(marketingOrigin + '/pricing/#pro')}>
                <Send size={14} aria-hidden="true" />
                <span>
                  Deliver straight to someone’s Buraq inbox <strong>with Pro</strong>
                </span>
              </button>
            )
          )}
          {phase.name === 'failed' && <ProblemNote problem={phase.problem} />}
          <button
            type="button"
            className="d-primary d-wide"
            disabled={
              tooBig ||
              (locking && !passphrase) ||
              (canDeliver > 0 && recipients.length > 0 && (recipientState.checking || recipientState.blocked.length > 0))
            }
            onClick={() => void start()}
          >
            {phase.name === 'failed'
              ? 'Try again'
              : canDeliver > 0 && recipients.length > 0
                ? `Send to ${recipients.length === 1 ? (recipients[0] === 'self' ? 'my devices' : '@' + recipients[0]) : recipients.length + ' inboxes'}`
                : 'Send'}
          </button>
        </>
      ))}

      {(phase.name === 'sending' || phase.name === 'sent') && (
        <section className="d-card d-flight" aria-live="polite">
          <div className="d-flight-mark">
            <Lanternwing
              mode={phase.name === 'sent' ? 'ready' : 'sending'}
              fill={phase.name === 'sent' ? 1 : fraction}
            />
          </div>
          <h2>
            {phase.name === 'sent' ? (
              <>
                Sent. <em>Share the link.</em>
              </>
            ) : link ? (
              'Uploading. The link already works.'
            ) : (
              'Preparing your link…'
            )}
          </h2>
          {link && <LinkField link={link.link} copied={link.copied} />}
          {link && account && canDeliver > 0 && (
            <DeliverLink
              key={link.link}
              maxRecipients={canDeliver}
              check={checkHandles}
              deliver={(handles) => desktop.inboxDeliver(link.link, handles)}
              canSkipPassphrase={false}
              locked={link.sent.locked}
              downloads={link.sent.max_downloads ?? 0}
              suggestions={approvedHandles}
              own={account.username}
              delivered={delivered}
            />
          )}
          {phase.name === 'sending' && progress.total > 0 && (
            <div
              className="d-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(fraction * 100)}
            >
              <div className="d-progress-bar">
                <span style={{ transform: `scaleX(${fraction})` }} />
              </div>
              <p>
                <span>
                  {size(progress.done)} of {size(progress.total)}
                </span>
                <span>{remaining(progress.total - progress.done, speed) ?? `${Math.round(fraction * 100)}%`}</span>
              </p>
            </div>
          )}
          {phase.name === 'sending' && activity !== 'Uploading' && (
            <p className="d-fine" role="status">{activity}</p>
          )}
          {phase.name === 'sent' && link?.sent.ttl_minutes != null && (
            <p className="d-fine">
              Expires after {duration(link.sent.ttl_minutes)}
              {link.sent.max_downloads != null && ` · ${link.sent.max_downloads.toLocaleString()} download limit`}
              {link.sent.locked && ' · Passphrase protected'}
            </p>
          )}
          <div className="d-actions">
            {phase.name === 'sending' ? (
              <>
                {activity === 'Reconnecting' && (
                  <button type="button" className="d-primary" onClick={() => void desktop.retryJob(phase.job)}>
                    Retry now
                  </button>
                )}
                <button type="button" className="d-secondary" onClick={() => void desktop.cancel(phase.job)}>
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className="d-primary" onClick={reset}>
                Send something else
              </button>
            )}
          </div>
          {queued && <p className="d-fine">{queued.length} more waiting to be chosen next.</p>}
        </section>
      )}

      {verify && phase.name === 'sending' && (
        <div className="d-sheet-backdrop">
          <section className="d-sheet" role="dialog" aria-labelledby="verify-title">
            <h2 id="verify-title">One quick check</h2>
            <p>
              Guest uploads are confirmed by a person in the browser, so nobody can flood the service. Your browser
              opened it; check that it shows this code.
            </p>
            <p className="d-code" data-selectable>
              {verify.code}
            </p>
            <div className="d-actions">
              <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(verify.url)}>
                Open the browser again
              </button>
              <button type="button" className="d-text-button" onClick={() => void desktop.cancel(phase.job)}>
                Cancel
              </button>
            </div>
            <p className="d-fine">
              Signed in, there is no check.{' '}
              <button type="button" className="d-text-button" onClick={onAccount}>
                Sign in
              </button>
            </p>
          </section>
        </div>
      )}
    </div>
  );
}

function LinkField({ link, copied }: { link: string; copied: boolean }) {
  const [justCopied, setJustCopied] = useState(copied);
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null);
  useEffect(() => {
    if (!justCopied) return;
    const timer = setTimeout(() => setJustCopied(false), 2600);
    return () => clearTimeout(timer);
  }, [justCopied]);
  return (
    <>
      <div className="d-link">
        <input readOnly value={link} aria-label="Link" onFocus={(event) => event.target.select()} />
        <button
          type="button"
          className="d-primary"
          onClick={() => void desktop.copy(link).then(() => setJustCopied(true))}
        >
          {justCopied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          {justCopied ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          className="d-secondary d-square"
          aria-label={qr ? 'Hide the QR code' : 'Show a QR code for a phone'}
          aria-pressed={!!qr}
          onClick={() => (qr ? setQr(null) : void desktop.qr(link).then(setQr))}
        >
          <QrCode size={17} aria-hidden="true" />
        </button>
      </div>
      {qr && (
        <figure className="d-qr">
          <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} role="img" aria-label="QR code of the link">
            <rect x="-2" y="-2" width={qr.size + 4} height={qr.size + 4} fill="#fff" />
            <path d={qr.path} fill="#1d1420" />
          </svg>
          <figcaption>Scan to open the link on your phone.</figcaption>
        </figure>
      )}
    </>
  );
}

function Chips<T extends number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="d-chips">
      <legend>{label}</legend>
      <div>
        {options.map((option) => (
          <button
            type="button"
            key={option.value}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function ProblemNote({ problem }: { problem: Problem }) {
  return (
    <div className="d-problem" role="alert">
      <strong>{problem.message}</strong>
      {problem.hint && <span>{problem.hint}</span>}
    </div>
  );
}
