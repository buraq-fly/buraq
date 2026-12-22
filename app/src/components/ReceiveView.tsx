// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Download,
  Link2Off,
  LockKeyhole,
  RotateCw,
} from 'lucide-react';
import { CryptoStream } from '../lib/crypto';
import {
  clearReceiveAttemptKey,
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
import { Fold } from '../fold/Fold';
import type { Scene } from '../fold/director';
import { Landing, Progress } from '../fold/Progress';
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
const isNetworkOrTimeout = (e: unknown) =>
  !navigator.onLine ||
  (e instanceof DOMException && e.name === 'TimeoutError') ||
  (e instanceof TypeError) ||
  (e instanceof ApiClientError && (!e.status || e.status >= 500 || e.status === 408 || e.status === 429));

type Phase = 'entry' | 'loading' | 'locked' | 'ready' | 'downloading' | 'saved' | 'error';
type ErrorKind = 'not_found' | 'network' | 'key' | 'save' | 'other';

function currentLink() {
  try { return parseLink(location.href); }
  catch { return null; }
}

export function ReceiveView({ onReady, onLimit, onBusy }: {
  onReady: () => void;
  onLimit: (notice: LimitNotice) => void;
  onBusy?: (busy: boolean) => void;
}) {
  const [phase, setPhase] = useState<Phase>(location.pathname === '/' ? 'entry' : 'loading');
  const [link, setLink] = useState(''),
    [pass, setPass] = useState(''),
    [error, setError] = useState(''),
    [errorKind, setErrorKind] = useState<ErrorKind>('other'),
    [progress, setProgress] = useState(0),
    [telemetry, setTelemetry] = useState<TransferProgress | null>(null);
  const [file, setFile] = useState<OpenFile | null>(null);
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
    onBusy?.(phase === 'downloading');
    return () => onBusy?.(false);
  }, [phase, onBusy]);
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
  const [cancelled, setCancelled] = useState(false);
  // A letter with nothing more to ask still waits, closed, for someone to break its seal.
  const [opened, setOpened] = useState(false);
  const [refused, setRefused] = useState(0);
  const [reporting, setReporting] = useState(false);
  const reportTrigger = useRef<HTMLButtonElement>(null);
  const plans = usePlans();

  useEffect(() => {
    if (phase !== 'loading') onReady();
  }, [phase, onReady]);
  const [attempt, setAttempt] = useState(0),
    [choosing, setChoosing] = useState(false);
  const [parsed] = useState(currentLink);
  // Correcting the address in place changes only its hash, which browsers don't reload for.
  useEffect(() => {
    const corrected = () => {
      const next = currentLink();
      if (next && next.url !== parsed?.url) location.reload();
    };
    window.addEventListener('hashchange', corrected);
    return () => window.removeEventListener('hashchange', corrected);
  }, [parsed]);
  const { data, error: metadataError } = useQuery({
    queryKey: ['receive-info', parsed?.id, attempt],
    queryFn: ({ signal }) => info(parsed!.id, AbortSignal.any([signal, AbortSignal.timeout(10_000)])),
    enabled: !!parsed,
    staleTime: Infinity,
    gcTime: 0,
  });

  async function unlock(meta: Info, password: string, signal: AbortSignal) {
    worker.current?.close();
    const engine = new CryptoStream();
    worker.current = engine;
    setError('');
    setErrorKind('other');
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
      if (password) setOpened(true);
      setPhase('ready');
    } catch {
      if (signal.aborted) return;
      engine.close();
      const needsPassphrase=meta.envelope.passphrase_params && !fragment.current.startsWith('r.');
      setErrorKind('key');
      if (needsPassphrase) setRefused((n) => n + 1);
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
    if (!parsed) {
      setPhase('error');
      setErrorKind('key');
      setError('This link is incomplete. Ask the sender for the full link, including the part after #.');
      return;
    }
    if (metadataError) {
      setPhase('error');
      if (gone(metadataError)) {
        setErrorKind('not_found');
        setError(LINK_NOT_FOUND);
      } else if (isNetworkOrTimeout(metadataError)) {
        setErrorKind('network');
        setError(!navigator.onLine
          ? 'You appear to be offline. Reconnect to the internet and try again.'
          : 'Could not reach Buraq in time. Check your connection and try again.');
      } else {
        setErrorKind('other');
        setError(metadataError.message || 'Could not open this transfer.');
      }
      const notice = limitNotice(metadataError, 'receive');
      if (notice) onLimit(notice);
      return;
    }
    setError('');
    setErrorKind('other');
    setCheckpointProblem(false);
    setPhase('loading');
    if (!data) return;

    // The link fragment, passphrase and open worker never enter the query cache.
    const ac = new AbortController();
    active.current = ac;
    id.current = parsed.id;
    fragment.current = parsed.fragment;
    if (new URL(location.href).searchParams.get('report') === '1') setReporting(true);
    if (data.envelope.passphrase_params && !fragment.current.startsWith('r.') && !usedPass.current) {
      setPhase('locked');
    } else {
      void unlock(data, data.envelope.passphrase_params && !fragment.current.startsWith('r.') ? usedPass.current : '', ac.signal);
    }
    return () => {
      ac.abort();
      active.current?.abort();
      worker.current?.close();
    };
  }, [attempt, data, metadataError, onLimit, parsed]);

  async function save(fresh = false) {
    if (!file || !data || !worker.current || phase !== 'ready' || choosing) return;
    const engine = worker.current,
      ac = new AbortController();
    active.current = ac;
    let sink: ResumableSink | undefined;
    let completedToken: string | undefined;
    let started = false;
    let savingStage = false;
    setError('');
    setErrorKind('other');
    setCheckpointProblem(false);
    setCancelled(false);
    setChoosing(true);
    try {
      // Prepare the replacement sink BEFORE discarding any previous checkpoint so cancelling
      // the file picker preserves the existing partial download and session recovery data.
      const existing = fresh ? undefined : checkpoint;
      sink = await openReceiverSink(
        checkpointKey.current,
        file.filename,
        file.metadata.total_plaintext_size,
        existing,
        engine,
        ac.signal,
      );
      ac.signal.throwIfAborted();
      if (fresh && checkpoint) {
        const key = checkpointKey.current;
        const release = navigator.locks && await lockDownload(key);
        try {
          await discardCheckpoint(key);
        } finally {
          await release?.();
        }
        setCheckpoint(undefined);
      }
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
      savingStage = true;
      setActivity('Saving verified file');
      await sink.close();
      await finishSession(id.current, completedToken);
      clearReceiveAttemptKey(id.current, data.envelope.key_commitment);
      engine.close();
      setCheckpoint(undefined);
      setProgress(1);
      setPhase('saved');
    } catch (e) {
      const explicitCancel = ac.signal.aborted;
      const pickerCancelled = !started && e instanceof DOMException && e.name === 'AbortError';
      if (pickerCancelled) {
        return;
      }
      const shouldDiscard = explicitCancel || terminal(e);
      if (sink) await sink.abort(shouldDiscard).catch(() => {});
      if (shouldDiscard && completedToken) {
        await finishSession(id.current, completedToken);
        if (data) clearReceiveAttemptKey(id.current, data.envelope.key_commitment);
      }
      if (shouldDiscard) setCheckpoint(undefined);
      if (started) {
        engine.close();
        if (explicitCancel || (e instanceof DOMException && e.name === 'AbortError')) {
          setCancelled(true);
          setAttempt((a) => a + 1);
          return;
        }
        setPhase('error');
      }
      if (e instanceof CheckpointMismatchError) {
        setCheckpointProblem(true);
        setErrorKind('save');
        setError(e.message);
      } else if (savingStage) {
        setErrorKind('save');
        setError(
          e instanceof Error
            ? `Could not finish saving the file: ${e.message}`
            : 'Could not finish saving the file. Choose another destination and try again.',
        );
      } else if (gone(e)) {
        setErrorKind('not_found');
        setError(LINK_NOT_FOUND);
      } else if (isNetworkOrTimeout(e)) {
        setErrorKind('network');
        setError(
          !navigator.onLine
            ? 'Your connection dropped before the download finished. Reconnect to resume.'
            : e instanceof Error
              ? e.message
              : 'The connection was interrupted. Try again to resume.',
        );
      } else {
        setErrorKind('other');
        setError(e instanceof Error ? e.message : 'Could not save your file.');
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
  const android = /Android/.test(navigator.userAgent);
  const loading = phase === 'loading';
  const zip = file?.metadata.payload_type === 'zip_stream';
  const saving = phase === 'downloading';
  // Starting over after a cancelled save keeps the open sheet in place.
  const reopening = loading && opened && !!file;
  const shut = phase === 'locked' || (phase === 'ready' && !opened) || (loading && !!data && !opened);
  const scene: Scene =
    phase === 'entry' || phase === 'saved' ? 'card'
      : phase === 'error' || (loading && !shut && !reopening) ? 'empty'
        : shut ? 'sealed'
          : 'sheet';
  const following = followingWords({
    received: telemetry?.transferred ?? 0,
    activity,
    sender: phase === 'downloading' ? sender : null,
  });
  const sendSize = plans?.anonymous ? gbText(plans.anonymous.size) : undefined;

  const trouble =
    errorKind === 'not_found' ? 'There’s nothing here now.'
      : errorKind === 'network' ? 'Could not reach Buraq.'
        : errorKind === 'key' ? 'The key in this link doesn’t fit.'
          : errorKind === 'save' ? 'Could not save the file.'
            : 'This link won’t open.';

  const desk =
    phase === 'entry' ? (
      <form onSubmit={go} className="fold-card" data-paper="card">
        <h1 id="task-title">Open a link</h1>
        <div className="card-field">
          <label htmlFor="receive-link">Paste the whole link, with the part after #</label>
          <div>
            <input
              id="receive-link"
              type="text"
              required
              autoComplete="off"
              spellCheck={false}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder={new URL(receiveOrigin).host + '/t/…'}
            />
            <button className="primary big">Open</button>
          </div>
        </div>
      </form>
    ) : phase === 'saved' && file ? (
      <div className="fold-card" data-paper="card">
        <h1 id="task-title" className="card-title is-name">{file.filename}</h1>
        <p>{humanSize(file.metadata.total_plaintext_size)}. Every piece was checked before it was kept.</p>
      </div>
    ) : scene === 'sheet' && file ? (
      <div className="fold-sheet" data-paper="sheet">
        <div className="sheet-head">
          <div>
            <h1 id="task-title" title={file.filename}>{file.filename}</h1>
            <p>
              {humanSize(file.metadata.total_plaintext_size)}, {zip ? 'a ZIP of several files' : 'one file'}
            </p>
          </div>
        </div>
        <Landing
          fraction={saving ? progress : checkpoint ? checkpoint.bytes / Math.max(1, file.metadata.total_plaintext_size) : 0}
          edge={
            saving && sender && sender.nextLeft !== undefined && sender.total > 0
              ? Math.min(1, sender.uploaded / sender.total)
              : undefined
          }
        />
        <p className="term-hint">
          {data?.status === 'uploading'
            ? 'Your sender is still uploading. You can start now, and saving follows along as it arrives.'
            : 'Each piece is checked and unlocked on this device as it saves.'}
        </p>
      </div>
    ) : scene === 'empty' ? (
      <div className="fold-gap" data-paper="empty">
        <h1 id="task-title" className="fold-name">{loading ? 'Opening your letter…' : trouble}</h1>
      </div>
    ) : null;

  return (
    <>
      <Fold scene={scene} refused={refused} labelledBy="task-title" desk={desk}>
        {phase === 'entry' && (
          looksLikeCode(link) ? (
            <p className="fold-warn" role="status">
              That looks like a nearby code. Those open in the Buraq apps, which find the sender on your network even
              with no internet. A browser can’t look there.{' '}
              <a className="inline-link" href={`${marketingOrigin}/${android ? 'android' : 'download'}/`}>
                {android ? 'Get the Android app' : 'Get the app'}
              </a>
              , or ask the sender for the link instead.
            </p>
          ) : (
            <>
              <p className="fold-say">No account needed. The part after # is the key, and your browser never sends it to us.</p>
              <p className="fold-note">
                Got six words instead of a link? They open in{' '}
                <a className="inline-link" href={`${marketingOrigin}/${android ? 'android' : 'download'}/`}>the Buraq app</a>, on the
                same Wi-Fi as the sender.
              </p>
            </>
          )
        )}

        {scene === 'sealed' && (
          <>
            <h1 id="task-title" className="fold-say">
              {phase === 'locked'
                ? 'This one also needs a passphrase. The sender should have told you some other way than the link.'
                : 'Something was sent to you.'}
            </h1>
            <form
              className="fold-acts"
              onSubmit={(e) => {
                e.preventDefault();
                if (phase === 'locked' && data) void unlock(data, pass, active.current!.signal);
                else setOpened(true);
              }}
            >
              {!!data?.envelope.passphrase_params && !fragment.current.startsWith('r.') && phase !== 'ready' && (
                <div className="card-field">
                  <label htmlFor="pass" className="visually-hidden">Passphrase</label>
                  <PassphraseInput
                    id="pass"
                    autoFocus
                    required
                    placeholder="Passphrase"
                    value={pass}
                    onChange={(e) => setPass(e.target.value)}
                  />
                </div>
              )}
              <button className="primary big" disabled={loading}>
                {loading ? 'Checking…' : 'Break the seal'}
              </button>
            </form>
          </>
        )}

        {phase === 'ready' && opened && file && (
          <>
            <div className="fold-acts">
              <button type="button" className="primary big" disabled={choosing} onClick={() => void save(false)}>
                {choosing ? <span className="btn-spinner" aria-hidden="true" /> : <Download size={18} aria-hidden="true" />}
                {checkpoint
                  ? `Resume (${humanSize(checkpoint.bytes)} saved)`
                  : `Save ${humanSize(file.metadata.total_plaintext_size)}`}
              </button>
              {(checkpoint || checkpointProblem) && (
                <button type="button" className="alt" disabled={choosing} onClick={() => void save(true)}>
                  Start fresh download
                </button>
              )}
            </div>
            {cancelled && !error && <p className="fold-note" role="status">Download cancelled.</p>}
          </>
        )}

        {saving && (
          <>
            <Progress
              fraction={progress}
              telemetry={telemetry}
              title={following.title}
              label="Download progress"
              aside={following.aside}
              note={following.note}
            />
            <div className="fold-acts">
              {activity === 'Reconnecting' && (
                <button type="button" className="primary big" onClick={() => window.dispatchEvent(new Event('buraq-retry'))}>
                  <RotateCw size={17} aria-hidden="true" />
                  Retry now
                </button>
              )}
              <button type="button" className="alt" onClick={() => active.current?.abort()}>
                Cancel download
              </button>
            </div>
            <p className="fold-note">Keep this tab open. It stays awake while it saves.</p>
          </>
        )}

        {phase === 'saved' && (
          <>
            <p className="fold-say" role="status">Saved, and whole.</p>
            <div className="fold-acts">
              <a href={senderOrigin} className="primary big">
                Send something back{sendSize ? `, up to ${sendSize}` : ''}
              </a>
              <a href={receiveOrigin} className="alt">
                Open another link
              </a>
            </div>
          </>
        )}

        {phase === 'error' && (
          <>
            <p className="fold-say" role="alert">{error || LINK_NOT_FOUND}</p>
            <div className="fold-acts">
              {errorKind !== 'not_found' && errorKind !== 'key' && (
                <button type="button" className="primary big" onClick={() => setAttempt((a) => a + 1)}>
                  <RotateCw size={17} aria-hidden="true" />
                  {errorKind === 'save'
                    ? 'Choose another destination'
                    : errorKind === 'network'
                      ? 'Reconnect'
                      : 'Try again'}
                </button>
              )}
              <a href={receiveOrigin} className={errorKind === 'not_found' || errorKind === 'key' ? 'primary big' : 'alt'}>
                <Link2Off size={17} aria-hidden="true" />
                Open another link
              </a>
            </div>
          </>
        )}

        {phase !== 'error' && error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {(phase === 'locked' || phase === 'ready') && (
          <p className="fold-note">
            <a href={receiveOrigin} className="inline-link quiet">
              Open a different link
            </a>
          </p>
        )}
      </Fold>

      <section className="after" aria-labelledby="after-title">
        <h2 id="after-title">
          How a file reaches you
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
