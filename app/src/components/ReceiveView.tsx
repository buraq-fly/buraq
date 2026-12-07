// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  ArrowRight,
  Download,
  File,
  KeyRound,
  Link2Off,
  LockKeyhole,
  RotateCw,
} from 'lucide-react';
import { CryptoStream } from '../lib/crypto';
import {
  info,
  humanSize,
  finishSession,
  LINK_NOT_FOUND,
  parseLink,
  receiveFile,
  type Info,
  type OpenFile,
  type TransferProgress,
} from '../lib/transfers';
import { CheckpointMismatchError, openReceiverSink, type ResumableSink } from '../lib/resumable-save';
import { discardCheckpoint, lockDownload, readCheckpoint, type DownloadCheckpoint } from '../lib/download-checkpoint';
import { Backdrop, type Scene } from './Backdrop';
import { Meter, type MeterState } from './Meter';
import { followingWords, type LiveSender } from '../lib/following';
import { marketingOrigin, receiveOrigin, senderOrigin } from '../lib/origins';
import { looksLikeCode } from '../lib/nearby';
import { gbText, usePlans } from '../lib/plans';
import { limitNotice, type LimitNotice } from '../lib/limit-notice';
import { PassphraseInput } from './PassphraseInput';
import { ApiClientError } from '../lib/api';
import { ReportDialog } from './ReportDialog';

/** Expired, closed, out of downloads or never real: the server answers all of them with 404. */
const gone = (e: unknown) => e instanceof ApiClientError && e.status === 404;
const terminal = (e: unknown) =>
  gone(e) || (e instanceof ApiClientError && e.code === 'download_retry_limit');

type Phase = 'entry' | 'loading' | 'locked' | 'ready' | 'downloading' | 'saved' | 'error';
export function ReceiveView({ onReady, onLimit }: {
  onReady: () => void;
  onLimit: (notice: LimitNotice) => void;
}) {
  const [phase, setPhase] = useState<Phase>(location.pathname === '/' ? 'entry' : 'loading');
  const [link, setLink] = useState(''),
    [pass, setPass] = useState(''),
    [error, setError] = useState(''),
    [progress, setProgress] = useState(0),
    [telemetry, setTelemetry] = useState<TransferProgress | null>(null);
  const [file, setFile] = useState<OpenFile | null>(null),
    [data, setData] = useState<Info | null>(null);
  const worker = useRef<CryptoStream | null>(null),
    active = useRef<AbortController | null>(null);
  const id = useRef(''),
    fragment = useRef(''),
    checkpointKey = useRef(''),
    usedPass = useRef('');
  const [checkpoint, setCheckpoint] = useState<DownloadCheckpoint>();
  const [checkpointProblem, setCheckpointProblem] = useState(false);
  const [activity, setActivity] = useState('Downloading');
  // The sender, while they are still uploading: how much is up and how fast it comes.
  const [sender, setSender] = useState<LiveSender | null>(null);
  const lastByte = useRef(0);
  useEffect(() => {
    if (phase !== 'downloading') return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    const timer = setInterval(() => {
      if (performance.now() - lastByte.current >= 2000)
        setTelemetry(value => value?.bytesPerSec ? { ...value, bytesPerSec: 0 } : value);
    }, 500);
    let closed = false;
    let lock: WakeLockSentinel | undefined;
    const stayAwake = async () => {
      if (document.visibilityState !== 'visible') return;
      const acquired = await navigator.wakeLock?.request('screen').catch(() => undefined);
      if (closed) await acquired?.release();
      else lock = acquired;
    };
    void stayAwake();
    document.addEventListener('visibilitychange', stayAwake);
    return () => {
      closed = true;
      void lock?.release();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', stayAwake);
      window.removeEventListener('beforeunload', warn);
    };
  }, [phase]);
  const [reporting, setReporting] = useState(false);
  const reportTrigger = useRef<HTMLButtonElement>(null);
  const plans = usePlans();

  useEffect(() => {
    if (phase !== 'loading') onReady();
  }, [phase, onReady]);
  const [attempt, setAttempt] = useState(0),
    [choosing, setChoosing] = useState(false);
  async function unlock(meta: Info, password: string, signal: AbortSignal) {
    worker.current?.close();
    const engine = new CryptoStream();
    worker.current = engine;
    setError('');
    setCheckpointProblem(false);
    setPhase('loading');
    try {
      const opened = await engine.call<OpenFile>('open', {
        id: id.current,
        fragment: fragment.current,
        envelope: meta.envelope,
        passphrase: password,
      });
      if (signal.aborted) return;
      checkpointKey.current = id.current + '.' + meta.envelope.key_commitment.join('.');
      const saved = await readCheckpoint(checkpointKey.current).catch(() => undefined);
      if (signal.aborted) return;
      setCheckpoint(saved);
      setFile(opened);
      usedPass.current = password;
      setPass('');
      setPhase('ready');
    } catch {
      if (signal.aborted) return;
      engine.close();
      const needsPassphrase=meta.envelope.passphrase_params && !fragment.current.startsWith('r.');
      setPhase(needsPassphrase ? 'locked' : 'error');
      setError(
        needsPassphrase
          ? 'The passphrase or link key did not match. Try again.'
          : 'This link key could not open the file. Ask the sender for the complete link.',
      );
    }
  }
  useEffect(() => {
    if (location.pathname === '/') return;
    const ac = new AbortController();
    active.current = ac;
    async function load() {
      setError('');
      setCheckpointProblem(false);
      setPhase('loading');
      try {
        let parsed;
        try {
          parsed = parseLink(location.href);
        } catch {
          throw new Error(
            'This link is incomplete. Ask the sender for the full link, including the part after #.',
          );
        }
        id.current = parsed.id;
        fragment.current = parsed.fragment;
        const meta = await info(parsed.id, AbortSignal.any([ac.signal, AbortSignal.timeout(10000)]));
        if (ac.signal.aborted) return;
        setData(meta);
        if(new URL(location.href).searchParams.get('report')==='1')setReporting(true);
        if (meta.envelope.passphrase_params && !fragment.current.startsWith('r.')) {
          setPhase('locked');
          return;
        }
        await unlock(meta, '', ac.signal);
      } catch (e) {
        if (!ac.signal.aborted) {
          setPhase('error');
          setError(gone(e) ? LINK_NOT_FOUND : e instanceof Error ? e.message : 'Could not open this transfer.');
          const notice = limitNotice(e, 'receive');
          if (notice) onLimit(notice);
        }
      }
    }
    void load();
    return () => {
      ac.abort();
      active.current?.abort();
      worker.current?.close();
    };
  }, [attempt, onLimit]);

  async function save(fresh = false) {
    if (!file || !data || !worker.current || phase !== 'ready' || choosing) return;
    const engine = worker.current,
      ac = new AbortController();
    active.current = ac;
    let sink: ResumableSink | undefined;
    let completedToken: string | undefined;
    let started = false;
    setError('');
    setCheckpointProblem(false);
    setChoosing(true);
    try {
      let existing = checkpoint;
      if (fresh) {
        const key = checkpointKey.current;
        const release = navigator.locks && await lockDownload(key);
        try {
          await discardCheckpoint(key);
        } finally {
          await release?.();
        }
        setCheckpoint(undefined);
        existing = undefined;
      }
      sink = await openReceiverSink(
        checkpointKey.current,
        file.filename,
        file.metadata.total_plaintext_size,
        existing,
        engine,
        ac.signal,
      );
      ac.signal.throwIfAborted();
      started = true;
      const saved = sink.saved?.bytes ?? 0;
      setPhase('downloading');
      setProgress(saved / Math.max(1, file.metadata.total_plaintext_size));
      setSender(null);
      setActivity(saved ? 'Resuming' : 'Downloading');
      setTelemetry({
        fraction: 0,
        transferred: saved,
        total: file.metadata.total_plaintext_size,
        bytesPerSec: 0,
      });
      completedToken = await receiveFile(
        id.current,
        data,
        file,
        engine,
        sink,
        setProgress,
        ac.signal,
        (stats) => {
          lastByte.current = performance.now();
          setTelemetry(stats);
        },
        sink.saved,
        setActivity,
        setSender,
        { fragment: fragment.current, passphrase: usedPass.current },
      );
      setActivity('Saving verified file');
      await sink.close();
      await finishSession(id.current, completedToken);
      engine.close();
      setCheckpoint(undefined);
      setProgress(1);
      setPhase('saved');
    } catch (e) {
      const explicitCancel = ac.signal.aborted;
      const shouldDiscard = explicitCancel || terminal(e);
      if (sink) await sink.abort(shouldDiscard).catch(() => {});
      if (shouldDiscard && completedToken) await finishSession(id.current, completedToken);
      if (shouldDiscard) setCheckpoint(undefined);
      if (started) {
        engine.close();
        setPhase('error');
      }
      if (e instanceof CheckpointMismatchError) {
        setCheckpointProblem(true);
        setError(e.message);
      } else if (e instanceof DOMException && e.name === 'AbortError') {
        if (started) setError('Download cancelled.');
      } else {
        setError(gone(e) ? LINK_NOT_FOUND : e instanceof Error ? e.message : 'Could not save your file.');
        const notice = limitNotice(e, 'receive');
        if (notice) onLimit(notice);
      }
    } finally {
      setChoosing(false);
    }
  }
  function go(e: FormEvent) {
    e.preventDefault();
    // A nearby code needs an app that can look on the local network; the notice says so.
    if (looksLikeCode(link)) return;
    try {
      location.assign(parseLink(link.trim()).url);
    } catch {
      setError('Paste the full Buraq receiving link, including the key after #.');
    }
  }
  const loading = phase === 'loading';
  const journey = phase === 'downloading' || phase === 'saved';
  const zip = file?.metadata.payload_type === 'zip_stream';
  const notFound = error === LINK_NOT_FOUND;

  const scene: Scene =
    phase === 'downloading' ? 'in' : phase === 'saved' ? 'arrive' : phase === 'error' ? 'closed' : 'idle';
  const meterState: MeterState = phase === 'saved' ? 'received' : 'downloading';
  const following = followingWords({
    received: telemetry?.transferred ?? 0,
    activity,
    sender: phase === 'downloading' ? sender : null,
  });
  const sendSize = plans?.anonymous ? gbText(plans.anonymous.size) : undefined;

  return (
    <>
      <section className={'stage night is-receive phase-' + phase} aria-labelledby="task-title">
        <Backdrop scene={scene} />
        <div className="stage-in">
          {phase === 'entry' && (
            <>
              <h1 id="task-title" className="stage-title">
                Something was sent <em>to you.</em>
              </h1>
              <form onSubmit={go} className="ticket" key="entry">
                <div className="ticket-main">
                  <p className="ticket-top">
                    <span>Buraq · Arrivals</span>
                    <span>Unlocked only on this device</span>
                  </p>
                  <div className="ticket-field ticket-wide">
                    <label htmlFor="receive-link">Your link</label>
                    <input
                      id="receive-link"
                      type="text"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      value={link}
                      onChange={(e) => setLink(e.target.value)}
                      placeholder="Paste the whole link, including the part after #"
                    />
                  </div>
                  {looksLikeCode(link) ? (
                    <p className="ticket-hint warn" role="status">
                      That looks like a nearby code. Nearby codes open in the Buraq desktop app or command line, which
                      find the sender on your network. A browser can’t look there.{' '}
                      <a className="inline-link" href={`${marketingOrigin}/desktop/`}>
                        Get the desktop app
                      </a>
                      , or ask the sender for the link instead.
                    </p>
                  ) : (
                    <p className="ticket-hint">The key is the part after the #. Your browser never sends it to us, so only you can open what it locks.</p>
                  )}
                </div>
                <div className="ticket-stub">
                  <div>
                    <small>Gate</small>
                    <p>No account needed.</p>
                  </div>
                  <div className="ticket-code" aria-hidden="true" />
                  <button className="primary big">
                    Open
                    <ArrowRight size={18} aria-hidden="true" />
                  </button>
                </div>
              </form>
            </>
          )}

          {loading && (
            <div className="flight-panel" key="loading" role="status">
              <p className="ticket-top">
                <span>Buraq · Arrivals</span>
                <span>Checking your link</span>
              </p>
              <h1 id="task-title" className="flight-title">
                Opening <em>your transfer…</em>
              </h1>
            </div>
          )}

          {phase === 'locked' && data && (
            <>
              <h1 id="task-title" className="stage-title">
                One more <em>key.</em>
              </h1>
              <form
                className="ticket"
                key="locked"
                onSubmit={(e) => {
                  e.preventDefault();
                  void unlock(data, pass, active.current!.signal);
                }}
              >
                <div className="ticket-main">
                  <p className="ticket-top">
                    <span>Buraq · Arrivals</span>
                    <span>Passphrase protected</span>
                  </p>
                  <div className="ticket-field ticket-wide">
                    <label htmlFor="pass">Passphrase</label>
                    <PassphraseInput
                      id="pass"
                      autoFocus
                      required
                      placeholder="The one the sender gave you"
                      value={pass}
                      onChange={(e) => setPass(e.target.value)}
                    />
                  </div>
                  <p className="ticket-hint">The sender should have told you this some other way than the link.</p>
                </div>
                <div className="ticket-stub">
                  <div>
                    <small>Gate</small>
                    <p>Checked on this device. We never see it.</p>
                  </div>
                  <div className="ticket-code" aria-hidden="true" />
                  <button className="primary big">
                    <KeyRound size={18} aria-hidden="true" />
                    Unlock
                  </button>
                </div>
              </form>
            </>
          )}

          {file && phase === 'ready' && (
            <>
              <h1 id="task-title" className="stage-title">
                Your file has <em>landed.</em>
              </h1>
              <div className="ticket" key="ready">
                <div className="ticket-main">
                  <p className="ticket-top">
                    <span>Buraq · Arrivals</span>
                    <span>End-to-end encrypted</span>
                  </p>
                  <div className="ticket-item">
                    <small>Item</small>
                    <strong title={file.filename}>
                      <span className="ticket-glyph" aria-hidden="true">{zip ? <Archive /> : <File />}</span>
                      <span>{file.filename}</span>
                    </strong>
                  </div>
                  <dl className="ticket-facts">
                    <div>
                      <dt>Size</dt>
                      <dd>{humanSize(file.metadata.total_plaintext_size)}</dd>
                    </div>
                    <div>
                      <dt>Kind</dt>
                      <dd>{zip ? 'ZIP archive' : 'One file'}</dd>
                    </div>
                    <div>
                      <dt>Status</dt>
                      <dd>{data?.status === 'uploading' ? 'Still arriving' : 'Ready in full'}</dd>
                    </div>
                  </dl>
                  {data?.status === 'uploading' && (
                    <p className="ticket-hint">You can start now. Saving follows the upload as it arrives.</p>
                  )}
                </div>
                <div className="ticket-stub">
                  <div>
                    <small>Claim</small>
                    <p>Checked piece by piece and unlocked as it saves.</p>
                  </div>
                  <div className="ticket-code" aria-hidden="true" />
                  <div className="ticket-stub-actions">
                    <button className="primary big" disabled={choosing} onClick={() => void save(false)}>
                      {choosing ? <span className="btn-spinner" aria-hidden="true" /> : <Download size={18} aria-hidden="true" />}
                      {checkpoint ? `Resume (${humanSize(checkpoint.bytes)} saved)` : 'Save file'}
                    </button>
                    {(checkpoint || checkpointProblem) && (
                      <button className="plain" disabled={choosing} onClick={() => void save(true)}>
                        Start fresh download
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {file && journey && (
            <div className="flight-panel" key="journey">
              <p className="ticket-top">
                <span>{phase === 'saved' ? 'Landed' : 'Coming in'}</span>
                <span>{phase === 'saved' ? 'Decrypted and whole' : 'Unlocking as it saves'}</span>
              </p>
              <h1 id="task-title" className="flight-title">
                <strong>{file.filename}</strong> {phase === 'saved' ? <>is <em>yours.</em></> : <>is coming <em>in.</em></>}
              </h1>
              <Meter
                state={meterState}
                progress={progress}
                telemetry={telemetry}
                title={phase === 'saved' ? 'Verified and saved' : following.title}
                label="Download progress"
                detail={phase === 'saved' ? 'It’s in your downloads. Every piece was checked before it was kept.' : undefined}
                aside={phase === 'saved' ? undefined : following.aside}
                note={phase === 'saved' ? undefined : following.note}
                senderEdge={
                  phase === 'downloading' && sender && sender.nextLeft !== undefined && sender.total > 0
                    ? Math.min(1, sender.uploaded / sender.total)
                    : undefined
                }
              />
              <div className="stage-actions">
                {phase === 'downloading' && activity === 'Reconnecting' && (
                  <button className="primary" onClick={() => window.dispatchEvent(new Event('buraq-retry'))}>
                    <RotateCw size={16} aria-hidden="true" />
                    Retry now
                  </button>
                )}
                {phase === 'downloading' && (
                  <>
                    <button className="plain" onClick={() => active.current?.abort()}>
                      Cancel download
                    </button>
                    <span className="stage-note">Keep this tab open. It stays awake while it saves.</span>
                  </>
                )}
                {phase === 'saved' && (
                  <>
                    <a href={receiveOrigin} className="primary">
                      Open another link
                    </a>
                    <a href={senderOrigin} className="plain">
                      Send something back{sendSize ? `, up to ${sendSize}` : ''}
                    </a>
                  </>
                )}
              </div>
            </div>
          )}

          {phase === 'error' && (
            <div className="flight-panel is-closed" key="error" role="alert">
              <p className="ticket-top">
                <span>{notFound ? 'Nothing here now' : 'Could not open this link'}</span>
                <span>Gate closed</span>
              </p>
              <h1 id="task-title" className="flight-title">
                Link <em>{notFound ? 'not found.' : 'unavailable.'}</em>
              </h1>
              <p className="flight-lede">{error || LINK_NOT_FOUND}</p>
              <div className="stage-actions">
                {!notFound && (
                  <button className="primary" onClick={() => setAttempt((a) => a + 1)}>
                    <RotateCw size={16} aria-hidden="true" />
                    Try again
                  </button>
                )}
                <a href={receiveOrigin} className={notFound ? 'primary' : 'plain'}>
                  <Link2Off size={16} aria-hidden="true" />
                  Open another link
                </a>
              </div>
            </div>
          )}

          {phase !== 'error' && error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {(phase === 'locked' || phase === 'ready') && (
            <p className="stage-note">
              <a href={receiveOrigin} className="inline-link quiet">
                Open a different link
              </a>
            </p>
          )}
        </div>
      </section>

      <section className="after night" aria-labelledby="after-title">
        <h2 id="after-title">
          How a file reaches <em>you.</em>
        </h2>
        <ol className="after-steps">
          <li>
            <strong>Locked before it left</strong>
            <span>The sender’s device encrypted every piece, and the file names too, before anything was uploaded.</span>
          </li>
          <li>
            <strong>The key rode in the link</strong>
            <span>It sits after the # in your link. Browsers never send that part to a server, so we never had it.</span>
          </li>
          <li>
            <strong>Unlocked only here</strong>
            <span>Your browser fetches the locked pieces, checks each one and decrypts it as it saves.</span>
          </li>
        </ol>
        <div className="after-foot">
          <a href={senderOrigin} className="primary">
            Send your own{sendSize ? `, up to ${sendSize}` : ''}
          </a>
          <p>
            <LockKeyhole size={15} aria-hidden="true" />
            No account needed. Anyone with the complete link can open a transfer, so share it only with the people you mean.
          </p>
          {['locked', 'ready', 'downloading', 'saved'].includes(phase) && id.current && (
            <button type="button" className="report-link" ref={reportTrigger} onClick={() => setReporting(true)}>
              Report this transfer
            </button>
          )}
        </div>
      </section>
      {reporting && (
        <ReportDialog
          id={id.current}
          linkKey={fragment.current}
          passphrase={usedPass.current || undefined}
          needsPassphrase={Boolean(data?.envelope.passphrase_params) && !fragment.current.startsWith('r.')}
          onDismiss={() => {
            setReporting(false);
            reportTrigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}
