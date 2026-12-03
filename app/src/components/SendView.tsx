// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  Check,
  ChevronDown,
  Clock3,
  Copy,
  Download,
  Eye,
  File,
  Files,
  History,
  Link2,
  Link2Off,
  ListFilter,
  Send,
  Upload,
  X,
} from 'lucide-react';
import { RecipientField, type RecipientState } from '../inbox/RecipientField';
import { DeliverLink } from '../inbox/Receipt';
import { rememberRecipients, type Outcome } from '../inbox/model';
import { checkRecipients, deliver } from '../lib/inbox';
import { getTransferOptions, type TransferOptions, ApiClientError, request, type AccountProfile } from '../lib/api';
import { limitNotice, sendSizeLimit, type LimitNotice } from '../lib/limit-notice';
import {
  burn,
  humanSize,
  resumeFiles,
  sendFiles,
  senderStatus,
  TransferSizeError,
  UploadSourceMismatchError,
  type LinkSettings,
  type Ticket,
  type TransferProgress,
} from '../lib/transfers';
import {
  forgetUploadCheckpoint,
  listUploadCheckpoints,
  type UploadCheckpoint,
} from '../lib/upload-checkpoint';
import { navigate } from '../lib/navigation';
import { Flight, useWorkspaceGeometry, type FlightState } from './Flight';
import { ViewLoading } from './ViewLoading';
import { morph } from '../lib/morph';
import { CheckHuman, siteKey } from './CheckHuman';
import { PlanNudge } from './PlanOffers';
import { SupportNote, countSend } from './SupportNote';
import { CloseLinkDialog } from './CloseLinkDialog';
import { LinksBackup } from './LinksBackup';
import type { Saved } from '../lib/backup';
import { Dropdown } from './Dropdown';
import { PassphraseInput } from './PassphraseInput';
import { DropPanel, Parcel } from './DropPanel';
import { DropSky } from './DropSky';
import { Selection } from './Selection';
import { carriesFiles, dropped, merge, pasted } from '../lib/incoming';

interface Recent extends Ticket {
  name: string;
  size?: number;
  created?: number;
  expires: number;
  maxDownloads?: number;
  downloadsRemaining?: number;
  downloadCount?: number;
  status?: string;
}

const STORAGE_KEY = 'buraq.recent';

function loadRecent(): Recent[] {
  const now = Date.now();
  const seen = new Map<string, Recent>();
  for (const store of [localStorage, sessionStorage]) {
    try {
      const raw = JSON.parse(store.getItem(STORAGE_KEY) || '[]');
      if (!Array.isArray(raw)) continue;
      for (const item of raw as Recent[]) {
        if (item && typeof item.id === 'string' && item.expires > now && !seen.has(item.id)) {
          seen.set(item.id, item);
        }
      }
    } catch {
      /* Storage may be unavailable or contain older data. */
    }
  }
  return Array.from(seen.values()).slice(0, 20);
}

function formatDurationMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m % 1440 === 0) {
    const d = m / 1440;
    return `${d} day${d === 1 ? '' : 's'}`;
  }
  if (m >= 1440) {
    const d = Math.floor(m / 1440);
    const h = Math.round((m % 1440) / 60);
    return h > 0 ? `${d}d ${h}h` : `${d} day${d === 1 ? '' : 's'}`;
  }
  if (m % 60 === 0) {
    const h = m / 60;
    return `${h} hour${h === 1 ? '' : 's'}`;
  }
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return `${h}h ${rem}m`;
}

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'Expired';
  const totalSec = Math.ceil(ms / 1000);
  if (totalSec < 60) return `${totalSec}s left`;
  const totalMin = Math.ceil(ms / 60000);
  if (totalMin < 60) return `${totalMin}m left`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 48) {
    return remMin > 0 ? `${totalHours}h ${remMin}m left` : `${totalHours}h left`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h left` : `${days}d left`;
}

type CustomUnit = 'minutes' | 'hours' | 'days';
const UNIT_MINUTES: Record<CustomUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
};
const EXPIRY_UNITS: { value: CustomUnit; label: string }[] = [
  { value: 'minutes', label: 'Minutes' },
  { value: 'hours', label: 'Hours' },
  { value: 'days', label: 'Days' },
];

/** Nothing can be dragged onto a phone. */
const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;

export function SendView({ profile, sessionKnown, visible, onCompare, onSupport, onLimit, onSessionExpired, onReady, drawerOpen, onDrawer, onCount }: {
  profile: AccountProfile | null;
  /** False until the app knows whether someone is signed in, so options load once, for the right sender. */
  sessionKnown: boolean;
  visible: boolean;
  onCompare: () => void;
  /** Called once this sender's link options have loaded or failed, so the page can be revealed. */
  onReady: () => void;
  onSupport: () => void;
  onLimit: (notice: LimitNotice) => void;
  onSessionExpired: () => void;
  /** The drawer of active transfers, opened from the header. */
  drawerOpen: boolean;
  onDrawer: (open: boolean) => void;
  /** How many active transfers there are, for the header's badge. */
  onCount: (count: number) => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [settings, setSettings] = useState<{ ttl?: number; downloads?: number; passphrase: string }>({ passphrase: '' });
  const [optionsState, setOptionsState] = useState<{ key: string; options?: TransferOptions; error?: string }>();
  const [optionsRevision, refreshOptions] = useState(0);
  const [askVerify, setAskVerify] = useState(false);
  const sender = profile?.account_id ?? '';
  const optionsKey = sender + ':' + optionsRevision;
  const { options, error: optionsError } = optionsState?.key === optionsKey ? optionsState : {};
  const canDeliver = profile?.max_delivery_recipients ?? 0;
  useEffect(() => {
    if (!visible || !sessionKnown) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void getTransferOptions(!!sender, signal)
      .then((options) => { if (!controller.signal.aborted) setOptionsState({ key: optionsKey, options }); })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (sender && error instanceof ApiClientError && error.status === 401) {
          onSessionExpired();
          return;
        }
        setOptionsState({
          key: optionsKey,
          error: error instanceof ApiClientError && error.status ? error.message : 'Could not load transfer settings.',
        });
      });
    return () => controller.abort();
  }, [visible, sessionKnown, sender, optionsKey, onSessionExpired]);
  const settled = !!options || !!optionsError;
  useEffect(() => {
    if (settled) onReady();
  }, [settled, onReady]);
  useEffect(() => {
    setAskVerify(false);
    setVerify('');
  }, [sender]);
  const [expiryMode, setExpiryMode] = useState<'preset' | 'custom'>('preset'),
    [customAmount, setCustomAmount] = useState('30'),
    [customUnit, setCustomUnit] = useState<CustomUnit>('minutes');
  const [phase, setPhase] = useState<FlightState>('idle'),
    [progress, setProgress] = useState(0),
    [telemetry, setTelemetry] = useState<TransferProgress | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(null),
    [inspected, setInspected] = useState<Recent | null>(null),
    [error, setError] = useState(''),
    [drag, setDrag] = useState<'over' | 'taken' | null>(null);
  const [recent, setRecent] = useState<Recent[]>(loadRecent),
    [copied, setCopied] = useState(''),
    [manual, setManual] = useState(''),
    [pulseKey, setPulseKey] = useState(0);
  const [revoke, setRevoke] = useState<{ entry: Recent; from: 'workspace' | 'history' } | null>(null);
  const [closedAt, setClosedAt] = useState<'workspace' | 'history' | null>(null);
  const [verify, setVerify] = useState(''),
    [widgetNonce, setWidgetNonce] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [waiting, setWaiting] = useState('');
  const [resumables, setResumables] = useState<UploadCheckpoint[]>([]);
  const [loadingResumables, setLoadingResumables] = useState(false);
  const resumeTarget = useRef<UploadCheckpoint | null>(null);
  const resumeInput = useRef<HTMLInputElement>(null);
  const lastSendByte = useRef(0);

  const input = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null),
    abort = useRef<AbortController | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null),
    slotRef = useRef<HTMLDivElement>(null);
  const closedNotice = useRef<HTMLParagraphElement>(null);
  const geoStyle = useWorkspaceGeometry(workspaceRef, slotRef);

  const max = options?.max_transfer_bytes;
  const maxTtl = options?.max_ttl_minutes ?? 0;
  const minTtl = options?.min_ttl_minutes ?? 0;
  const maxDownloads = options?.max_downloads ?? 0;
  const checkHuman = !!options && (options.verification_required || askVerify);
  const downloadLimit = Math.min(settings.downloads ?? options?.default_downloads ?? 0, maxDownloads);
  const busy = phase === 'uploading' || phase === 'preparing';
  const isJourney = phase !== 'idle';
  const size = files.reduce((total, file) => total + file.size, 0);
  const selectionTooLarge = max !== undefined && size > max;

  const parsedCustomNum = Number(customAmount);
  const expiryUnit = customUnit === 'days' && maxTtl < 1440 ? 'hours' : customUnit;
  const computedCustomMinutes =
    Number.isFinite(parsedCustomNum) && parsedCustomNum > 0
      ? Math.round(parsedCustomNum * UNIT_MINUTES[expiryUnit])
      : 0;
  const customValid =
    expiryMode !== 'custom' || (computedCustomMinutes >= minTtl && computedCustomMinutes <= maxTtl);
  const presetTtl = Math.max(minTtl, Math.min(settings.ttl ?? options?.default_ttl_minutes ?? 0, maxTtl));
  const effectiveTtl = expiryMode === 'custom' ? computedCustomMinutes : presetTtl;
  const expiryOptions = [...new Set([...(options?.ttl_choices ?? []), presetTtl])]
    .sort((a, b) => a - b)
    .map((minutes) => ({ value: String(minutes), label: formatDurationMinutes(minutes) }));
  expiryOptions.push({ value: 'custom', label: 'Custom…' });
  const downloadOptions = [...new Set([...(options?.download_choices ?? []), downloadLimit])]
    .sort((a, b) => a - b)
    .map((limit) => ({ value: limit, label: String(limit) }));
  const duration =
    expiryMode === 'custom' && !customValid
      ? 'Custom expiry'
      : formatDurationMinutes(effectiveTtl);

  const activeEntry: Recent | null =
    inspected ?? (ticket ? recent.find((r) => r.id === ticket.id) ?? null : null);

  const syncTransferStatus = useCallback(async (target: Ticket, signal?: AbortSignal) => {
    try {
      const live = await senderStatus(target, signal);
      if (signal?.aborted) return;
      const dead = live.status && ['deleted', 'tombstoned', 'purged'].includes(live.status);
      if (dead) {
        setRecent((items) => items.filter((r) => r.id !== target.id));
        setInspected((cur) => (cur?.id === target.id ? { ...cur, status: live.status ?? 'deleted' } : cur));
        return;
      }
      const patch = (item: Recent): Recent => ({
        ...item,
        maxDownloads: live.max_downloads || item.maxDownloads,
        downloadCount: live.download_count,
        downloadsRemaining: live.downloads_remaining,
        status: live.status ?? item.status,
      });
      setRecent((items) => items.map((r) => (r.id === target.id ? patch(r) : r)));
      setInspected((cur) => (cur?.id === target.id ? patch(cur) : cur));
    } catch (e) {
      if (signal?.aborted) return;
      if (e instanceof ApiClientError && (e.status === 404 || e.status === 401)) {
        setRecent((items) => items.filter((r) => r.id !== target.id));
        setInspected((cur) => (cur?.id === target.id ? { ...cur, status: 'expired' } : cur));
      }
    }
  }, []);

  // Persist sender's active transfers strictly in this browser's localStorage (zero-knowledge).
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(recent));
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* Browser storage is optional. */
    }
    if (!recent.length) return;
    const nextExpiry = Math.min(...recent.map((item) => item.expires));
    const timer = setTimeout(
      () => setRecent((items) => items.filter((item) => item.expires > Date.now())),
      Math.min(2147483647, Math.max(0, nextExpiry - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [recent]);

  // Refresh live downloads_remaining for all saved active transfers on mount and tab focus.
  useEffect(() => {
    if (!recent.length) return;
    const ac = new AbortController();
    const refreshAll = () => {
      recent.forEach((item) => {
        void syncTransferStatus(item, ac.signal);
      });
    };
    refreshAll();
    const onFocus = () => refreshAll();
    window.addEventListener('focus', onFocus);
    return () => {
      ac.abort();
      window.removeEventListener('focus', onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recent.length, syncTransferStatus]);

  // Poll live download count and tick countdown while viewing a completed/active transfer.
  useEffect(() => {
    if (phase !== 'ready' || !ticket) return;
    const ac = new AbortController();
    void syncTransferStatus(ticket, ac.signal);
    const pollId = window.setInterval(() => {
      setNowTick(Date.now());
      void syncTransferStatus(ticket, ac.signal);
    }, 6000);
    const clockId = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => {
      ac.abort();
      clearInterval(pollId);
      clearInterval(clockId);
    };
  }, [phase, ticket, syncTransferStatus]);

  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => () => abort.current?.abort(), []);

  function add(list: FileList | File[] | null) {
    if (!list?.length) return;
    const next = merge(files, Array.from(list));
    setError('');
    setFiles(next);
    if (max !== undefined && next.reduce((s, f) => s + f.size, 0) > max) {
      onLimit(sendSizeLimit(humanSize(max)));
    }
  }
  // The whole page takes files, so a near miss never opens one in place of Buraq.
  const accepting = visible && phase === 'idle';
  const bring = useRef<(list: File[]) => void>(() => {});
  bring.current = (list) => {
    if (list.length) add(list);
    else setError('There were no files in that folder.');
  };
  useEffect(() => {
    let quiet = 0;
    const open = () => accepting && !document.querySelector('dialog[open]');
    const over = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = open() ? 'copy' : 'none';
      if (!open()) return;
      setDrag('over');
      // Some browsers never say the drag left, for instance when it ends in another app.
      clearTimeout(quiet);
      quiet = window.setTimeout(() => setDrag(null), 900);
    };
    const leave = (e: DragEvent) => {
      if (e.relatedTarget === null) {
        clearTimeout(quiet);
        setDrag((now) => (now === 'over' ? null : now));
      }
    };
    const drop = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) return;
      e.preventDefault();
      clearTimeout(quiet);
      if (!open()) return setDrag(null);
      setDrag('taken');
      quiet = window.setTimeout(() => setDrag(null), 520);
      dropped(e.dataTransfer!).then(
        (list) => bring.current(list),
        () => setError('Some of those files could not be read. Try choosing them instead.'),
      );
    };
    const paste = (e: ClipboardEvent) => {
      if (!open() || !e.clipboardData?.files.length) return;
      e.preventDefault();
      bring.current(pasted(e.clipboardData));
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    return () => {
      clearTimeout(quiet);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
      setDrag(null);
    };
  }, [accepting]);
  useEffect(() => onCount(recent.length), [recent.length, onCount]);
  const drawerPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!drawerOpen) return;
    drawerPanel.current?.focus();
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !revoke) onDrawer(false);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [drawerOpen, onDrawer, revoke]);
  /** Links from a backup file join the list; ones already here are skipped. */
  function restoreLinks(items: Saved[]) {
    const known = new Set(recent.map((item) => item.id));
    const fresh = items.filter((item) => !known.has(item.id));
    if (fresh.length)
      setRecent((prev) =>
        [...prev, ...fresh.filter((item) => !prev.some((p) => p.id === item.id))]
          .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
          .slice(0, 20),
      );
    return fresh.length;
  }
  async function copy(url: string, triggerPulse = false) {
    if (triggerPulse) setPulseKey((k) => k + 1);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setManual('');
    } catch {
      setManual(url);
    }
  }
  useEffect(() => {
    if (!busy) return;
    // Warn before closing or reloading an active upload. Never send a keepalive DELETE on
    // unload because browsers cannot reliably distinguish reload from close; reloads can resume.
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    const timer = setInterval(() => {
      if (performance.now() - lastSendByte.current >= 2000) {
        setTelemetry((value) => (value?.bytesPerSec ? { ...value, bytesPerSec: 0 } : value));
      }
    }, 500);
    return () => {
      clearInterval(timer);
      window.removeEventListener('beforeunload', warn);
    };
  }, [busy]);

  const refreshResumables = useCallback(async (signal: AbortSignal) => {
    const saved = await listUploadCheckpoints();
    if (signal.aborted) return;
    setLoadingResumables(saved.length > 0);
    const open: UploadCheckpoint[] = [];
    for (const cp of saved) {
      try {
        const st = await senderStatus({ id: cp.id, token: cp.token }, signal);
        if (st.status && st.status !== 'uploading') {
          await forgetUploadCheckpoint(cp.id);
        } else {
          open.push(cp);
        }
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiClientError && (e.status === 404 || e.status === 410)) {
          await forgetUploadCheckpoint(cp.id);
        } else {
          // Offline or temporary failure: keep checkpoint available for resume.
          open.push(cp);
        }
      }
    }
    if (!signal.aborted) setResumables(open);
  }, []);

  useEffect(() => {
    if (phase !== 'idle') return;
    const controller = new AbortController();
    void refreshResumables(controller.signal)
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoadingResumables(false); });
    return () => controller.abort();
  }, [phase, refreshResumables]);

  function openDetails(entry: Recent) {
    if (busy) return;
    onDrawer(false);
    if (!visible) navigate('/');
    void morph(() => {
      setClosedAt(null);
      setError('');
      setManual('');
      setInspected(entry);
      setTicket({ id: entry.id, url: entry.url, token: entry.token });
      setProgress(1);
      setTelemetry(null);
      setNowTick(Date.now());
      setPhase('ready');
      setPulseKey((k) => k + 1);
    });
    void syncTransferStatus(entry);
    workspaceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  // Direct delivery: handles chosen before sending, who each link reached, and the passphrase-free
  // key for links sent from this page, kept in memory so a later delivery can offer to skip it.
  const [recipients, setRecipients] = useState<string[]>([]);
  const [autoUnlock, setAutoUnlock] = useState(false);
  const [recipientState, setRecipientState] = useState<RecipientState>({ checking: false, blocked: [] });
  const [deliveryIssue, setDeliveryIssue] = useState('');
  const [outcomes, setOutcomes] = useState<Record<string, Outcome[]>>({});
  const roots = useRef(new Map<string, string>());
  const [approvedHandles, setApprovedHandles] = useState<string[] | null>(null);
  const checkHandles = useCallback((handles: string[]) => checkRecipients(profile!, handles), [profile]);
  const raiseDownloads = useCallback(
    (count: number) => {
      const fit = (options?.download_choices ?? []).filter((n) => n >= count);
      setSettings((current) => ({ ...current, downloads: fit.length ? Math.min(...fit) : maxDownloads }));
    },
    [options, maxDownloads],
  );
  useEffect(() => {
    const toSelf = () => setRecipients((r) => (r.includes('self') ? r : [...r, 'self']));
    window.addEventListener('buraq:deliver-self', toSelf);
    return () => window.removeEventListener('buraq:deliver-self', toSelf);
  }, []);
  useEffect(() => {
    setApprovedHandles(null);
    if (!canDeliver) return;
    let active = true;
    void request<{ approved: { handle: string }[] }>('/v1/inbox/settings')
      .then((settings) => { if (active) setApprovedHandles(settings.approved.map((p) => p.handle)); })
      .catch(() => { if (active) setApprovedHandles([]); });
    return () => { active = false; };
  }, [sender, canDeliver]);
  async function send() {
    if (busy || !options || !files.length || selectionTooLarge || abort.current) return;
    if (!customValid) {
      setError(
        `Custom expiry must be between ${formatDurationMinutes(minTtl)} and ${formatDurationMinutes(maxTtl)}.`,
      );
      return;
    }
    const delivering = canDeliver > 0 ? recipients : [];
    if (delivering.length && (recipientState.checking || recipientState.blocked.length)) {
      setError(
        recipientState.checking
          ? 'Still checking the handles. Try again in a moment.'
          : 'Remove the handles that can’t take deliveries, or share the link another way.',
      );
      return;
    }
    setDeliveryIssue('');
    const chosenTtl = effectiveTtl;
    const runSettings: LinkSettings = { ...settings, ttl: chosenTtl, downloads: downloadLimit };
    const ac = new AbortController();
    abort.current = ac;
    await morph(() => {
      setProgress(0);
      setInspected(null);
      setTelemetry({ fraction: 0, transferred: 0, total: size, bytesPerSec: 0 });
      setError('');
      setClosedAt(null);
      setPhase('preparing');
    });
    try {
      const started = Date.now();
      const result = await sendFiles(
        files,
        runSettings,
        options,
        checkHuman ? verify : undefined,
        ac.signal,
        (t) => {
          setTicket(t);
          setPhase('uploading');
          void navigator.clipboard
            ?.writeText(t.url)
            .then(() => setCopied(t.url))
            .catch(() => {});
        },
        setProgress,
        (stats) => {
          lastSendByte.current = performance.now();
          setTelemetry(stats);
        },
        setWaiting,
        !!profile,
        profile && delivering.length
          ? async (id, fragment, root) => {
              if (settings.passphrase) roots.current.set(id, root);
              try {
                const reached = await deliver(profile, id, settings.passphrase && autoUnlock ? root : fragment, delivering);
                setOutcomes((all) => ({ ...all, [id]: reached }));
                rememberRecipients(delivering);
              } catch (e) {
                setDeliveryIssue(
                  e instanceof Error ? e.message : 'Inbox delivery did not finish. The link still works; share it another way.',
                );
              }
            }
          : async (id, _fragment, root) => {
              if (settings.passphrase) roots.current.set(id, root);
            },
      );
      const expires = started + chosenTtl * 60000;
      const entry: Recent = {
        ...result,
        name: files.length === 1 ? files[0].name : `${files.length} files`,
        size,
        created: started,
        expires,
        maxDownloads: runSettings.downloads,
        downloadsRemaining: runSettings.downloads,
        downloadCount: 0,
        status: 'completed',
      };
      countSend();
      await morph(() => {
        setRecent((prev) => [entry, ...prev.filter((r) => r.id !== entry.id)].slice(0, 20));
        setInspected(entry);
        setNowTick(Date.now());
        setPhase('ready');
        setSettings((s) => ({ ...s, passphrase: '' }));
      });
    } catch (e) {
      await morph(() => {
        setPhase('idle');
        setTicket(null);
        setInspected(null);
        setTelemetry(null);
      });
      if (!ac.signal.aborted) {
        if (profile && e instanceof ApiClientError && e.status === 401) {
          onSessionExpired();
          setError('Your account session expired. Sign in again or retry as a guest.');
          return;
        }
        if (e instanceof ApiClientError && e.code === 'verification_required') setAskVerify(true);
        if (e instanceof ApiClientError && e.code === 'invalid_envelope') refreshOptions((revision) => revision + 1);
        const notice = e instanceof TransferSizeError
          ? sendSizeLimit(humanSize(e.maxBytes))
          : limitNotice(e, 'send');
        if (notice) onLimit(notice);
      }
      setError(
        ac.signal.aborted
          ? 'Upload cancelled.'
          : e instanceof Error
            ? e.message
            : 'Could not upload your files.',
      );
    } finally {
      abort.current = null;
      setWaiting('');
      setVerify('');
      setWidgetNonce((v) => v + 1);
    }
  }

  async function resumeUpload(cp: UploadCheckpoint, chosen: FileList | null) {
    const picked = chosen ? Array.from(chosen) : [];
    if (!picked.length || busy || abort.current) return;
    const ac = new AbortController();
    abort.current = ac;
    setFiles(picked);
    await morph(() => {
      setTicket({ id: cp.id, url: cp.url, token: cp.token });
      setInspected(null);
      setProgress(0);
      setTelemetry({ fraction: 0, transferred: 0, total: cp.size, bytesPerSec: 0 });
      setError('');
      setClosedAt(null);
      setPhase('uploading');
    });
    try {
      const result = await resumeFiles(
        cp.id,
        picked,
        ac.signal,
        setProgress,
        (stats) => {
          lastSendByte.current = performance.now();
          setTelemetry(stats);
        },
        setWaiting,
      );
      const entry: Recent = {
        ...result,
        name: cp.name,
        size: cp.size,
        created: cp.updatedAt,
        expires: cp.expires,
        maxDownloads: cp.maxDownloads,
        downloadsRemaining: cp.maxDownloads,
        downloadCount: 0,
        status: 'completed',
      };
      countSend();
      await morph(() => {
        setRecent((prev) => [entry, ...prev.filter((r) => r.id !== entry.id)].slice(0, 20));
        setResumables((prev) => prev.filter((item) => item.id !== cp.id));
        setInspected(entry);
        setNowTick(Date.now());
        setPhase('ready');
      });
    } catch (e) {
      await morph(() => {
        setPhase('idle');
        setTicket(null);
        setInspected(null);
        setTelemetry(null);
        setFiles([]);
      });
      setError(
        ac.signal.aborted
          ? 'Upload cancelled.'
          : e instanceof UploadSourceMismatchError
            ? e.message
            : e instanceof Error
              ? e.message
              : 'Could not resume your upload.',
      );
    } finally {
      abort.current = null;
      setWaiting('');
    }
  }

  async function discardResumable(cp: UploadCheckpoint) {
    setError('');
    await burn({ id: cp.id, url: cp.url, token: cp.token }).catch(() => {});
    await forgetUploadCheckpoint(cp.id);
    setResumables((prev) => prev.filter((item) => item.id !== cp.id));
  }
  function askToClose(entry: Recent, from: 'workspace' | 'history') {
    setClosedAt(null);
    setRevoke({ entry, from });
  }

  function linkClosed() {
    if (!revoke) return;
    const { entry, from } = revoke;
    setRecent((old) => old.filter((r) => r.id !== entry.id));
    if (ticket?.id === entry.id) reset();
    setRevoke(null);
    setClosedAt(from);
  }
  useEffect(() => {
    if (closedAt) closedNotice.current?.focus();
  }, [closedAt]);

  const closedMessage = (
    <p className="closed-link-notice" ref={closedNotice} tabIndex={-1} role="status">
      <Check size={17} aria-hidden="true" />
      Link closed. Recipients no longer have access.
    </p>
  );

  function reset() {
    void morph(() => {
      setTicket(null);
      setInspected(null);
      setFiles([]);
      setProgress(0);
      setTelemetry(null);
      setPhase('idle');
      setError('');
      setManual('');
      setRecipients([]);
      setAutoUnlock(false);
      setDeliveryIssue('');
    });
  }

  // Derive live Lanternwing state & right-stage telemetry for active/ready/inspected transfers.
  const viewingSaved = phase === 'ready' && !!activeEntry;
  const maxDl = activeEntry?.maxDownloads ?? downloadLimit;
  const dlRemaining =
    activeEntry?.downloadsRemaining !== undefined ? activeEntry.downloadsRemaining : maxDl;
  const remainingMs = activeEntry ? activeEntry.expires - nowTick : null;
  const totalWindowMs =
    activeEntry && activeEntry.created
      ? Math.max(60000, activeEntry.expires - activeEntry.created)
      : Math.max(60000, effectiveTtl * 60000);
  const timeFraction =
    remainingMs !== null ? Math.min(1, Math.max(0, remainingMs / totalWindowMs)) : 1;

  const isExhausted =
    viewingSaved &&
    (dlRemaining <= 0 ||
      (remainingMs !== null && remainingMs <= 0) ||
      (!!activeEntry?.status &&
        ['expired', 'aborted', 'deleted', 'tombstoned', 'purged'].includes(activeEntry.status)));

  let effectiveState: FlightState = phase;
  let expiringFraction: number | undefined;
  if (viewingSaved) {
    if (isExhausted) {
      effectiveState = 'expired';
      expiringFraction = 0;
    } else if (timeFraction < 0.35) {
      effectiveState = 'expiring';
      expiringFraction = timeFraction;
    }
  }

  const dlSummary =
    dlRemaining === 0
      ? 'No downloads left'
      : `${dlRemaining} of ${maxDl} download${maxDl === 1 ? '' : 's'} left`;

  const stageTitle =
    effectiveState === 'preparing'
      ? 'Encrypting your transfer'
      : effectiveState === 'uploading'
        ? waiting || 'Uploading securely'
        : effectiveState === 'expiring'
          ? 'Link expiring soon'
          : effectiveState === 'expired'
            ? dlRemaining <= 0
              ? 'Download limit reached'
              : 'Link expired'
            : 'Transfer active';

  const stageDetail =
    effectiveState === 'preparing'
      ? waiting || 'Sealing each piece before it leaves'
      : effectiveState === 'expired'
        ? 'This transfer is no longer available to recipients'
        : effectiveState === 'ready' || effectiveState === 'expiring'
          ? dlSummary
          : undefined;

  const stageMetric =
    viewingSaved && !busy
      ? effectiveState === 'expired'
        ? 'Inactive'
        : remainingMs !== null
          ? formatRemaining(remainingMs)
          : 'Active'
      : undefined;

  const stageBarFraction =
    viewingSaved && !busy
      ? effectiveState === 'expired'
        ? 0
        : maxDl > 0
          ? Math.min(1, dlRemaining / maxDl)
          : 1
      : undefined;

  const stageRightMeta =
    viewingSaved && !busy && effectiveState !== 'expired'
      ? `${Math.max(0, maxDl - dlRemaining)} downloaded`
      : undefined;

  const displayName =
    activeEntry?.name ?? (files.length === 1 ? files[0].name : `${files.length} files`);
  const displaySize = activeEntry?.size ?? size;

  const pickers = (
    <>
      <input
        className="visually-hidden"
        tabIndex={-1}
        ref={input}
        type="file"
        multiple
        aria-label="Select files"
        onChange={(e) => {
          add(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        className="visually-hidden"
        tabIndex={-1}
        ref={folder}
        type="file"
        multiple
        {...{ webkitdirectory: '' }}
        aria-label="Select folder"
        onChange={(e) => {
          add(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        className="visually-hidden"
        tabIndex={-1}
        ref={resumeInput}
        type="file"
        multiple
        aria-label="Select original files to resume upload"
        onChange={(e) => {
          const target = resumeTarget.current;
          resumeTarget.current = null;
          if (target) void resumeUpload(target, e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );
  return (
    <>
      <div
        ref={workspaceRef}
        style={geoStyle}
        className={'workspace is-send' + (isJourney ? ' journey' : '')}
      >
        <section className="console" aria-labelledby="task-title">
          {phase === 'idle' && <Parcel lit={!!drag || files.length > 0} />}
          {viewingSaved && !files.length && (
            <div className="overline">
              <Send size={15} aria-hidden="true" />
              Active transfer
            </div>
          )}
          <h1 id="task-title" key={effectiveState === 'expired' ? 'closed' : busy ? 'busy' : phase + (phase === 'idle' && files.length ? '-full' : '')}>
            {effectiveState === 'expired' ? (
              <>
                Link <em>closed.</em>
              </>
            ) : phase === 'ready' ? (
              !files.length ? (
                <>
                  Transfer <em>details.</em>
                </>
              ) : (
                <>
                  Link <em>ready.</em>
                </>
              )
            ) : busy ? (
              <>
                Taking <em className="lean">flight.</em>
              </>
            ) : (
              files.length ? (
                <>
                  Ready to <em className="lean">fly.</em>
                </>
              ) : (
                <>
                  What are you <em>sending?</em>
                </>
              )
            )}
          </h1>
          {closedAt === 'workspace' && closedMessage}
          <p className="lede">
            {effectiveState === 'expired'
              ? 'This transfer has expired or reached its download limit.'
              : phase === 'ready'
                ? 'Your transfer is live. Share the private link or close it anytime.'
                : busy
                  ? 'Keep this tab open until your encrypted upload finishes. Your link is ready to share now.'
                  : files.length
                    ? 'Your link comes first. The upload follows.'
                    : touch
                      ? 'Photos, videos, a whole folder of work.'
                      : 'Drop it anywhere on this page, paste it, or pick it here.'}
          </p>
          {phase === 'idle' && !settled ? (
            <ViewLoading label="Preparing your link settings…" compact />
          ) : phase === 'idle' ? (
            <>
              {pickers}
              {!files.length ? (
                <DropPanel
                  limit={max === undefined ? undefined : humanSize(max)}
                  onFiles={() => input.current?.click()}
                  onFolder={() => folder.current?.click()}
                />
              ) : (
                <>
                  <Selection
                    list={files}
                    onAdd={() => input.current?.click()}
                    onRemove={(gone) => setFiles(files.filter((f) => !gone.includes(f)))}
                  />
                  {options && canDeliver > 0 && (
                    <RecipientField
                      maxRecipients={canDeliver}
                      value={recipients}
                      onChange={setRecipients}
                      check={checkHandles}
                      suggestions={approvedHandles}
                      downloads={downloadLimit}
                      onRaise={raiseDownloads}
                      passphrase={!!settings.passphrase}
                      autoUnlock={autoUnlock}
                      onAutoUnlock={setAutoUnlock}
                      onState={setRecipientState}
                    />
                  )}
                  {checkHuman && <CheckHuman key={widgetNonce} action="send" onToken={setVerify} />}
                  <button
                    className="primary wide"
                    onClick={() => void send()}
                    disabled={
                      !options || selectionTooLarge ||
                      (checkHuman && !!siteKey && !verify) ||
                      !customValid ||
                      (canDeliver > 0 && recipients.length > 0 && (recipientState.checking || recipientState.blocked.length > 0))
                    }
                  >
                    {recipients.length > 0 && canDeliver > 0 ? <Send size={17} /> : <Upload size={17} />}
                    {recipients.length > 0 && canDeliver > 0
                      ? `Send to ${recipients.length === 1 ? (recipients[0] === 'self' ? 'my devices' : '@' + recipients[0]) : recipients.length + ' inboxes'}`
                      : <>Create link &amp; upload</>}
                  </button>
                  {profile?.tier !== 'pro' && (
                    <button type="button" className="deliver-teaser" onClick={onSupport}>
                      <Send size={14} aria-hidden="true" />
                      <span>
                        Or deliver it straight to someone’s Buraq inbox <strong>with Pro</strong>
                      </span>
                    </button>
                  )}
                </>
              )}
              {optionsError && (
                <p role="alert">
                  {optionsError}{' '}
                  <button type="button" className="plain" onClick={() => refreshOptions((n) => n + 1)}>Retry</button>
                </p>
              )}
              {options && <details className="settings">
                <summary>
                  <ListFilter size={18} />
                  <strong>Transfer settings</strong>
                  <span>
                    {duration} · {downloadLimit} {downloadLimit === 1 ? 'download' : 'downloads'}
                  </span>
                  <ChevronDown size={15} />
                </summary>
                <div className="settings-fields">
                  <div className="settings-field">
                    <label htmlFor="transfer-expiry">Expires after</label>
                    <Dropdown
                      id="transfer-expiry"
                      label="Expires after"
                      value={expiryMode === 'custom' ? 'custom' : String(presetTtl)}
                      options={expiryOptions}
                      onChange={(value) => {
                        if (value === 'custom') {
                          setExpiryMode('custom');
                        } else {
                          setExpiryMode('preset');
                          setSettings((current) => ({ ...current, ttl: Number(value) }));
                        }
                      }}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="transfer-download-limit">Download limit</label>
                    <Dropdown
                      id="transfer-download-limit"
                      label="Download limit"
                      value={downloadLimit}
                      options={downloadOptions}
                      onChange={(downloads) => setSettings((current) => ({ ...current, downloads }))}
                    />
                  </div>

                  <div
                    className={'custom-expiry-drawer' + (expiryMode === 'custom' ? ' open' : '')}
                    inert={expiryMode !== 'custom'}
                  >
                    <div className="custom-expiry-inner">
                      <span className="field-label">Custom expiry time</span>
                      <div className="custom-expiry-row">
                        <input
                          type="number"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          aria-label="Custom expiry duration"
                          value={customAmount}
                          onChange={(e) => setCustomAmount(e.target.value)}
                          placeholder="30"
                        />
                        <Dropdown
                          label="Custom expiry unit"
                          value={expiryUnit}
                          options={EXPIRY_UNITS.filter(({ value }) => value !== 'days' || maxTtl >= 1440)}
                          onChange={setCustomUnit}
                        />
                      </div>
                      <p className={'custom-expiry-hint' + (!customValid ? ' invalid' : '')}>
                        {!customValid
                          ? `Enter a duration between ${formatDurationMinutes(minTtl)} and ${formatDurationMinutes(maxTtl)}.`
                          : `Expires in ${formatDurationMinutes(computedCustomMinutes)} · Allowed: ${formatDurationMinutes(minTtl)} to ${formatDurationMinutes(maxTtl)}`}
                      </p>
                    </div>
                  </div>

                  <div className="passphrase">
                    <label htmlFor="send-passphrase">Passphrase <small>Optional</small></label>
                    <PassphraseInput
                      id="send-passphrase"
                      autoComplete="new-password"
                      placeholder="Add a passphrase"
                      value={settings.passphrase}
                      onChange={(e) => setSettings((current) => ({ ...current, passphrase: e.target.value }))}
                    />
                  </div>
                </div>
              </details>}
            </>
          ) : (
            <div className="transfer-status">
              <div className="transfer-file-pill">
                <span className="transfer-file-icon" aria-hidden="true">
                  {files.length > 1 ? <Archive size={17} /> : <File size={17} />}
                </span>
                <div className="transfer-file-meta">
                  <strong>{displayName}</strong>
                  <span>
                    {displaySize > 0 ? `${humanSize(displaySize)} · ` : ''}
                    {activeEntry && remainingMs !== null
                      ? formatRemaining(remainingMs)
                      : duration}
                  </span>
                </div>
              </div>

              {viewingSaved && (
                <div className="sender-stats">
                  <div className="sender-stat">
                    <span>
                      <Download size={13} />
                      Downloads left
                    </span>
                    <strong className={dlRemaining <= 0 ? 'empty' : ''}>
                      {dlRemaining} <small>/ {maxDl}</small>
                    </strong>
                  </div>
                  <div className="sender-stat">
                    <span>
                      <Clock3 size={13} />
                      Time left
                    </span>
                    <strong className={remainingMs !== null && remainingMs <= 0 ? 'empty' : ''}>
                      {remainingMs !== null ? formatRemaining(remainingMs) : duration}
                    </strong>
                  </div>
                </div>
              )}

              <label className="field-label" htmlFor="share">
                Private link
              </label>
              <input
                id="share"
                readOnly
                value={ticket ? ticket.url : 'Creating private link…'}
                disabled={!ticket}
                onFocus={(e) => ticket && e.target.select()}
              />
              <button
                className="primary wide"
                disabled={!ticket || effectiveState === 'expired'}
                onClick={() => ticket && void copy(ticket.url, true)}
              >
                {ticket && copied === ticket.url ? <Check size={17} /> : <Copy size={17} />}{' '}
                {!ticket ? 'Preparing link…' : copied === ticket.url ? 'Copied' : 'Copy link'}
              </button>
              {deliveryIssue && (
                <p className="rf-note rf-note-error" role="alert">
                  {deliveryIssue}
                </p>
              )}
              {ticket && profile && canDeliver > 0 && effectiveState !== 'expired' && (
                <DeliverLink
                  key={ticket.id}
                  maxRecipients={canDeliver}
                  check={checkHandles}
                  deliver={(handles, skip) => {
                    const root = roots.current.get(ticket.id);
                    return deliver(profile, ticket.id, skip && root ? root : new URL(ticket.url).hash.slice(1), handles);
                  }}
                  canSkipPassphrase={roots.current.has(ticket.id)}
                  locked={roots.current.has(ticket.id)}
                  downloads={viewingSaved ? dlRemaining : downloadLimit}
                  suggestions={approvedHandles}
                  own={profile.username}
                  delivered={outcomes[ticket.id] ?? []}
                />
              )}
              <div className="status-actions">
                {busy && waiting === 'Reconnecting' && (
                  <button
                    className="primary"
                    type="button"
                    onClick={() => window.dispatchEvent(new Event('buraq-retry'))}
                  >
                    Retry now
                  </button>
                )}
                <button className="plain" onClick={busy ? () => abort.current?.abort() : reset}>
                  {busy ? 'Cancel upload' : 'Send more files'}
                </button>
                {viewingSaved && activeEntry && effectiveState !== 'expired' && (
                  <button
                    className="plain danger"
                    aria-haspopup="dialog"
                    onClick={() => askToClose(activeEntry, 'workspace')}
                  >
                    <Link2Off size={14} aria-hidden="true" />
                    Close link
                  </button>
                )}
              </div>
              {viewingSaved && files.length > 0 && effectiveState !== 'expired' && profile?.tier !== 'pro' && (
                <SupportNote onExplore={onSupport} />
              )}
            </div>
          )}
          {(error || (phase === 'idle' && selectionTooLarge)) && (
            <p className="error" role="alert">
              {error || `This selection exceeds the ${humanSize(max ?? 0)} transfer limit.`}
            </p>
          )}
          {visible && phase === 'idle' && loadingResumables && !resumables.length && (
            <ViewLoading label="Checking incomplete uploads…" compact />
          )}
          {phase === 'idle' && resumables.length > 0 && (
            <div className="resumable-uploads" aria-label="Incomplete uploads">
              <strong>Incomplete upload{resumables.length === 1 ? '' : 's'}</strong>
              <ul>
                {resumables.map((cp) => (
                  <li key={cp.id}>
                    <div className="resumable-meta">
                      <span>{cp.name}</span>
                      <small>{humanSize(cp.size)}</small>
                    </div>
                    <div className="resumable-actions">
                      <button
                        type="button"
                        className="plain"
                        onClick={() => {
                          resumeTarget.current = cp;
                          resumeInput.current?.click();
                        }}
                      >
                        <Upload size={14} aria-hidden="true" />
                        Resume
                      </button>
                      <button
                        type="button"
                        className="plain danger"
                        onClick={() => void discardResumable(cp)}
                      >
                        Close &amp; discard
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {phase === 'idle' && settled && <PlanNudge profile={profile} onCompare={onCompare} />}
        </section>

        <div className="flight-slot" ref={slotRef} />
        <Flight
          state={effectiveState}
          progress={progress}
          journey={isJourney}
          attentive={phase === 'idle' && (!!drag || files.length > 0)}
          telemetry={telemetry}
          pulseKey={pulseKey}
          expiringFraction={expiringFraction}
          statusTitle={stageTitle}
          statusDetail={stageDetail}
          metricText={stageMetric}
          barFraction={stageBarFraction}
          rightMeta={stageRightMeta}
        />
      </div>
      {drag && <DropSky taken={drag === 'taken'} more={files.length > 0} limit={max === undefined ? undefined : humanSize(max)} />}
      {manual && !drawerOpen && (
        <label className="manual">
          Select and copy your private link
          <input readOnly value={manual} onFocus={(e) => e.target.select()} />
        </label>
      )}
      {drawerOpen &&
        createPortal(
      <div
        className="drawer-backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget) onDrawer(false);
        }}
      >
      <section
        className="recent drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="transfers-title"
        tabIndex={-1}
        ref={drawerPanel}
      >
        <div className="recent-head">
          <h2 id="transfers-title">
            <History size={20} />
            Active transfers
          </h2>
          <span>Saved in this browser</span>
          <button className="icon-button drawer-close" aria-label="Close" onClick={() => onDrawer(false)}>
            <X size={19} />
          </button>
        </div>
        {closedAt === 'history' && closedMessage}
        {recent.length === 0 ? (
          <div className="recent-empty">
            <Files size={18} />
            <span>Your active transfers will appear here.</span>
          </div>
        ) : (
          <ul>
            {recent.map((r) => {
              const viewingThis = phase === 'ready' && ticket?.id === r.id;
              const remDl = r.downloadsRemaining ?? r.maxDownloads;
              return (
                <li key={r.id} className={viewingThis ? 'viewing' : ''}>
                  <span className="history-name">
                    <File size={18} />
                    <span>{r.name}</span>
                  </span>
                  {remDl !== undefined && (
                    <span className={'downloads-badge' + (remDl <= 0 ? ' empty' : '')}>
                      <Download size={13} />
                      {remDl} {r.maxDownloads ? `of ${r.maxDownloads}` : ''} left
                    </span>
                  )}
                  <span className="expiry">
                    <Clock3 size={14} />
                    Expires{' '}
                    {new Date(r.expires).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                  <button
                    className={'plain detail-btn' + (viewingThis ? ' active' : '')}
                    disabled={busy}
                    aria-label={'View details for ' + r.name}
                    onClick={() => openDetails(r)}
                  >
                    <Eye size={15} />
                    {viewingThis ? 'Viewing' : 'Details'}
                  </button>
                  <button
                    className="plain"
                    aria-label={'Copy link for ' + r.name}
                    onClick={() => void copy(r.url, viewingThis)}
                  >
                    {copied === r.url ? <Check size={16} /> : <Link2 size={16} />}
                    {copied === r.url ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={'Close link for ' + r.name}
                    aria-haspopup="dialog"
                    title="Close link"
                    onClick={() => askToClose(r, 'history')}
                  >
                    <Link2Off size={16} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {manual && (
          <label className="manual">
            Select and copy your private link
            <input readOnly value={manual} onFocus={(e) => e.target.select()} />
          </label>
        )}
        <LinksBackup items={recent} account={profile?.username ?? null} onRestore={restoreLinks} />
      </section>
      </div>,
          document.body,
        )}
      {revoke && (
        <CloseLinkDialog
          transfer={revoke.entry}
          onDismiss={() => setRevoke(null)}
          onClosed={linkClosed}
        />
      )}
    </>
  );
}
