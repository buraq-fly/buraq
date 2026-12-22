// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ClipboardPaste,
  Download,
  FolderOpen,
  Link2Off,
  RotateCw,
} from 'lucide-react';
import type { Scene } from '../fold/director';
import { Fold } from '../fold/Fold';
import { Landing, Progress } from '../fold/Progress';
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
  const [opened, setOpened] = useState(false);
  const [refused, setRefused] = useState(0);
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
    setOpened(false);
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
      setOpened(true);
      setPhase({ name: 'ready', found: phase.found, file });
    } catch (error) {
      if (lookupSeq.current !== seq) return;
      const issue = problem(error);
      if (issue.passphrase) setRefused((n) => n + 1);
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
  // A letter that asks for nothing more still waits, closed, until someone breaks its seal.
  const shut = phase.name === 'locked' || (phase.name === 'ready' && !opened);
  const scene: Scene =
    phase.name === 'entry' || phase.name === 'saved'
      ? 'card'
      : phase.name === 'finding' || phase.name === 'missing'
        ? 'empty'
        : shut
          ? 'sealed'
          : 'sheet';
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

  const took = phase.name === 'saved' && (phase.seconds < 60 ? `${phase.seconds}s` : `${Math.floor(phase.seconds / 60)}m ${phase.seconds % 60}s`);
  const isCode = looksLikeCode(text);
  const file = phase.name === 'ready' || phase.name === 'receiving' ? phase.file : null;

  const desk =
    phase.name === 'entry' ? (
      <form
        className="fold-card"
        data-paper="card"
        onSubmit={(event) => {
          event.preventDefault();
          void open(text);
        }}
      >
        <h1 id="d-receive-title">Open a letter</h1>
        <div className="card-field">
          <label htmlFor="d-receive-link">Paste the whole link, or type six words from someone nearby</label>
          <div>
            <input
              id="d-receive-link"
              type="text"
              required
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="Link or six words"
            />
            <button className="primary big">
              <span key={isCode ? 'find' : 'open'} className="swap">{isCode ? 'Find it' : 'Open'}</span>
            </button>
          </div>
        </div>
      </form>
    ) : phase.name === 'saved' ? (
      <div className="fold-card" data-paper="card">
        <h1 id="d-receive-title" className="card-title is-name" data-selectable>{phase.file.name}</h1>
        <p>
          {size(phase.file.size)}, saved to {folderName ?? 'Downloads'}. Every piece was checked before it was kept.
        </p>
      </div>
    ) : scene === 'sheet' && file ? (
      <div className="fold-sheet" data-paper="sheet">
        <div className="sheet-head">
          <div>
            <h1 id="d-receive-title" title={file.name} data-selectable>{file.name}</h1>
            <p>
              {size(file.size)}, {file.archive ? 'a ZIP of several files' : 'one file'}
            </p>
          </div>
        </div>
        <Landing fraction={phase.name === 'receiving' ? fraction : 0} edge={phase.name === 'receiving' ? edgeFraction : undefined} />
        <dl className="sheet-facts">
          <div>
            <dt>Save to</dt>
            <dd>
              <span data-selectable>{folderName ?? (openingFolder ? 'Opening your downloads folder…' : 'Choose a folder')}</span>
              {phase.name === 'ready' && (
                <button
                  type="button"
                  className="inline-link"
                  onClick={() => void desktop.chooseFolder().then((chosen) => chosen && setFolder(chosen))}
                >
                  Change
                </button>
              )}
            </dd>
          </div>
        </dl>
        <p className="term-hint">
          {'found' in phase && phase.found.nearby
            ? 'It comes straight from the sender’s device, encrypted the whole way, and skips the internet.'
            : 'found' in phase && phase.found.live
              ? 'Your sender is still uploading. Saving follows along as it arrives.'
              : 'Each piece is checked and unlocked on this computer as it saves.'}
        </p>
      </div>
    ) : scene === 'empty' ? (
      <div className="fold-gap" data-paper="empty">
        <h1 id="d-receive-title" className="fold-name" role="status">
          {phase.name === 'missing'
            ? 'There’s nothing here now.'
            : phase.name === 'finding' && phase.nearby
              ? 'Looking for the sender nearby…'
              : 'Opening your letter…'}
        </h1>
      </div>
    ) : null;

  return (
    <Fold scene={scene} refused={refused} labelledBy="d-receive-title" desk={desk}>
      {problemNote && <ProblemNote problem={problemNote} />}
      {phase.name === 'entry' && (
        <>
          {copiedLink && (
            <button
              type="button"
              className="alt"
              onClick={() => {
                setText(copiedLink);
                void open(copiedLink);
              }}
            >
              <ClipboardPaste size={17} aria-hidden="true" />
              Use the link you copied
            </button>
          )}
          <p className="fold-say">
            {isCode
              ? 'Six words: Buraq looks for the sender on this network. Nothing goes through the internet.'
              : 'No account needed. The part after # is the key, and Buraq never sends it to the server.'}
          </p>
          {!isCode && (
            <p className="fold-note">
              Is the sender on the same Wi-Fi or hotspot? Ask for their six words. It works with the internet cut off.
            </p>
          )}
        </>
      )}

      {phase.name === 'finding' && phase.nearby && (
        <>
          <p className="fold-say">Their Buraq needs to be open, on the same Wi-Fi or wired network as this computer.</p>
          {slowSearch && (
            <p className="fold-warn">
              Windows may ask whether Buraq can use your network. Choose Allow, so the sender’s device can reach this one.
            </p>
          )}
          <button type="button" className="alt" onClick={() => void desktop.nearbyCancelFind()}>
            Stop looking
          </button>
        </>
      )}

      {phase.name === 'locked' && (
        <>
          <h1 id="d-receive-title" className="fold-say">
            This one also needs a passphrase. The sender should have told you some other way than the link.
          </h1>
          <form className="fold-acts" onSubmit={(event) => void unlock(event)}>
            <div className="card-field">
              <label htmlFor="d-receive-pass" className="visually-hidden">Passphrase</label>
              <PassphraseInput
                id="d-receive-pass"
                autoFocus
                required
                placeholder="Passphrase"
                value={pass}
                onChange={(event) => setPass(event.target.value)}
              />
            </div>
            <button className="primary big">Break the seal</button>
          </form>
        </>
      )}

      {phase.name === 'ready' && !opened && (
        <>
          <h1 id="d-receive-title" className="fold-say">
            {phase.found.nearby ? 'Found it, on this network.' : 'Something was sent to you.'}
          </h1>
          <button type="button" className="primary big" onClick={() => setOpened(true)}>
            Break the seal
          </button>
        </>
      )}

      {phase.name === 'ready' && opened && (
        <button type="button" className="primary big" disabled={!folder} onClick={() => void save()}>
          <Download size={18} aria-hidden="true" />
          Save {size(phase.file.size)}
        </button>
      )}

      {(phase.name === 'ready' || phase.name === 'locked') && (
        <p className="fold-note">
          <button type="button" className="inline-link quiet" onClick={again}>
            {phase.found.nearby ? 'Not this one' : 'Open a different link'}
          </button>
        </p>
      )}

      {phase.name === 'receiving' && (
        <>
          <Progress
            fraction={fraction}
            telemetry={telemetry}
            title={activity === 'Nearby' ? 'Receiving nearby' : following.title}
            label="Download progress"
            aside={following.aside}
            note={following.note}
          />
          {activity === 'Nearby' && <NearbyLine text="Straight from the sender’s device. It skips the internet." />}
          {queuedIncoming && (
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
          <div className="fold-acts">
            {activity === 'Reconnecting' && (
              <button type="button" className="primary big" onClick={() => void desktop.retryJob(phase.job)}>
                <RotateCw size={17} aria-hidden="true" />
                Retry now
              </button>
            )}
            <button type="button" className="alt" onClick={() => void desktop.cancel(phase.job)}>
              Cancel download
            </button>
          </div>
          <p className="fold-note">Buraq keeps downloading in the background if you close this window.</p>
        </>
      )}

      {phase.name === 'saved' && (
        <>
          <p className="fold-say" role="status">Saved, and whole.</p>
          {phase.nearby && <NearbyLine text={`${size(phase.file.size)} in ${took}, straight across your network.`} />}
          <div className="fold-acts">
            {queuedIncoming && (
              <button type="button" className="primary big" onClick={switchToQueued}>
                Open waiting transfer
              </button>
            )}
            <button type="button" className={queuedIncoming ? 'alt' : 'primary big'} onClick={() => void desktop.reveal(phase.path)}>
              <FolderOpen size={17} aria-hidden="true" />
              Show in folder
            </button>
            <button type="button" className="alt" onClick={again}>
              Open another link
            </button>
            {onSend && (
              <button type="button" className="alt" onClick={onSend}>
                Send something back
              </button>
            )}
          </div>
        </>
      )}

      {phase.name === 'missing' && (
        <>
          <p className="fold-say" role="alert">{phase.problem.message}</p>
          <button type="button" className="primary big" onClick={again}>
            <Link2Off size={17} aria-hidden="true" />
            Open another link
          </button>
        </>
      )}
    </Fold>
  );
}
