// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Archive, ArrowDownToLine, Check, ClipboardPaste, File as FileIcon, FolderOpen, KeyRound } from 'lucide-react';
import { Lanternwing } from '../components/Lanternwing';
import { PassphraseInput } from '../components/PassphraseInput';
import {
  desktop,
  on,
  problem,
  remaining,
  size,
  type FileDetails,
  type FoundLink,
  type JobEvent,
  type Problem,
} from './api';
import { ProblemNote } from './SendPane';

type Phase =
  | { name: 'entry' }
  | { name: 'finding' }
  | { name: 'locked'; found: FoundLink }
  | { name: 'ready'; found: FoundLink; file: FileDetails }
  | { name: 'receiving'; found: FoundLink; file: FileDetails; job: number }
  | { name: 'saved'; file: FileDetails; path: string }
  | { name: 'missing'; problem: Problem };

export function ReceivePane({ incoming, active }: { incoming: { link: string; at: number; download?:boolean } | null; active: boolean }) {
  const [phase, setPhase] = useState<Phase>({ name: 'entry' });
  const [text, setText] = useState('');
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  const [pass, setPass] = useState('');
  const [problemNote, setProblemNote] = useState<Problem | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [senderEdge, setSenderEdge] = useState<{ done: number; total: number } | null>(null);
  const [activity, setActivity] = useState('Downloading');
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (phase.name !== 'receiving') return;
    const tick = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(tick);
  }, [phase.name]);
  const samples = useRef<[number, number][]>([]);
  const jobRef = useRef<number | null>(null);
  const early = useRef<JobEvent[]>([]);
  const autoReceive=useRef(false);
  const handle = useRef<(event: JobEvent) => void>(() => {});

  useEffect(() => {
    void desktop.downloadsFolder().then((found) => setFolder((current) => current ?? found));
  }, []);

  // A link handed over from outside opens straight away.
  useEffect(() => {
    if (incoming) {
      autoReceive.current=!!incoming.download;
      setText(incoming.link);
      void open(incoming.link);
    }
  }, [incoming]);

  // Coming to this screen with a link on the clipboard offers it.
  useEffect(() => {
    if (!active || phase.name !== 'entry') return;
    const check = () => void desktop.clipboardLink().then((link) => setCopiedLink(link && link !== text ? link : null));
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, [active, phase.name, text]);

  handle.current = (event: JobEvent) => {
    if (event.type === 'activity') { setActivity(event.label); return; }
    if (event.type === 'senderEdge') { setSenderEdge({ done: event.done, total: event.total }); return; }
    if (event.type === 'progress') {
      const now = performance.now();
      samples.current = [...samples.current.filter(([at]) => now - at < 4000), [now, event.done]];
      setProgress({ done: event.done, total: event.total });
    } else if (event.type === 'done' && event.path) {
      const path = event.path;
      setSenderEdge(null);
      setPhase((current) => (current.name === 'receiving' ? { name: 'saved', file: current.file, path } : current));
    } else if (event.type === 'failed') {
      setSenderEdge(null);
      setPhase((current) => {
        if (current.name !== 'receiving') return current;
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

  useEffect(()=>{
    if(phase.name==='ready' && folder && autoReceive.current){autoReceive.current=false;void save();}
  },[phase.name,folder]);

  async function open(link: string) {
    setProblemNote(null);
    setCopiedLink(null);
    setPhase({ name: 'finding' });
    try {
      const found = await desktop.find(link);
      setPhase(found.file ? { name: 'ready', found, file: found.file } : { name: 'locked', found });
    } catch (error) {
      const issue = problem(error);
      setPhase(issue.missing ? { name: 'missing', problem: issue } : { name: 'entry' });
      if (!issue.missing) setProblemNote(issue);
    }
  }

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (phase.name !== 'locked') return;
    setProblemNote(null);
    try {
      const file = await desktop.unlock(phase.found.id, pass);
      setPass('');
      setPhase({ name: 'ready', found: phase.found, file });
    } catch (error) {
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

  async function save() {
    if (phase.name !== 'ready' || !folder) return;
    setProblemNote(null);
    setProgress({ done: 0, total: phase.file.size });
    setSenderEdge(null);
    setActivity(phase.found.live ? 'Following live upload' : 'Downloading');
    samples.current = [];
    jobRef.current = null;
    early.current = [];
    try {
      const job = await desktop.receive(phase.found.id, folder);
      jobRef.current = job;
      setPhase({ name: 'receiving', found: phase.found, file: phase.file, job });
      const caught = early.current.filter((event) => event.job === job);
      early.current = [];
      for (const event of caught) handle.current(event);
    } catch (error) {
      setProblemNote(problem(error));
    }
  }

  function again() {
    setText('');
    setProblemNote(null);
    setPhase({ name: 'entry' });
  }

  const fraction = progress.total ? progress.done / progress.total : 0;
  const speed = (() => {
    const list = samples.current;
    if (list.length < 2) return 0;
    const [t0, b0] = list[0];
    const [t1, b1] = list[list.length - 1];
    return now - t1 < 2000 && t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  })();
  const folderName = folder ? folder.split(/[\\/]/).filter(Boolean).pop() : null;

  return (
    <div className="d-pane">
      <section className={'d-card d-receive' + (phase.name === 'missing' ? ' gone' : '')}>
        <div className="d-receive-art" aria-hidden="true" />
        <div className="d-flight-mark">
          <Lanternwing
            mode={
              phase.name === 'missing'
                ? 'expired'
                : phase.name === 'receiving'
                  ? 'sending'
                  : phase.name === 'saved'
                    ? 'ready'
                    : phase.name === 'finding'
                      ? 'preparing'
                      : 'idle'
            }
            fill={phase.name === 'receiving' ? fraction : 1}
          />
        </div>
        <h1>
          {phase.name === 'missing' ? (
            <>
              Link <em>not found.</em>
            </>
          ) : phase.name === 'saved' ? (
            <>
              Saved <em>and checked.</em>
            </>
          ) : phase.name === 'receiving' ? (
            <>
              Receiving <em>files.</em>
            </>
          ) : (
            <>
              Receive <em>files.</em>
            </>
          )}
        </h1>

        {(phase.name === 'entry' || phase.name === 'finding') && (
          <form
            className="d-form"
            onSubmit={(event) => {
              event.preventDefault();
              void open(text);
            }}
          >
            <label htmlFor="receive-link">Link from your sender</label>
            <input
              id="receive-link"
              type="url"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste the whole link"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            {copiedLink && (
              <button
                type="button"
                className="d-suggest"
                onClick={() => {
                  setText(copiedLink);
                  void open(copiedLink);
                }}
              >
                <ClipboardPaste size={16} aria-hidden="true" />
                Use the link you copied
              </button>
            )}
            <button className="d-primary d-wide" disabled={phase.name === 'finding'}>
              {phase.name === 'finding' ? 'Opening…' : 'Open'}
            </button>
          </form>
        )}

        {phase.name === 'locked' && (
          <form className="d-form" onSubmit={(event) => void unlock(event)}>
            <label htmlFor="receive-pass" className="d-label-icon">
              <KeyRound size={16} aria-hidden="true" />
              Passphrase from your sender
            </label>
            <PassphraseInput
              id="receive-pass"
              autoFocus
              required
              value={pass}
              onChange={(event) => setPass(event.target.value)}
            />
            <button className="d-primary d-wide">Unlock</button>
          </form>
        )}

        {(phase.name === 'ready' || phase.name === 'receiving' || phase.name === 'saved') && (
          <div className="d-card d-file inset">
            <span className="d-file-icon" aria-hidden="true">
              {phase.file.archive ? <Archive size={20} /> : <FileIcon size={20} />}
            </span>
            <div className="d-file-text">
              <h2 data-selectable>{phase.file.name}</h2>
              <p>
                {size(phase.file.size)}
                {phase.file.archive ? ' · ZIP archive' : ''}
              </p>
            </div>
          </div>
        )}

        {phase.name === 'ready' && (
          <>
            {phase.found.live && (
              <p className="d-note">Your sender is still uploading. Saving follows along as it arrives.</p>
            )}
            <div className="d-save-to">
              <span>
                Save to <strong data-selectable>{folderName ?? 'Downloads'}</strong>
              </span>
              <button
                type="button"
                className="d-text-button"
                onClick={() => void desktop.chooseFolder().then((chosen) => chosen && setFolder(chosen))}
              >
                Change
              </button>
            </div>
            <button type="button" className="d-primary d-wide" disabled={!folder} onClick={() => void save()}>
              <ArrowDownToLine size={17} aria-hidden="true" />
              Save
            </button>
          </>
        )}

        {phase.name === 'receiving' && (
          <>
            <div
              className="d-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(fraction * 100)}
            >
              <div className="d-progress-bar">
                {senderEdge && senderEdge.total > 0 && senderEdge.done > progress.done && (
                  <span
                    className="d-progress-edge"
                    style={{ transform: `scaleX(${Math.min(1, senderEdge.done / senderEdge.total)})` }}
                  />
                )}
                <span style={{ transform: `scaleX(${fraction})` }} />
              </div>
              <p>
                <span>
                  {size(progress.done)} of {size(progress.total)}
                </span>
                <span>{remaining(progress.total - progress.done, speed) ?? `${Math.round(fraction * 100)}%`}</span>
              </p>
            </div>
            <p className="d-fine" role="status">{activity}</p>
            <div className="d-actions">
              {activity === 'Reconnecting' && (
                <button type="button" className="d-primary" onClick={() => void desktop.retryJob(phase.job)}>
                  Retry now
                </button>
              )}
              <button type="button" className="d-secondary" onClick={() => void desktop.cancel(phase.job)}>
                Cancel
              </button>
            </div>
          </>
        )}

        {phase.name === 'saved' && (
          <div className="d-actions">
            <button type="button" className="d-primary" onClick={() => void desktop.reveal(phase.path)}>
              <FolderOpen size={17} aria-hidden="true" />
              Show in folder
            </button>
            <button type="button" className="d-secondary" onClick={again}>
              <Check size={17} aria-hidden="true" />
              Done
            </button>
          </div>
        )}

        {phase.name === 'missing' && (
          <>
            <p className="d-lede">{phase.problem.message}</p>
            <button type="button" className="d-primary d-wide" onClick={again}>
              Open another link
            </button>
          </>
        )}

        {problemNote && <ProblemNote problem={problemNote} />}
      </section>
    </div>
  );
}
