// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  Check,
  Download,
  File,
  Inbox,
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
import { Flight, useWorkspaceGeometry, type FlightState } from './Flight';
import { morph } from '../lib/morph';
import { Lanternwing } from './Lanternwing';
import { receiveOrigin } from '../lib/origins';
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
  const [edge, setEdge] = useState<number>();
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
  const workspaceRef = useRef<HTMLDivElement>(null),
    slotRef = useRef<HTMLDivElement>(null);
  const geoStyle = useWorkspaceGeometry(workspaceRef, slotRef);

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
      await morph(() => {
        setPhase('downloading');
        const saved = sink?.saved?.bytes ?? 0;
        setProgress(saved / Math.max(1, file.metadata.total_plaintext_size));
        setEdge(undefined);
        setActivity(saved ? 'Resuming' : 'Downloading');
        setTelemetry({
          fraction: 0,
          transferred: saved,
          total: file.metadata.total_plaintext_size,
          bytesPerSec: 0,
        });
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
        setEdge,
        { fragment: fragment.current, passphrase: usedPass.current },
      );
      setActivity('Saving verified file');
      await sink.close();
      await finishSession(id.current, completedToken);
      engine.close();
      setCheckpoint(undefined);
      await morph(() => {
        setProgress(1);
        setPhase('saved');
      });
    } catch (e) {
      const explicitCancel = ac.signal.aborted;
      const shouldDiscard = explicitCancel || terminal(e);
      if (sink) await sink.abort(shouldDiscard).catch(() => {});
      if (shouldDiscard && completedToken) await finishSession(id.current, completedToken);
      if (shouldDiscard) setCheckpoint(undefined);
      if (started) {
        engine.close();
        await morph(() => setPhase('error'));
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
    try {
      location.assign(parseLink(link.trim()).url);
    } catch {
      setError('Paste the full Buraq receiving link, including the key after #.');
    }
  }
  const loading = phase === 'loading';
  const isJourney = phase === 'downloading' || phase === 'saved';
  const action = phase === 'saved' ? 'File saved' : phase === 'downloading' ? 'Receiving' : 'Receive';

  const flightState: FlightState =
    phase === 'downloading'
      ? 'downloading'
      : phase === 'saved'
        ? 'received'
        : phase === 'ready'
          ? 'ready'
          : loading
            ? 'preparing'
            : phase === 'error'
              ? 'expired'
              : 'idle';

  const stageTitle =
    phase === 'saved'
      ? 'File saved'
      : activity;

  const stageDetail =
    phase === 'saved'
      ? 'Decrypted, verified and saved on this device'
      : 'Decrypting on this device';

  return (
    <>
      <div
        ref={workspaceRef}
        style={geoStyle}
        className={'workspace is-receive' + (isJourney ? ' journey' : '')}
      >
        <section className="console" aria-labelledby="task-title">
          <h1 id="task-title" key={phase}>
            {phase === 'saved' ? (
              <>
                File <em>saved.</em>
              </>
            ) : phase === 'error' ? (
              <>
                Link <em>{error === LINK_NOT_FOUND ? 'not found.' : 'unavailable.'}</em>
              </>
            ) : (
              <>
                {action} <em className="lean">files.</em>
              </>
            )}
          </h1>
          <p className="lede">
            {phase === 'entry'
              ? 'Open a private transfer with the link your sender shared.'
              : phase === 'saved'
                ? 'Your file has been decrypted and saved on this device.'
                : phase === 'downloading'
                  ? 'Keep this tab open while Buraq streams and decrypts your file locally.'
                  : phase === 'locked'
                    ? 'Your sender added a passphrase to this transfer.'
                    : phase === 'error'
                      ? 'Check the link or ask your sender for a fresh one.'
                      : 'Your browser opens and decrypts the file on this device.'}
          </p>
          {phase === 'entry' && (
            <form onSubmit={go} className="receive-form">
              <label htmlFor="receive-link">Private transfer link</label>
              <input
                id="receive-link"
                type="url"
                required
                autoComplete="off"
                spellCheck={false}
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="Paste your Buraq link"
              />
              <button className="primary wide">
                <Inbox size={17} />
                Open transfer
              </button>
            </form>
          )}
          {loading && (
            <div className="loading-state" role="status">
              <Lanternwing mode="preparing" />
              Opening your transfer…
            </div>
          )}
          {phase === 'locked' && data && (
            <form
              className="receive-form"
              onSubmit={(e) => {
                e.preventDefault();
                void unlock(data, pass, active.current!.signal);
              }}
            >
              <label htmlFor="pass" className="label-with-icon">
                <KeyRound size={17} aria-hidden="true" />
                Transfer passphrase
              </label>
              <PassphraseInput
                id="pass"
                autoFocus
                required
                value={pass}
                onChange={(e) => setPass(e.target.value)}
              />
              <button className="primary">Unlock file</button>
            </form>
          )}
          {file && phase === 'ready' && (
            <div className="receive-file">
              <div className="dialog-symbol">
                {file.metadata.payload_type === 'zip_stream' ? <Archive /> : <File />}
              </div>
              <h2>{file.filename}</h2>
              <p>
                {humanSize(file.metadata.total_plaintext_size)} ·{' '}
                {file.metadata.payload_type === 'zip_stream' ? 'ZIP archive' : 'Encrypted file'}
              </p>
              <button className="primary wide" disabled={choosing} onClick={() => void save(false)}>
                <Download size={17} />
                {choosing ? 'Preparing download…' : checkpoint ? `Resume (${humanSize(checkpoint.bytes)} saved)` : 'Save file'}
              </button>
              {(checkpoint || checkpointProblem) && (
                <button className="plain" disabled={choosing} onClick={() => void save(true)}>
                  Start fresh download
                </button>
              )}
              {data?.status === 'uploading' && (
                <p className="hint">Your sender is uploading. You can start saving now.</p>
              )}
            </div>
          )}
          {file && isJourney && (
            <div className="transfer-status">
              <div className="transfer-file-pill">
                <span className="transfer-file-icon" aria-hidden="true">
                  {file.metadata.payload_type === 'zip_stream' ? (
                    <Archive size={17} />
                  ) : (
                    <File size={17} />
                  )}
                </span>
                <div className="transfer-file-meta">
                  <strong>{file.filename}</strong>
                  <span>
                    {humanSize(file.metadata.total_plaintext_size)} ·{' '}
                    {file.metadata.payload_type === 'zip_stream' ? 'ZIP archive' : 'Encrypted file'}
                  </span>
                </div>
              </div>
              {phase === 'downloading' && activity === 'Reconnecting' && (
                <button className="plain" onClick={() => window.dispatchEvent(new Event('buraq-retry'))}>Retry now</button>
              )}
              {phase === 'downloading' && (
                <button className="plain" onClick={() => active.current?.abort()}>
                  Cancel download
                </button>
              )}
              {phase === 'saved' && (
                <>
                  <p className="hint saved-hint">
                    <Check size={16} />
                    Verified &amp; saved on this device
                  </p>
                  <a href={receiveOrigin} className="primary wide">
                    <Inbox size={17} />
                    Open another link
                  </a>
                </>
              )}
            </div>
          )}
          {phase === 'error' ? (
            <div className="receive-error-card" role="alert">
              <div className="dialog-symbol is-error" aria-hidden="true">
                <Link2Off size={20} />
              </div>
              <h2>{error === LINK_NOT_FOUND ? 'Nothing to download here' : 'Transfer unavailable'}</h2>
              <p className="receive-error-text">
                {error || LINK_NOT_FOUND}
              </p>
              <div className="error-actions">
                {error !== LINK_NOT_FOUND && (
                  <button className="primary" onClick={() => setAttempt((a) => a + 1)}>
                    <RotateCw size={16} />
                    Try again
                  </button>
                )}
                <a href={receiveOrigin} className={error === LINK_NOT_FOUND ? 'primary' : 'secondary-link'}>
                  Open another link
                </a>
              </div>
            </div>
          ) : (
            <>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              {!['entry', 'downloading', 'loading', 'saved'].includes(phase) && (
                <a href={receiveOrigin} className="secondary-link">
                  Open another link
                </a>
              )}
            </>
          )}
        </section>

        <div className="flight-slot" ref={slotRef} />
        <Flight
          receive
          state={flightState}
          progress={progress}
          journey={isJourney}
          attentive={phase === 'entry' ? link.trim().length > 0 : phase === 'ready'}
          telemetry={telemetry}
          senderEdge={phase === 'downloading' ? edge : undefined}
          statusTitle={stageTitle}
          statusDetail={stageDetail}
        />
      </div>
      <section className="receive-note">
        <LockKeyhole size={19} />
        <div>
          <h2>Private delivery</h2>
          <p>
            Anyone with the complete link can open this transfer. Share it only with the people you
            intend.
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
