// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  ArrowRight,
  ClipboardPaste,
  Download,
  File as FileIcon,
  FolderOpen,
  KeyRound,
  Link2Off,
  RotateCw,
  Wifi,
} from 'lucide-react';
import { Backdrop, type Scene } from '../components/Backdrop';
import { Meter, type MeterState } from '../components/Meter';
import { ViewLoading } from '../components/ViewLoading';
import { followingWords } from '../lib/following';
import { PassphraseInput } from '../components/PassphraseInput';
import {
  desktop,
  looksLikeCode,
  on,
  problem,
  size,
  type FileDetails,
  type FoundLink,
  type JobEvent,
  type Problem,
} from './api';
import { NearbyLine } from './Nearby';
import { ProblemNote } from './SendPane';

/** A link found on the server, or a sender found on this network by its code. */
type Found = FoundLink & { nearby?: boolean };

type Phase =
  | { name: 'entry' }
  | { name: 'finding'; nearby?: boolean }
  | { name: 'locked'; found: Found }
  | { name: 'ready'; found: Found; file: FileDetails }
  | { name: 'receiving'; found: Found; file: FileDetails; job: number }
  | { name: 'saved'; file: FileDetails; path: string; nearby: boolean; seconds: number }
  | { name: 'missing'; problem: Problem };

export function ReceivePane({
  incoming,
  active,
  onSend,
}: {
  incoming: { link: string; at: number; download?: boolean } | null;
  active: boolean;
  onSend?: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ name: 'entry' });
  const [text, setText] = useState('');
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  const [pass, setPass] = useState('');
  const [problemNote, setProblemNote] = useState<Problem | null>(null);
  const [chosenFolder, setFolder] = useState<string>();
  const { data: defaultFolder, isPending: openingFolder } = useQuery({ queryKey: ['desktop', 'downloads-folder'], queryFn: desktop.downloadsFolder });
  const folder = chosenFolder ?? defaultFolder ?? null;
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [senderEdge, setSenderEdge] = useState<{
    done: number;
    ready: number;
    total: number;
    nextLeft?: number;
    bytesPerSec?: number;
  } | null>(null);
  const [activity, setActivity] = useState('Downloading');
  const [now, setNow] = useState(0);
  // Windows asks before an app may take connections; say why before it does.
  const [slowSearch, setSlowSearch] = useState(false);
  const receivingSince = useRef(0);
  const windows = /Windows/.test(navigator.userAgent);
  useEffect(() => {
    if (phase.name !== 'finding' || !phase.nearby || !windows) return;
    setSlowSearch(false);
    const timer = setTimeout(() => setSlowSearch(true), 2000);
    return () => clearTimeout(timer);
  }, [phase, windows]);

  useEffect(() => {
    if (phase.name !== 'receiving') return;
    const tick = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(tick);
  }, [phase.name]);

  const samples = useRef<[number, number][]>([]);
  const jobRef = useRef<number | null>(null);
  const early = useRef<JobEvent[]>([]);
  const lookupSeq = useRef(0);
  const autoReceiveSeq = useRef<number | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [queuedIncoming, setQueuedIncoming] = useState<{ link: string; at: number; download?: boolean } | null>(null);
  const handle = useRef<(event: JobEvent) => void>(() => {});
  // This download came from the sender's computer on the network rather than the server.
  const nearbyRef = useRef(false);

  // A link handed over from outside opens straight away unless a download is already running.
  useEffect(() => {
    if (!incoming) return;
    if (phaseRef.current.name === 'receiving') {
      setQueuedIncoming(incoming);
      return;
    }
    setQueuedIncoming(null);
    setText(incoming.link);
    void open(incoming.link, !!incoming.download);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming]);

  // Coming to this screen with a link on the clipboard offers it.
  useEffect(() => {
    if (!active || phase.name !== 'entry') return;
    const check = () =>
      void desktop.clipboardLink().then((link) => setCopiedLink(link && link !== text ? link : null));
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [active, phase.name, text]);

  handle.current = (event: JobEvent) => {
    if (event.type === 'activity') {
      if (event.label === 'Nearby') {
        nearbyRef.current = true;
      } else if (event.label === 'Downloading' || event.label === 'Resuming') {
        nearbyRef.current = false;
        samples.current = [];
        setProgress((current) => ({ done: 0, total: current.total }));
      } else if (event.label === 'Reconnecting') {
        samples.current = [];
      }
      setActivity(event.label);
      return;
    }
    if (event.type === 'senderEdge') {
      setSenderEdge({
        done: event.done,
        ready: event.ready ?? 0,
        total: event.total,
        nextLeft: event.nextLeft ?? undefined,
        bytesPerSec: event.bytesPerSec ?? 0,
      });
      return;
    }
    if (event.type === 'progress') {
      const t = performance.now();
      const prev = samples.current[samples.current.length - 1];
      if (prev && event.done < prev[1]) {
        samples.current = [[t, event.done]];
      } else {
        samples.current = [...samples.current.filter(([at]) => t - at < 4000), [t, event.done]];
      }
      setProgress({ done: event.done, total: event.total });
    } else if (event.type === 'done' && event.path) {
      const path = event.path;
      setSenderEdge(null);
      const seconds = Math.max(1, Math.round((performance.now() - receivingSince.current) / 1000));
      setPhase((current) =>
        current.name === 'receiving'
          ? { name: 'saved', file: current.file, path, nearby: !!current.found.nearby || nearbyRef.current, seconds }
          : current,
      );
    } else if (event.type === 'failed') {
      setSenderEdge(null);
      setPhase((current) => {
        if (current.name !== 'receiving') return current;
        if (current.found.nearby) {
          // The nearby offer was already consumed when streaming started; require a fresh lookup.
          if (!event.problem.cancelled) {
            setProblemNote({
              ...event.problem,
              hint:
                event.problem.hint ??
                'That nearby offer ended. Look up the six words again if the sender is still sharing.',
            });
          }
          return { name: 'entry' };
        }
        if (!event.problem.cancelled) setProblemNote(event.problem);
        return { name: 'ready', found: current.found, file: current.file };
      });
    }
  };
  useEffect(() => {
    const off = on.job((event) => {
      if (event.job === jobRef.current) handle.current(event);
      else if (jobRef.current === null) early.current = [...early.current.slice(-50), event];
    });
    return () => void off.then((stop) => stop());
  }, []);

  useEffect(() => {
    if (phase.name === 'ready' && folder && autoReceiveSeq.current === lookupSeq.current) {
      autoReceiveSeq.current = null;
      void save();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.name, folder]);

  async function open(link: string, autoDownload = false) {
    // Decline any unclaimed nearby offer before starting a new lookup.
    if (phaseRef.current.name === 'ready' && phaseRef.current.found.nearby) {
      void desktop.nearbyDecline(phaseRef.current.found.id);
    }
    const seq = ++lookupSeq.current;
    autoReceiveSeq.current = autoDownload ? seq : null;
    if (looksLikeCode(link)) return findNearby(link, seq);
    setProblemNote(null);
    setCopiedLink(null);
    setPhase({ name: 'finding' });
    try {
      // Each lookup allocates a native handle consumed by unlock/receive, so never reuse it from a cache.
      const found = await desktop.find(link);
      if (lookupSeq.current !== seq) return;
      setPhase(found.file ? { name: 'ready', found, file: found.file } : { name: 'locked', found });
    } catch (error) {
      if (lookupSeq.current !== seq) return;
      autoReceiveSeq.current = null;
      const issue = problem(error);
      setPhase(issue.missing ? { name: 'missing', problem: issue } : { name: 'entry' });
      if (!issue.missing) setProblemNote(issue);
    }
  }

  /** Looks for the sender of a nearby code on this network. */
  async function findNearby(code: string, seq = ++lookupSeq.current) {
    setProblemNote(null);
    setCopiedLink(null);
    setPhase({ name: 'finding', nearby: true });
    try {
      const found = await desktop.nearbyFind(code);
      if (lookupSeq.current !== seq) {
        void desktop.nearbyDecline(found.id);
        return;
      }
      const file = { name: found.name, size: found.size, archive: found.archive };
      setPhase({ name: 'ready', found: { id: found.id, locked: false, live: false, file, nearby: true }, file });
    } catch (error) {
      if (lookupSeq.current !== seq) return;
      autoReceiveSeq.current = null;
      const issue = problem(error);
      setPhase({ name: 'entry' });
      if (!issue.cancelled) setProblemNote(issue);
    }
  }

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (phase.name !== 'locked') return;
    const seq = lookupSeq.current;
    setProblemNote(null);
    try {
      const file = await desktop.unlock(phase.found.id, pass);
      if (lookupSeq.current !== seq) return;
      setPass('');
      setPhase({ name: 'ready', found: phase.found, file });
    } catch (error) {
      if (lookupSeq.current !== seq) return;
      const issue = problem(error);
      setProblemNote(
        issue.passphrase
          ? {
              ...issue,
              message: 'That passphrase does not open it.',
              hint: 'Check it with your sender. Nothing was used up.',
            }
          : issue,
      );
    }
  }

  // The phase changes only once the app has answered, so a second click must not start another download.
  const saving = useRef(false);
  async function save() {
    if (saving.current || phase.name !== 'ready' || !folder) return;
    saving.current = true;
    autoReceiveSeq.current = null;
    setProblemNote(null);
    setProgress({ done: 0, total: phase.file.size });
    setSenderEdge(null);
    setActivity(phase.found.nearby ? 'Nearby' : phase.found.live ? 'Following live upload' : 'Downloading');
    samples.current = [];
    jobRef.current = null;
    early.current = [];
    nearbyRef.current = !!phase.found.nearby;
    receivingSince.current = performance.now();
    try {
      const job = phase.found.nearby
        ? await desktop.nearbyReceive(phase.found.id, folder)
        : await desktop.receive(phase.found.id, folder);
      jobRef.current = job;
      setPhase({ name: 'receiving', found: phase.found, file: phase.file, job });
      const caught = early.current.filter((event) => event.job === job);
      early.current = [];
      for (const event of caught) handle.current(event);
    } catch (error) {
      // Destination validation errors keep a Nearby offer alive in `ready` so the user can pick another folder.
      setProblemNote(problem(error));
    } finally {
      saving.current = false;
    }
  }

  function switchToQueued() {
    const next = queuedIncoming;
    if (!next) return;
    setQueuedIncoming(null);
    if (phase.name === 'receiving') {
      void desktop.cancel(phase.job);
    }
    jobRef.current = null;
    early.current = [];
    setText(next.link);
    void open(next.link, !!next.download);
  }

  function again() {
    lookupSeq.current++;
    autoReceiveSeq.current = null;
    // A sender found nearby is waiting for an answer: say no, so it stops waiting.
    if (phase.name === 'ready' && phase.found.nearby) void desktop.nearbyDecline(phase.found.id);
    if (queuedIncoming) {
      const next = queuedIncoming;
      setQueuedIncoming(null);
      setText(next.link);
      void open(next.link, !!next.download);
      return;
    }
    setText('');
    setPass('');
    setProblemNote(null);
    setPhase({ name: 'entry' });
  }

  const fraction = progress.total ? progress.done / progress.total : 0;
  const speed = (() => {
    const list = samples.current;
    if (list.length < 2) return 0;
    const [t0, b0] = list[0];
    const [t1, b1] = list[list.length - 1];
    if (now - t1 >= 2000 || t1 <= t0 || b1 < b0) return 0;
    return Math.max(0, ((b1 - b0) * 1000) / (t1 - t0));
  })();
  const folderName = folder ? folder.split(/[\\/]/).filter(Boolean).pop() : null;
  const scene: Scene =
    phase.name === 'receiving'
      ? 'in'
      : phase.name === 'saved'
        ? 'arrive'
        : phase.name === 'missing'
          ? 'closed'
          : 'idle';
  const meterState: MeterState = phase.name === 'saved' ? 'received' : 'downloading';
  const following = followingWords({
    received: progress.done,
    activity,
    sender:
      phase.name === 'receiving' && senderEdge
        ? {
            uploaded: senderEdge.done,
            ready: senderEdge.ready,
            total: senderEdge.total,
            nextLeft: senderEdge.nextLeft,
            bytesPerSec: senderEdge.bytesPerSec,
            stalled: activity === 'Waiting for sender',
          }
        : null,
  });
  const edgeFraction =
    senderEdge && senderEdge.total > 0 && senderEdge.nextLeft !== undefined
      ? Math.min(1, senderEdge.done / senderEdge.total)
      : undefined;
  const telemetry =
    progress.total > 0
      ? { fraction, transferred: progress.done, total: progress.total, bytesPerSec: speed }
      : null;

  return (
    <section className={'stage night is-receive phase-' + phase.name} aria-labelledby="d-receive-title">
      <Backdrop scene={scene} />
      <div className="stage-in">
        {phase.name === 'entry' && (
          <>
            <h1 id="d-receive-title" className="stage-title">
              Something was sent <em>to you.</em>
            </h1>
            <form
              className="ticket"
              key="entry"
              onSubmit={(event) => {
                event.preventDefault();
                void open(text);
              }}
            >
              <div className="ticket-main">
                <p className="ticket-top">
                  <span>Buraq · Arrivals</span>
                  <span>Unlocked only on this computer</span>
                </p>
                <div className="ticket-field ticket-wide">
                  <label htmlFor="d-receive-link">Your link or nearby code</label>
                  <input
                    id="d-receive-link"
                    type="text"
                    required
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    placeholder="Paste the whole link, or type the six words of a nearby code"
                  />
                </div>
                {copiedLink && (
                  <button
                    type="button"
                    className="d-suggest-stage"
                    onClick={() => {
                      setText(copiedLink);
                      void open(copiedLink);
                    }}
                  >
                    <ClipboardPaste size={15} aria-hidden="true" />
                    Use the link you copied
                  </button>
                )}
                <p className="ticket-hint">
                  {looksLikeCode(text) ? (
                    <>
                      <Wifi size={13} aria-hidden="true" /> A nearby code: Buraq looks for the sender on this network.
                      Nothing goes through the internet.
                    </>
                  ) : (
                    'The key is the part after the #. Buraq never sends it to the server, so only you can open what it locks.'
                  )}
                </p>
              </div>
              <div className="ticket-stub">
                <div>
                  <small>Gate</small>
                  <p>No account needed.</p>
                </div>
                <div className="ticket-code" aria-hidden="true" />
                <button className="primary big">
                  {looksLikeCode(text) ? 'Find it' : 'Open'}
                  <ArrowRight size={18} aria-hidden="true" />
                </button>
              </div>
            </form>
          </>
        )}

        {phase.name === 'finding' && !phase.nearby && (
          <div className="flight-panel" key="finding" role="status">
            <p className="ticket-top">
              <span>Buraq · Arrivals</span>
              <span>Checking your link</span>
            </p>
            <h1 id="d-receive-title" className="flight-title">
              Opening <em>your transfer…</em>
            </h1>
          </div>
        )}

        {phase.name === 'finding' && phase.nearby && (
          <div className="flight-panel" key="finding-nearby" role="status">
            <p className="ticket-top">
              <span>Buraq · Nearby</span>
              <span>Only on this network</span>
            </p>
            <h1 id="d-receive-title" className="flight-title">
              Looking for the sender <em>nearby…</em>
            </h1>
            <p className="flight-lede">
              Their Buraq needs to be open, on the same Wi-Fi or wired network as this computer.
            </p>
            {slowSearch && (
              <p className="flight-warn">
                Windows may ask whether Buraq can use your network. Choose Allow, so the sender’s device can reach
                this one.
              </p>
            )}
            <div className="stage-actions">
              <button type="button" className="plain" onClick={() => void desktop.nearbyCancelFind()}>
                Stop looking
              </button>
            </div>
          </div>
        )}

        {phase.name === 'locked' && (
          <>
            <h1 id="d-receive-title" className="stage-title">
              One more <em>key.</em>
            </h1>
            <form className="ticket" key="locked" onSubmit={(event) => void unlock(event)}>
              <div className="ticket-main">
                <p className="ticket-top">
                  <span>Buraq · Arrivals</span>
                  <span>Passphrase protected</span>
                </p>
                <div className="ticket-field ticket-wide">
                  <label htmlFor="d-receive-pass">Passphrase</label>
                  <PassphraseInput
                    id="d-receive-pass"
                    autoFocus
                    required
                    placeholder="The one the sender gave you"
                    value={pass}
                    onChange={(event) => setPass(event.target.value)}
                  />
                </div>
                <p className="ticket-hint">The sender should have told you this some other way than the link.</p>
              </div>
              <div className="ticket-stub">
                <div>
                  <small>Gate</small>
                  <p>Checked on this computer. We never see it.</p>
                </div>
                <div className="ticket-code" aria-hidden="true" />
                <button className="primary big">
                  <KeyRound size={18} aria-hidden="true" />
                  Unlock
                </button>
              </div>
            </form>
            <p className="stage-note">
              <button type="button" className="inline-link quiet" onClick={again}>
                Open a different link
              </button>
            </p>
          </>
        )}

        {phase.name === 'ready' && (
          <>
            <h1 id="d-receive-title" className="stage-title">
              Your file has <em>landed.</em>
            </h1>
            <div className="ticket" key="ready">
              <div className="ticket-main">
                <p className="ticket-top">
                  <span>{phase.found.nearby ? 'Buraq · Nearby' : 'Buraq · Arrivals'}</span>
                  <span>{phase.found.nearby ? 'Found on this network' : 'End-to-end encrypted'}</span>
                </p>
                <div className="ticket-item">
                  <small>Item</small>
                  <strong title={phase.file.name}>
                    <span className="ticket-glyph" aria-hidden="true">
                      {phase.file.archive ? <Archive /> : <FileIcon />}
                    </span>
                    <span data-selectable>{phase.file.name}</span>
                  </strong>
                </div>
                <dl className="ticket-facts">
                  <div>
                    <dt>Size</dt>
                    <dd>{size(phase.file.size)}</dd>
                  </div>
                  <div>
                    <dt>Kind</dt>
                    <dd>{phase.file.archive ? 'ZIP archive' : 'One file'}</dd>
                  </div>
                  <div>
                    <dt>Save to</dt>
                    <dd className="d-save-fact">
                      <span data-selectable>{folderName ?? 'Downloads'}</span>
                      <button
                        type="button"
                        className="inline-link"
                        onClick={() => void desktop.chooseFolder().then((chosen) => chosen && setFolder(chosen))}
                      >
                        Change
                      </button>
                    </dd>
                  </div>
                </dl>
                {phase.found.live && (
                  <p className="ticket-hint">Your sender is still uploading. Saving follows along as it arrives.</p>
                )}
                {phase.found.nearby && (
                  <p className="ticket-hint">
                    It comes straight from the sender’s device, encrypted the whole way, and skips the internet.
                  </p>
                )}
              </div>
              <div className="ticket-stub">
                <div>
                  <small>Claim</small>
                  <p>Checked piece by piece and unlocked as it saves.</p>
                </div>
                <div className="ticket-code" aria-hidden="true" />
                {!folder && (openingFolder
                  ? <ViewLoading label="Opening your downloads folder…" compact />
                  : <p className="d-fine">Choose a folder to save this download.</p>)}
                <button type="button" className="primary big" disabled={!folder} onClick={() => void save()}>
                  <Download size={18} aria-hidden="true" />
                  Save file
                </button>
              </div>
            </div>
            <p className="stage-note">
              <button type="button" className="inline-link quiet" onClick={again}>
                {phase.found.nearby ? 'Not this one' : 'Open a different link'}
              </button>
            </p>
          </>
        )}

        {(phase.name === 'receiving' || phase.name === 'saved') && (
          <div className="flight-panel" key="journey">
            <p className="ticket-top">
              <span>{phase.name === 'saved' ? 'Landed' : 'Coming in'}</span>
              <span>{phase.name === 'saved' ? 'Decrypted and whole' : 'Unlocking as it saves'}</span>
            </p>
            <h1 id="d-receive-title" className="flight-title">
              <strong data-selectable>{phase.file.name}</strong>{' '}
              {phase.name === 'saved' ? (
                <>
                  is <em>yours.</em>
                </>
              ) : (
                <>
                  is coming <em>in.</em>
                </>
              )}
            </h1>
            <Meter
              state={meterState}
              progress={phase.name === 'saved' ? 1 : fraction}
              telemetry={telemetry}
              title={
                phase.name === 'saved' ? 'Verified and saved' : activity === 'Nearby' ? 'Receiving nearby' : following.title
              }
              label="Download progress"
              detail={
                phase.name === 'saved'
                  ? `Saved to ${folderName ?? 'Downloads'}. Every piece was checked before it was kept.`
                  : undefined
              }
              aside={phase.name === 'saved' ? undefined : following.aside}
              note={phase.name === 'saved' ? undefined : following.note}
              senderEdge={phase.name === 'receiving' ? edgeFraction : undefined}
            />
            {phase.name === 'receiving' && activity === 'Nearby' && (
              <NearbyLine text="Straight from the sender’s device on this network. It skips the internet." />
            )}
            {phase.name === 'saved' && phase.nearby && (
              <NearbyLine
                text={`${size(phase.file.size)} in ${phase.seconds < 60 ? `${phase.seconds}s` : `${Math.floor(phase.seconds / 60)}m ${phase.seconds % 60}s`}, straight across your network.`}
              />
            )}
            {queuedIncoming && phase.name === 'receiving' && (
              <div className="d-confirm" role="alert">
                <span>
                  Another transfer is waiting. Switching now cancels this download and could use up its last download.
                </span>
                <div className="d-actions">
                  <button type="button" className="d-danger" onClick={switchToQueued}>
                    Cancel current and open new
                  </button>
                  <button type="button" className="d-text-button" onClick={() => setQueuedIncoming(null)}>
                    Keep downloading
                  </button>
                </div>
              </div>
            )}
            <div className="stage-actions">
              {phase.name === 'receiving' && activity === 'Reconnecting' && (
                <button type="button" className="primary" onClick={() => void desktop.retryJob(phase.job)}>
                  <RotateCw size={16} aria-hidden="true" />
                  Retry now
                </button>
              )}
              {phase.name === 'receiving' && (
                <>
                  <button type="button" className="plain" onClick={() => void desktop.cancel(phase.job)}>
                    Cancel download
                  </button>
                  <span className="stage-note">Buraq keeps downloading in the background if you close this window.</span>
                </>
              )}
              {phase.name === 'saved' && (
                <>
                  {queuedIncoming && (
                    <button type="button" className="primary" onClick={switchToQueued}>
                      Open waiting transfer
                    </button>
                  )}
                  <button type="button" className={queuedIncoming ? 'plain' : 'primary'} onClick={() => void desktop.reveal(phase.path)}>
                    <FolderOpen size={17} aria-hidden="true" />
                    Show in folder
                  </button>
                  <button type="button" className="plain" onClick={again}>
                    Open another link
                  </button>
                  {onSend && (
                    <button type="button" className="plain" onClick={onSend}>
                      Send something back
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {phase.name === 'missing' && (
          <div className="flight-panel is-closed" key="missing" role="alert">
            <p className="ticket-top">
              <span>Nothing here now</span>
              <span>Gate closed</span>
            </p>
            <h1 id="d-receive-title" className="flight-title">
              Link <em>not found.</em>
            </h1>
            <p className="flight-lede">{phase.problem.message}</p>
            <div className="stage-actions">
              <button type="button" className="primary" onClick={again}>
                <Link2Off size={16} aria-hidden="true" />
                Open another link
              </button>
            </div>
          </div>
        )}

        {problemNote && <ProblemNote problem={problemNote} />}
      </div>
    </section>
  );
}
