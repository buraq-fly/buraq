// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  ChevronDown,
  Plus,
  Check,
  Clock3,
  Copy,
  Download,
  Eye,
  File,
  Files,
  History,
  Link2,
  Link2Off,
  Mail,
  QrCode,
  Send,
  Upload,
  X,
} from 'lucide-react';
import { RecipientField, type RecipientState } from '../inbox/RecipientField';
import { DeliverLink } from '../inbox/Receipt';
import { deliveryReach, rememberRecipients, type Outcome } from '../inbox/model';
import { checkRecipients, deliver } from '../lib/inbox';
import { ApiClientError, type AccountProfile } from '../lib/api';
import { approvedHandlesQuery, transferOptionsQuery } from '../lib/query/web';
import { keys } from '../lib/query/keys';
import { limitNotice, sendSizeLimit, type LimitNotice } from '../lib/limit-notice';
import {
  burnOrQueueClose,
  drainPendingCloses,
  humanSize,
  lastUploadSpeed,
  resumeFiles,
  sendFiles,
  senderStatus,
  TransferSizeError,
  UploadSourceMismatchError,
  type LinkSettings,
  type Ticket,
  type TransferProgress,
} from '../lib/transfers';
import { expiryWarning, formatMinutes, liveExpiryWarning } from '../lib/expiry';
import {
  forgetUploadCheckpoint,
  listUploadCheckpoints,
  type UploadCheckpoint,
} from '../lib/upload-checkpoint';
import { navigate } from '../lib/navigation';
import { Backdrop, type Scene } from './Backdrop';
import { Meter, type MeterState } from './Meter';
import { Lanternwing } from './Lanternwing';
import { ViewLoading } from './ViewLoading';
import { CheckHuman, siteKey } from './CheckHuman';
import { PlanNudge } from './PlanOffers';
import { SupportNote, countSend } from './SupportNote';
import { CloseLinkDialog } from './CloseLinkDialog';
import { QrDialog } from './QrDialog';
import { LinksBackup, restoreSummary } from './LinksBackup';
import { seal, unseal } from '../lib/backup';
import { Dropdown } from './Dropdown';
import { PassphraseInput } from './PassphraseInput';
import { Selection } from './Selection';
import { carriesFiles, dropped, merge, pasted } from '../lib/incoming';
import { downloadsLabel, downloadsLeft, downloadsUsed, isUnlimited, UNLIMITED_DOWNLOADS } from '../lib/downloads';
import { mailHint, mailHref } from '../lib/mail';
import { encodeQr } from '../lib/qr';
import { takePendingPwaFiles } from '../lib/pwa';
import { usePlans } from '../lib/plans';
import { recordGuideSend } from '../lib/guide';
import { useGuideCue, useGuideState } from './Guide';
import {
  deliverOthersCue,
  deliverSelfCue,
  guestAccountCue,
  linksBackupCue,
  liveLinkCue,
  proControlsCue,
  proOverviewCue,
  savedLinksCue,
} from './guide-cues';

interface Recent extends Ticket {
  name: string;
  size?: number;
  created?: number;
  expires: number;
  maxDownloads?: number;
  downloadsRemaining?: number;
  downloadCount?: number;
  status?: string;
  recovered?: boolean;
  locked?: boolean;
}

const LEGACY_STORAGE_KEY = 'buraq.recent';
const RECENT_PREFIX = 'buraq.recent.v1.';

function sortRecent(items: Recent[]): Recent[] {
  return [...items].sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
}

function readRecentById(id: string): Recent | null {
  try {
    const raw = localStorage.getItem(RECENT_PREFIX + id);
    if (!raw) return null;
    const item = JSON.parse(raw) as Recent;
    return item && typeof item.id === 'string' ? item : null;
  } catch {
    return null;
  }
}

function writeRecentById(item: Recent): void {
  localStorage.setItem(RECENT_PREFIX + item.id, JSON.stringify(item));
}

function deleteRecentById(id: string): void {
  try {
    localStorage.removeItem(RECENT_PREFIX + id);
  } catch {
    /* Storage may be unavailable. */
  }
}

function loadRecent(): Recent[] {
  const now = Date.now();
  const seen = new Map<string, Recent>();
  try {
    // Migrate any legacy single-array records into per-transfer keys without clobbering newer entries.
    for (const store of [localStorage, sessionStorage]) {
      const legacy = store.getItem(LEGACY_STORAGE_KEY);
      if (!legacy) continue;
      try {
        const parsed = JSON.parse(legacy);
        if (Array.isArray(parsed)) {
          for (const item of parsed as Recent[]) {
            if (item && typeof item.id === 'string' && (item.expires === 0 || item.expires > now)) {
              if (!localStorage.getItem(RECENT_PREFIX + item.id)) {
                try {
                  writeRecentById(item);
                } catch {
                  /* Best effort migration. */
                }
              }
            }
          }
        }
      } catch {
        /* Ignore malformed legacy data. */
      }
      try {
        store.removeItem(LEGACY_STORAGE_KEY);
      } catch {
        /* Ignore storage errors. */
      }
    }
    const expiredKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(RECENT_PREFIX)) continue;
      try {
        const item = JSON.parse(localStorage.getItem(key) || 'null') as Recent | null;
        if (!item || typeof item.id !== 'string') {
          expiredKeys.push(key);
          continue;
        }
        if (item.expires > 0 && item.expires <= now) {
          expiredKeys.push(key);
          continue;
        }
        seen.set(item.id, item);
      } catch {
        expiredKeys.push(key);
      }
    }
    for (const key of expiredKeys) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* Ignore storage errors. */
      }
    }
  } catch {
    /* Storage may be unavailable. */
  }
  return sortRecent(Array.from(seen.values()));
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

export function SendView({ profile, sessionKnown, visible, onCompare, onSupport, onLimit, onSessionExpired, onReady, drawerOpen, onDrawer, onCount, onBusy }: {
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
  /** Reports whether an upload is actively in progress so PWA updates wait safely. */
  onBusy?: (busy: boolean) => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [settings, setSettings] = useState<{ ttl?: number; downloads?: number; passphrase: string }>({ passphrase: '' });
  const [askVerify, setAskVerify] = useState(false);
  const sender = profile?.account_id ?? '';
  // Loaded once the app knows who is sending, and only while the send page is showing. Coming back
  // online refetches a failed load by itself (refetchOnReconnect), as the old `online` listener did.
  const optionsQuery = useQuery({ ...transferOptionsQuery(sender), enabled: visible && sessionKnown });
  // Each return to the send page asks again, as it always did, so a plan bought or changed
  // elsewhere shows at once. The limits on screen stay until the new ones arrive.
  const client = useQueryClient();
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) {
      void client.invalidateQueries({ queryKey: transferOptionsQuery(sender).queryKey, exact: true }, { cancelRefetch: false });
    }
    wasVisible.current = visible;
  }, [visible, sender, client]);
  const options = optionsQuery.data;
  const optionsFailure = optionsQuery.isError && !optionsQuery.isFetching ? optionsQuery.error : null;
  const expired = !!sender && optionsFailure instanceof ApiClientError && optionsFailure.status === 401;
  const optionsError = optionsFailure && !expired
    ? optionsFailure instanceof ApiClientError && optionsFailure.status ? optionsFailure.message : 'Could not load transfer settings.'
    : undefined;
  const refreshOptions = useCallback(() => void optionsQuery.refetch(), [optionsQuery.refetch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (expired) onSessionExpired();
  }, [expired, onSessionExpired]);
  const reach = deliveryReach(profile);
  const canDeliver = reach.max;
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
  const [downloadsMode, setDownloadsMode] = useState<'preset' | 'custom'>('preset'),
    [customDownloads, setCustomDownloads] = useState('10');
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'uploading' | 'ready'>('idle'),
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
  const [qrTarget, setQrTarget] = useState<{
    link: string;
    name?: string;
    locked?: boolean;
    expiresLabel?: string;
  } | null>(null);
  const [closedAt, setClosedAt] = useState<'workspace' | 'history' | null>(null);
  const [verify, setVerify] = useState(''),
    [widgetNonce, setWidgetNonce] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [waiting, setWaiting] = useState('');
  const [resumables, setResumables] = useState<UploadCheckpoint[]>([]);
  const [loadingResumables, setLoadingResumables] = useState(false);
  const resumeTarget = useRef<UploadCheckpoint | null>(null);
  const resumeInput = useRef<HTMLInputElement>(null);
  const resumeFolderInput = useRef<HTMLInputElement>(null);
  const lastSendByte = useRef(0);

  const input = useRef<HTMLInputElement>(null),
    folder = useRef<HTMLInputElement>(null),
    abort = useRef<AbortController | null>(null);
  const closedNotice = useRef<HTMLParagraphElement>(null);

  const max = options?.max_transfer_bytes;
  const maxTtl = options?.max_ttl_minutes ?? 0;
  const minTtl = options?.min_ttl_minutes ?? 0;
  const maxDownloads = options?.max_downloads ?? 0;
  const maxCustomDownloads = isUnlimited(maxDownloads) ? UNLIMITED_DOWNLOADS - 1 : maxDownloads;
  const checkHuman = !!options && (options.verification_required || askVerify);
  const presetDownloadLimit = Math.min(settings.downloads ?? options?.default_downloads ?? 0, maxDownloads);
  const parsedCustomDownloads = /^\d+$/.test(customDownloads.trim()) ? Number(customDownloads.trim()) : 0;
  const downloadsValid =
    downloadsMode !== 'custom' ||
    (parsedCustomDownloads >= 1 && parsedCustomDownloads <= maxCustomDownloads);
  const downloadLimit = downloadsMode === 'custom' ? parsedCustomDownloads : presetDownloadLimit;
  const busy = phase === 'uploading' || phase === 'preparing';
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
  const downloadOptions = [...new Set([...(options?.download_choices ?? []), presetDownloadLimit])]
    .sort((a, b) => a - b)
    .map((limit) => ({ value: String(limit), label: downloadsLabel(limit) }));
  downloadOptions.push({ value: 'custom', label: 'Custom…' });

  const upsertRecent = useCallback((entry: Recent) => {
    try {
      writeRecentById(entry);
    } catch {
      /* Browser storage is optional. */
    }
    setRecent((prev) => sortRecent([entry, ...prev.filter((r) => r.id !== entry.id)]));
  }, []);

  const removeRecent = useCallback((id: string) => {
    deleteRecentById(id);
    setRecent((prev) => prev.filter((r) => r.id !== id));
  }, []);

  const patchRecent = useCallback((id: string, transform: (item: Recent) => Recent | null) => {
    const stored = readRecentById(id);
    if (stored) {
      const updated = transform(stored);
      if (updated === null) {
        deleteRecentById(id);
      } else {
        try {
          writeRecentById(updated);
        } catch {
          /* Browser storage is optional. */
        }
      }
      setRecent((prev) => {
        if (updated === null) return prev.filter((r) => r.id !== id);
        return sortRecent(prev.some((r) => r.id === id) ? prev.map((r) => (r.id === id ? updated : r)) : [updated, ...prev]);
      });
      return;
    }
    // Not in localStorage (removed in another tab, or storage unavailable): never revive a deleted record.
    setRecent((prev) => {
      const hasLocal = prev.some((r) => r.id === id);
      if (!hasLocal) return prev;
      try {
        // Probe storage availability: if storage works and key is missing, another tab deleted it.
        localStorage.getItem(RECENT_PREFIX + id);
        return prev.filter((r) => r.id !== id);
      } catch {
        const current = prev.find((r) => r.id === id)!;
        const updated = transform(current);
        return updated === null
          ? prev.filter((r) => r.id !== id)
          : sortRecent(prev.map((r) => (r.id === id ? updated : r)));
      }
    });
  }, []);

  // Retry any offline link closes on startup and when connectivity returns.
  useEffect(() => {
    void drainPendingCloses();
    const onOnline = () => void drainPendingCloses();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  // Keep open tabs synchronized on per-transfer localStorage changes.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return;
      if (event.key !== null && !event.key.startsWith(RECENT_PREFIX)) return;
      const latest = loadRecent();
      setRecent(latest);
      setInspected((cur) => {
        if (!cur) return cur;
        const match = latest.find((r) => r.id === cur.id);
        return match ?? { ...cur, status: 'deleted' };
      });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const activeEntry: Recent | null =
    inspected ?? (ticket ? recent.find((r) => r.id === ticket.id) ?? null : null);

  const syncTransferStatus = useCallback(async (target: Ticket, signal?: AbortSignal) => {
    if (!target.token) return;
    try {
      const live = await senderStatus(target, signal);
      if (signal?.aborted) return;
      const dead = live.status && ['deleted', 'tombstoned', 'purged'].includes(live.status);
      if (dead) {
        removeRecent(target.id);
        setInspected((cur) => (cur?.id === target.id ? { ...cur, status: live.status ?? 'deleted' } : cur));
        return;
      }
      const patch = (item: Recent): Recent => ({
        ...item,
        expires: live.expires_unix ? live.expires_unix * 1000 : item.expires,
        expiresUnix: live.expires_unix ?? item.expiresUnix,
        maxDownloads: live.max_downloads || item.maxDownloads,
        downloadCount: live.download_count,
        downloadsRemaining: live.downloads_remaining,
        status: live.status ?? item.status,
      });
      patchRecent(target.id, patch);
      setInspected((cur) => (cur?.id === target.id ? patch(cur) : cur));
    } catch (e) {
      if (signal?.aborted) return;
      if (e instanceof ApiClientError && (e.status === 404 || e.status === 401)) {
        patchRecent(target.id, (r) => (r.recovered ? { ...r, token: '' } : null));
        setInspected((cur) => (cur?.id === target.id ? { ...cur, status: 'expired' } : cur));
      }
    }
  }, [patchRecent, removeRecent]);

  // Remove expired records from per-ID storage once their authoritative deadline passes.
  useEffect(() => {
    if (!recent.length) return;
    const nextExpiry = recent.reduce((next, item) => item.expires > 0 ? Math.min(next, item.expires) : next, Infinity);
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => {
      const now = Date.now();
      const expired = recent.filter((item) => item.expires > 0 && item.expires <= now);
      for (const item of expired) deleteRecentById(item.id);
      if (expired.length) {
        setRecent((items) => items.filter((item) => item.expires === 0 || item.expires > now));
      }
    }, Math.min(2147483647, Math.max(0, nextExpiry - Date.now())));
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

  // Show downloads used while the upload is still going, only on links with a limit.
  const uploadStartedAt = useRef(0);
  const [uploadingLimit, setUploadingLimit] = useState<number | null>(null);
  const [uploadDownloads, setUploadDownloads] = useState<{ id: string; count: number; max: number } | null>(null);
  // Four seconds before the first look, then one every eight. A failed look is simply skipped.
  const watchedUpload = phase === 'uploading' && ticket && !isUnlimited(uploadingLimit) ? ticket : null;
  const [watchFrom, setWatchFrom] = useState<string | null>(null);
  useEffect(() => {
    if (!watchedUpload) return;
    const first = window.setTimeout(() => setWatchFrom(watchedUpload.id), 4000);
    return () => {
      clearTimeout(first);
      // A resumed upload waits its four seconds again, as before.
      setWatchFrom(null);
    };
  }, [watchedUpload]);
  const uploadStatus = useQuery({
    queryKey: keys.senderStatus(watchedUpload?.id ?? ''),
    queryFn: ({ signal }) => senderStatus(watchedUpload!, signal),
    enabled: !!watchedUpload && watchFrom === watchedUpload.id,
    refetchInterval: 8000,
    // Keeps counting while the tab is in the background, as the old timer did.
    refetchIntervalInBackground: true,
    retry: false,
    gcTime: 0,
  });
  useEffect(() => {
    const live = uploadStatus.data;
    if (!live || !watchedUpload) return;
    setUploadDownloads({ id: watchedUpload.id, count: live.download_count, max: live.max_downloads || uploadingLimit || downloadLimit });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploadStatus.dataUpdatedAt]);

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
  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  useEffect(() => {
    const consume = () => {
      if (phase !== 'idle') return;
      const incoming = takePendingPwaFiles();
      if (incoming.length) bring.current(incoming);
    };
    consume();
    window.addEventListener('buraq:incoming-files', consume);
    return () => window.removeEventListener('buraq:incoming-files', consume);
  }, [phase]);
  useEffect(() => onCount(recent.length), [recent.length, onCount]);
  const drawerPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!drawerOpen) return;
    drawerPanel.current?.focus();
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[data-guide-step]') && !revoke && !qrTarget) {
        onDrawer(false);
      }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [drawerOpen, onDrawer, revoke, qrTarget]);
  async function restoreLinks(file: File, passphrase: string) {
    const backup = await unseal(file, passphrase);
    const current = loadRecent();
    const known = new Set(current.map((item) => item.id));
    const fresh: Recent[] = [];
    let skipped = backup.invalid;
    let existing = 0;
    for (const item of backup.links) {
      if (item.expires !== 0 && item.expires <= Date.now()) {
        skipped++;
      } else if (known.has(item.id)) {
        existing++;
      } else {
        known.add(item.id);
        fresh.push({ ...item, recovered: true });
      }
    }
    if (fresh.length) {
      const written: string[] = [];
      try {
        for (const item of fresh) {
          writeRecentById(item);
          written.push(item.id);
        }
      } catch (err) {
        for (const id of written) deleteRecentById(id);
        throw err;
      }
      setRecent(loadRecent());
    }
    const elsewhere = backup.account && backup.account !== profile?.username
      ? ` Backup account: @${backup.account}.`
      : '';
    return restoreSummary(fresh.length, existing, skipped) + elsewhere;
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
        if (st.status === 'completed') {
          // Promote a completed upload into saved active links before removing its checkpoint.
          const expires = st.expires_unix ? st.expires_unix * 1000 : cp.expires;
          if (expires === 0 || expires > Date.now()) {
            const existing = readRecentById(cp.id);
            const recovered: Recent = {
              id: cp.id,
              url: cp.url,
              token: cp.token,
              expiresUnix: st.expires_unix ?? Math.floor(expires / 1000),
              name: existing?.name ?? cp.name,
              size: existing?.size ?? cp.size,
              created: existing?.created ?? cp.updatedAt,
              expires,
              maxDownloads: st.max_downloads || existing?.maxDownloads || cp.maxDownloads,
              downloadsRemaining: st.downloads_remaining,
              downloadCount: st.download_count,
              status: 'completed',
              recovered: existing?.recovered,
              locked: existing?.locked,
            };
            upsertRecent(recovered);
          }
          await forgetUploadCheckpoint(cp.id);
        } else if (st.status && st.status !== 'uploading') {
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
  }, [upsertRecent]);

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
    void syncTransferStatus(entry);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  // Direct delivery: handles chosen before sending, who each link reached, and the passphrase-free
  // key for links sent from this page, kept in memory so a later delivery can offer to skip it.
  const [recipients, setRecipients] = useState<string[]>([]);
  const [autoUnlock, setAutoUnlock] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [recipientState, setRecipientState] = useState<RecipientState>({ checking: false, blocked: [] });
  const [deliveryIssue, setDeliveryIssue] = useState('');
  const [outcomes, setOutcomes] = useState<Record<string, Outcome[]>>({});
  const roots = useRef(new Map<string, string>());
  const checkHandles = useCallback((handles: string[]) => checkRecipients(profile!, handles), [profile]);
  const raiseDownloads = useCallback(
    (count: number) => {
      const fit = (options?.download_choices ?? []).filter((n) => n >= count);
      setDownloadsMode('preset');
      setSettings((current) => ({ ...current, downloads: fit.length ? Math.min(...fit) : maxDownloads }));
    },
    [options, maxDownloads],
  );
  useEffect(() => {
    const toSelf = () => setRecipients((r) => (r.includes('self') ? r : [...r, 'self']));
    window.addEventListener('buraq:deliver-self', toSelf);
    return () => window.removeEventListener('buraq:deliver-self', toSelf);
  }, []);
  // People this account accepted, offered as recipients. A failure just means no suggestions.
  const approved = useQuery({
    ...approvedHandlesQuery(sender),
    enabled: !!sender && !!canDeliver && !reach.selfOnly,
    retry: false,
  });
  const approvedHandles = reach.selfOnly ? [] : !canDeliver ? null : (approved.data ?? (approved.isError ? [] : null));
  async function send() {
    if (busy || !options || !files.length || selectionTooLarge || abort.current) return;
    if (!customValid) {
      setError(
        `Custom expiry must be between ${formatDurationMinutes(minTtl)} and ${formatDurationMinutes(maxTtl)}.`,
      );
      return;
    }
    if (!downloadsValid) {
      setError(`Download limit must be between 1 and ${maxCustomDownloads.toLocaleString()}.`);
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
    uploadStartedAt.current = Date.now();
    setUploadingLimit(runSettings.downloads);
    setUploadDownloads(null);
    setProgress(0);
    setInspected(null);
    setTelemetry({ fraction: 0, transferred: 0, total: size, bytesPerSec: 0 });
    setError('');
    setClosedAt(null);
    setPhase('preparing');
  
    try {
      const started = Date.now();
      const result = await sendFiles(
        files,
        runSettings,
        options,
        checkHuman ? verify : undefined,
        ac.signal,
        (t) => {
          uploadStartedAt.current = Date.now();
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
      const expires = result.expiresUnix ? result.expiresUnix * 1000 : started + chosenTtl * 60000;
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
      recordGuideSend();
      upsertRecent(entry);
      setInspected(entry);
      setNowTick(Date.now());
      setPhase('ready');
      setSettings((s) => ({ ...s, passphrase: '' }));
    
    } catch (e) {
      setPhase('idle');
      setTicket(null);
      setInspected(null);
      setTelemetry(null);
    
      if (!ac.signal.aborted) {
        if (profile && e instanceof ApiClientError && e.status === 401) {
          onSessionExpired();
          setError('Your account session expired. Sign in again or retry as a guest.');
          return;
        }
        if (e instanceof ApiClientError && e.code === 'verification_required') setAskVerify(true);
        // The server rejected these limits: drop them, so nothing can be sent with them, and show
        // "Preparing your link settings…" until fresh ones arrive, as before.
        if (e instanceof ApiClientError && e.code === 'invalid_envelope') {
          void client.resetQueries({ queryKey: transferOptionsQuery(sender).queryKey, exact: true });
        }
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

  async function resumeUpload(cp: UploadCheckpoint, chosen: FileList | File[] | null) {
    const picked = chosen ? Array.from(chosen) : [];
    if (!picked.length || busy || abort.current) return;
    const ac = new AbortController();
    abort.current = ac;
    uploadStartedAt.current = Date.now();
    setFiles(picked);
    setTicket({ id: cp.id, url: cp.url, token: cp.token, expiresUnix: Math.floor(cp.expires / 1000) });
    setUploadingLimit(cp.maxDownloads);
    setUploadDownloads(null);
    setInspected(null);
    setProgress(0);
    setTelemetry({ fraction: 0, transferred: 0, total: cp.size, bytesPerSec: 0 });
    setError('');
    setClosedAt(null);
    setPhase('uploading');
  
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
      const expires = result.expiresUnix ? result.expiresUnix * 1000 : cp.expires;
      const entry: Recent = {
        ...result,
        name: cp.name,
        size: cp.size,
        created: cp.updatedAt,
        expires,
        maxDownloads: cp.maxDownloads,
        downloadsRemaining: cp.maxDownloads,
        downloadCount: 0,
        status: 'completed',
      };
      countSend();
      recordGuideSend();
      upsertRecent(entry);
      setResumables((prev) => prev.filter((item) => item.id !== cp.id));
      setInspected(entry);
      setNowTick(Date.now());
      setPhase('ready');
    
    } catch (e) {
      setPhase('idle');
      setTicket(null);
      setInspected(null);
      setTelemetry(null);
      setFiles([]);
    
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
    await burnOrQueueClose({ id: cp.id, url: cp.url, token: cp.token, expiresUnix: Math.floor(cp.expires / 1000) });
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
    removeRecent(entry.id);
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
    setTicket(null);
    setUploadingLimit(null);
    setUploadDownloads(null);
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
  
  }

  // Derive live Lanternwing state & right-stage telemetry for active/ready/inspected transfers.
  const viewingSaved = phase === 'ready' && !!activeEntry;
  const maxDl = activeEntry?.maxDownloads ?? downloadLimit;
  const dlRemaining =
    activeEntry?.downloadsRemaining !== undefined ? activeEntry.downloadsRemaining : maxDl;
  const downloadsExhausted = !isUnlimited(maxDl) && dlRemaining <= 0;
  const remainingMs = activeEntry ? activeEntry.expires - nowTick : null;
  const totalWindowMs =
    activeEntry && activeEntry.created
      ? Math.max(60000, activeEntry.expires - activeEntry.created)
      : Math.max(60000, effectiveTtl * 60000);
  const timeFraction =
    remainingMs !== null ? Math.min(1, Math.max(0, remainingMs / totalWindowMs)) : 1;

  const isExhausted =
    viewingSaved &&
    (downloadsExhausted ||
      (remainingMs !== null && remainingMs <= 0) ||
      (!!activeEntry?.status &&
        ['expired', 'aborted', 'deleted', 'tombstoned', 'purged'].includes(activeEntry.status)));

  let effectiveState: MeterState = phase;
  if (viewingSaved) {
    if (isExhausted) effectiveState = 'expired';
    else if (timeFraction < 0.35) effectiveState = 'expiring';
  }

  const dlSummary =
    isUnlimited(maxDl)
      ? 'No download limit'
      : dlRemaining <= 0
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
            ? downloadsExhausted
              ? 'Download limit reached'
              : 'Link expired'
            : 'Transfer active';

  const uploadDownloadsNote =
    phase === 'uploading' && ticket && uploadDownloads?.id === ticket.id
      ? downloadsUsed(uploadDownloads.count, uploadDownloads.max)
      : undefined;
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

  const displayName =
    activeEntry?.name ?? (files.length === 1 ? files[0].name : `${files.length} files`);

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
      <input
        className="visually-hidden"
        tabIndex={-1}
        ref={resumeFolderInput}
        type="file"
        multiple
        {...{ webkitdirectory: '' }}
        aria-label="Select original folder to resume upload"
        onChange={(e) => {
          const target = resumeTarget.current;
          resumeTarget.current = null;
          if (target) void resumeUpload(target, e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );
  const scene: Scene =
    busy ? 'out' : effectiveState === 'expired' ? 'closed' : phase === 'ready' ? 'arrive' : 'idle';
  const linkLocked = !!ticket && roots.current.has(ticket.id);
  const limitText = max === undefined ? undefined : humanSize(max);
  const admitsOptions = downloadOptions;
  const ready = files.length > 0;
  const deliverTo =
    recipients.length > 0 && canDeliver > 0
      ? recipients.length === 1
        ? recipients[0] === 'self' ? 'my devices' : '@' + recipients[0]
        : recipients.length + ' inboxes'
      : '';
  const blocked =
    !options || selectionTooLarge ||
    (checkHuman && !!siteKey && !verify) ||
    !customValid ||
    !downloadsValid ||
    (canDeliver > 0 && recipients.length > 0 && (recipientState.checking || recipientState.blocked.length > 0));
  const closed = effectiveState === 'expired';
  const expiryNotice =
    ready && options && customValid && !selectionTooLarge
      ? expiryWarning({
          bytes: size,
          ttlMinutes: effectiveTtl,
          knownBytesPerSec: lastUploadSpeed(),
          ttlChoices: options.ttl_choices,
          maxTtlMinutes: maxTtl,
        })
      : null;
  const liveExpiryNotice =
    phase === 'uploading' && telemetry && ticket?.expiresUnix
      ? liveExpiryWarning({
          remainingBytes: telemetry.total - telemetry.transferred,
          bytesPerSec: telemetry.bytesPerSec,
          expiresAtMs: ticket.expiresUnix * 1000,
          elapsedMs: Date.now() - uploadStartedAt.current,
        })
      : null;

  const catalog = usePlans();
  const guideState = useGuideState();
  const nearCap =
    visible &&
    phase === 'idle' &&
    ready &&
    !selectionTooLarge &&
    max !== undefined &&
    size >= max * 0.5 &&
    !drawerOpen &&
    !showFiles;
  const repeatSendDone =
    visible &&
    phase === 'ready' &&
    !closed &&
    !drawerOpen &&
    files.length > 0 &&
    guideState.sends >= 2;

  useGuideCue(visible && phase === 'uploading' && !!ticket && !drawerOpen ? liveLinkCue() : null);
  useGuideCue(
    visible && phase === 'ready' && !closed && !drawerOpen && files.length > 0 && recent.length > 0
      ? savedLinksCue('web', () => onDrawer(true))
      : null,
  );
  useGuideCue(drawerOpen && recent.length > 0 && !revoke && !qrTarget ? linksBackupCue() : null);
  useGuideCue(
    visible && phase === 'idle' && ready && canDeliver > 0 && reach.selfOnly && !drawerOpen && !showFiles
      ? deliverSelfCue(catalog?.pro?.inbox ?? 0)
      : null,
  );
  useGuideCue(
    visible && phase === 'idle' && ready && canDeliver > 1 && !reach.selfOnly && !drawerOpen && !showFiles
      ? deliverOthersCue(canDeliver)
      : null,
  );
  useGuideCue(
    visible && phase === 'idle' && !ready && !!options && profile?.tier === 'pro' && !drawerOpen
      ? proControlsCue({
          maxSizeText: humanSize(options.max_transfer_bytes),
          maxTtlText: formatDurationMinutes(options.max_ttl_minutes),
          unlimitedDownloads: isUnlimited(options.max_downloads),
        })
      : null,
  );
  useGuideCue(
    visible &&
      phase === 'idle' &&
      ready &&
      !profile &&
      !!catalog?.free &&
      guideState.sends >= 1 &&
      !drawerOpen &&
      !showFiles
      ? guestAccountCue({
          kind: 'web',
          free: catalog.free,
          onOpen: () => navigate('/account/create', { returnToSend: true }),
        })
      : null,
  );
  useGuideCue(
    profile?.tier !== 'pro' && !!catalog?.pro && (nearCap || repeatSendDone)
      ? proOverviewCue({ pro: catalog.pro, nearCap, onExplore: onSupport })
      : null,
  );

  // The ticket leaves before the flight comes in, so each state is its own element.
  function takeOff() {
    if (blocked) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      void send();
      return;
    }
    setLeaving(true);
    window.setTimeout(() => void send().finally(() => setLeaving(false)), 180);
  }

  const shareRow = (
    <div className="share" data-tour={busy && ticket ? 'live-share' : undefined}>
      <label className="visually-hidden" htmlFor="share">
        Private link
      </label>
      {ticket ? (
        <div className="share-field">
          <Link2 size={16} aria-hidden="true" />
          <input id="share" readOnly value={ticket.url} onFocus={(e) => e.target.select()} />
        </div>
      ) : (
        <span id="share" className="share-pending" role="status">
          Your link appears here in a moment
        </span>
      )}
      <button
        className="primary"
        disabled={!ticket || closed}
        onClick={() => ticket && void copy(ticket.url, true)}
      >
        {ticket && copied === ticket.url ? <Check size={17} /> : <Copy size={17} />}
        {ticket && copied === ticket.url ? 'Copied' : 'Copy link'}
      </button>
      {ticket && !closed && (
        <>
          <button
            type="button"
            className="share-mail share-qr"
            aria-label="Show a QR code for a phone"
            aria-haspopup="dialog"
            title="Show QR code"
            onClick={() =>
              setQrTarget({
                link: ticket.url,
                name: displayName,
                locked: linkLocked,
                expiresLabel: activeEntry
                  ? 'Expires ' +
                    new Date(activeEntry.expires).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: 'numeric',
                      minute: '2-digit',
                    })
                  : ticket.expiresUnix
                    ? 'Expires ' +
                      new Date(ticket.expiresUnix * 1000).toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })
                    : undefined,
              })
            }
          >
            <QrCode size={18} aria-hidden="true" />
            <span>QR</span>
          </button>
          <a className="share-mail" href={mailHref(ticket.url, linkLocked)} title={mailHint(linkLocked)}>
            <Mail size={18} aria-hidden="true" />
            <span>Email</span>
          </a>
        </>
      )}
    </div>
  );
  const deliverRow = ticket && profile && canDeliver > 0 && !closed && (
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
      selfOnly={reach.selfOnly}
      onPro={onSupport}
    />
  );

  return (
    <>
      <section className={'stage night is-send phase-' + phase} aria-labelledby="task-title">
        <Backdrop scene={scene} />
        <div className="stage-in">
          {closedAt === 'workspace' && closedMessage}
          {phase === 'idle' ? (
            <>
              <h1 id="task-title" className="stage-title">
                {ready ? <>Cleared for <em>departure.</em></> : <>Send big files, <em>privately.</em></>}
              </h1>
              {!settled ? (
                <ViewLoading label="Preparing your link settings…" compact />
              ) : !options ? (
                <div className="stage-offline" role="status">
                  <h2>{navigator.onLine === false ? 'You’re offline.' : 'Couldn’t reach Buraq.'}</h2>
                  <p>
                    {navigator.onLine === false
                      ? 'Reconnect to start a new encrypted transfer. Links saved in this browser and their QR codes are still available.'
                      : optionsError || 'Check your connection and try again.'}
                  </p>
                  <div className="stage-actions">
                    <button type="button" className="primary" onClick={() => refreshOptions()}>
                      Try again
                    </button>
                    {recent.length > 0 && (
                      <button type="button" className="plain" onClick={() => onDrawer(true)}>
                        <History size={16} aria-hidden="true" />
                        Open active transfers ({recent.length})
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {pickers}
                  <div className={'ticket' + (leaving ? ' leaving' : '')}>
                    <div className="ticket-main">
                      <p className="ticket-top">
                        <span>Buraq · Private link</span>
                        <span>End-to-end encrypted</span>
                      </p>
                      <div className="ticket-route">
                        <div className="ticket-from">
                          <small>From</small>
                          {ready ? (
                            <button
                              type="button"
                              className="ticket-files"
                              aria-expanded={showFiles}
                              aria-label={`${files.length === 1 ? files[0].name : files.length + ' files'}, ${humanSize(size)}. Show or change the files`}
                              onClick={() => setShowFiles((open) => !open)}
                            >
                              <strong>{files.length === 1 ? files[0].name : `${files.length} files`}</strong>
                              <span>{humanSize(size)}</span>
                              <ChevronDown size={18} aria-hidden="true" />
                            </button>
                          ) : (
                            <button type="button" className="ticket-drop" onClick={() => input.current?.click()}>
                              <Plus size={20} aria-hidden="true" />
                              <span>
                                Choose files
                                <span className="ticket-drop-sub">or drop them anywhere</span>
                              </span>
                            </button>
                          )}
                        </div>
                        <div className="ticket-path" aria-hidden="true">
                          <span className="ticket-dash" />
                          <Lanternwing mode="static" />
                          <span className="ticket-dash" />
                        </div>
                        <div className="ticket-to">
                          <small>To</small>
                          <strong>{deliverTo ? deliverTo : 'Anyone with the link'}</strong>
                        </div>
                      </div>
                      <div className="ticket-fields" data-tour="ticket-fields">
                        <div className="ticket-field">
                          <label htmlFor="transfer-expiry">Valid for</label>
                          {expiryMode === 'custom' ? (
                            <div className="ticket-custom">
                              <input
                                type="number"
                                min={1}
                                step={1}
                                inputMode="numeric"
                                aria-label="Custom expiry amount"
                                value={customAmount}
                                onChange={(e) => setCustomAmount(e.target.value)}
                              />
                              <Dropdown
                                label="Custom expiry unit"
                                minWidth={140}
                                value={expiryUnit}
                                options={EXPIRY_UNITS.filter(({ value }) => value !== 'days' || maxTtl >= 1440)}
                                onChange={setCustomUnit}
                              />
                              <button
                                type="button"
                                id="transfer-expiry"
                                className="icon-button"
                                aria-label="Back to the usual choices"
                                title="Back to the usual choices"
                                onClick={() => setExpiryMode('preset')}
                              >
                                <X size={16} aria-hidden="true" />
                              </button>
                            </div>
                          ) : (
                            <Dropdown
                              id="transfer-expiry"
                              label="Valid for"
                              minWidth={170}
                              value={String(presetTtl)}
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
                          )}
                        </div>
                        <div className="ticket-field">
                          <label htmlFor="transfer-download-limit">Admits</label>
                          {downloadsMode === 'custom' ? (
                            <div className="ticket-custom">
                              <input
                                type="number"
                                min={1}
                                max={maxCustomDownloads}
                                step={1}
                                inputMode="numeric"
                                aria-label="Custom download limit"
                                value={customDownloads}
                                onChange={(e) => setCustomDownloads(e.target.value)}
                              />
                              <button
                                type="button"
                                id="transfer-download-limit"
                                className="icon-button"
                                aria-label="Back to the usual choices"
                                title="Back to the usual choices"
                                onClick={() => setDownloadsMode('preset')}
                              >
                                <X size={16} aria-hidden="true" />
                              </button>
                            </div>
                          ) : (
                            <Dropdown
                              id="transfer-download-limit"
                              label="Admits"
                              minWidth={170}
                              value={String(presetDownloadLimit)}
                              options={admitsOptions}
                              onChange={(value) => {
                                if (value === 'custom') {
                                  if (!isUnlimited(presetDownloadLimit) && presetDownloadLimit > 0) {
                                    setCustomDownloads(String(presetDownloadLimit));
                                  }
                                  setDownloadsMode('custom');
                                } else {
                                  setDownloadsMode('preset');
                                  setSettings((current) => ({ ...current, downloads: Number(value) }));
                                }
                              }}
                            />
                          )}
                        </div>
                        <div className="ticket-field">
                          <label htmlFor="send-passphrase">Passphrase</label>
                          <PassphraseInput
                            id="send-passphrase"
                            autoComplete="new-password"
                            placeholder="Optional"
                            value={settings.passphrase}
                            onChange={(e) => setSettings((current) => ({ ...current, passphrase: e.target.value }))}
                          />
                        </div>
                      </div>
                      {expiryMode === 'custom' && (
                        <p className={'ticket-hint' + (!customValid ? ' invalid' : '')}>
                          {!customValid
                            ? `Choose between ${formatDurationMinutes(minTtl)} and ${formatDurationMinutes(maxTtl)}.`
                            : `Valid for ${formatDurationMinutes(computedCustomMinutes)}. Anything from ${formatDurationMinutes(minTtl)} to ${formatDurationMinutes(maxTtl)} works.`}
                        </p>
                      )}
                      {downloadsMode === 'custom' && (
                        <p className={'ticket-hint' + (!downloadsValid ? ' invalid' : '')}>
                          {!downloadsValid
                            ? `Choose between 1 and ${maxCustomDownloads.toLocaleString()} downloads.`
                            : `Admits ${downloadsLabel(parsedCustomDownloads)}. Anything from 1 to ${maxCustomDownloads.toLocaleString()} works.`}
                        </p>
                      )}
                      {expiryNotice && (
                        <p className="ticket-hint warn" role="status">
                          {expiryNotice.message}
                          {expiryNotice.suggestedMinutes && (
                            <>
                              {' '}
                              <button
                                type="button"
                                className="inline-link"
                                onClick={() => {
                                  const suggested = expiryNotice.suggestedMinutes!;
                                  if (options.ttl_choices.includes(suggested)) {
                                    setExpiryMode('preset');
                                    setSettings((current) => ({ ...current, ttl: suggested }));
                                  } else {
                                    setExpiryMode('custom');
                                    if (suggested >= 1440 && suggested % 1440 === 0) {
                                      setCustomUnit('days');
                                      setCustomAmount(String(suggested / 1440));
                                    } else if (suggested >= 60 && suggested % 60 === 0) {
                                      setCustomUnit('hours');
                                      setCustomAmount(String(suggested / 60));
                                    } else {
                                      setCustomUnit('minutes');
                                      setCustomAmount(String(suggested));
                                    }
                                  }
                                }}
                              >
                                Set to {formatMinutes(expiryNotice.suggestedMinutes)}
                              </button>
                            </>
                          )}
                        </p>
                      )}
                    </div>
                    <div className="ticket-stub">
                      <div>
                        <small>Boarding</small>
                        <p>
                          {limitText ? <>Up to {limitText}.{' '}<br /></> : null}
                          Locked on this device before it leaves.
                        </p>
                      </div>
                      <div className="ticket-code" aria-hidden="true" />
                      {ready ? (
                        <button className="primary big" onClick={takeOff} disabled={blocked}>
                          {deliverTo ? `Send to ${deliverTo}` : 'Create the link'}
                          {deliverTo ? <Send size={18} /> : <ArrowRight size={18} />}
                        </button>
                      ) : (
                        <button className="primary big" onClick={() => input.current?.click()}>
                          <Plus size={18} />
                          Choose files
                        </button>
                      )}
                    </div>
                  </div>
                  {ready && showFiles && (
                    <Selection
                      list={files}
                      onAdd={() => input.current?.click()}
                      onRemove={(gone) => setFiles(files.filter((f) => !gone.includes(f)))}
                    />
                  )}
                  {ready && canDeliver > 0 && (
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
                      selfOnly={reach.selfOnly}
                      own={profile?.username}
                      onPro={onSupport}
                    />
                  )}
                  {ready && checkHuman && <CheckHuman key={widgetNonce} action="send" onToken={setVerify} />}
                  <p className="stage-note">
                    {touch ? 'You can ' : 'Drop files anywhere on this page, paste them, or '}
                    <button type="button" className="inline-link" onClick={() => folder.current?.click()}>
                      send a whole folder
                    </button>
                    .
                    {ready && profile?.tier !== 'pro' && (
                      <>
                        {' '}
                        <button type="button" className="inline-link quiet" onClick={onSupport}>
                          Deliver to someone’s Buraq inbox with Pro
                        </button>
                      </>
                    )}
                  </p>
                  {optionsError && (
                    <p role="alert" className="error">
                      {optionsError}{' '}
                      <button type="button" className="plain" onClick={() => refreshOptions()}>Retry</button>
                    </p>
                  )}
                </>
              )}
            </>
          ) : busy ? (
            <div className="flight-panel" key="flight">
              <p className="ticket-top">
                <span>{phase === 'preparing' ? 'Sealing on this device' : 'In flight'}</span>
                <span>The link already works</span>
              </p>
              <h1 id="task-title" className="flight-title">
                <strong>{displayName}</strong> is on its <em>way.</em>
              </h1>
              <Meter
                state={effectiveState as MeterState}
                progress={progress}
                telemetry={telemetry}
                title={stageTitle}
                label="Upload progress"
                detail={stageDetail}
                note={uploadDownloadsNote}
                pulseKey={pulseKey}
              />
              {liveExpiryNotice && (
                <p className="flight-warn" role="status">
                  {liveExpiryNotice}
                </p>
              )}
              {shareRow}
              {deliveryIssue && (
                <p className="rf-note rf-note-error" role="alert">
                  {deliveryIssue}
                </p>
              )}
              {deliverRow}
              <div className="stage-actions">
                {waiting === 'Reconnecting' && (
                  <button className="primary" type="button" onClick={() => window.dispatchEvent(new Event('buraq-retry'))}>
                    Retry now
                  </button>
                )}
                <button className="plain" onClick={() => abort.current?.abort()}>
                  Cancel upload
                </button>
                <span className="stage-note">Keep this tab open until it lands.</span>
              </div>
            </div>
          ) : (
            <div className={'ticket issued' + (closed ? ' is-closed' : '')} key="issued">
              <div className="ticket-main">
                <p className="ticket-top">
                  <span>{closed ? 'Link closed' : viewingSaved && !files.length ? 'Your transfer' : 'Boarding ticket issued'}</span>
                  <span>{closed ? 'Nobody can open it now' : 'Share the link with anyone you choose'}</span>
                </p>
                <h1 id="task-title" className="ticket-title">{displayName}</h1>
                {shareRow}
                <dl className="ticket-facts">
                  <div>
                    <dt>Closes</dt>
                    <dd>
                      {closed
                        ? 'Closed'
                        : activeEntry
                          ? new Date(activeEntry.expires).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
                          : formatDurationMinutes(effectiveTtl)}
                    </dd>
                  </div>
                  <div>
                    <dt>Admits</dt>
                    <dd className={downloadsExhausted ? 'empty' : ''}>
                      {downloadsLeft(dlRemaining, maxDl)}
                    </dd>
                  </div>
                  <div>
                    <dt>Passphrase</dt>
                    <dd>{linkLocked ? 'Required' : 'None'}</dd>
                  </div>
                </dl>
                {deliveryIssue && (
                  <p className="rf-note rf-note-error" role="alert">
                    {deliveryIssue}
                  </p>
                )}
                {deliverRow}
              </div>
              <div className="ticket-stub">
                <div>
                  <small>{closed ? 'Gate closed' : 'Gate open'}</small>
                  <p className="ticket-left">{stageMetric ?? 'Active'}</p>
                </div>
                <div className="ticket-code" aria-hidden="true" />
                <div className="ticket-stub-actions">
                  <button className="primary" onClick={reset}>
                    <Plus size={17} />
                    Send something else
                  </button>
                  {viewingSaved && activeEntry && !closed && (
                    <button className="plain danger" aria-haspopup="dialog" onClick={() => askToClose(activeEntry, 'workspace')}>
                      <Link2Off size={15} aria-hidden="true" />
                      Close the link now
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          {(error || (phase === 'idle' && selectionTooLarge)) && (
            <p className="error" role="alert">
              {error || `This selection is over the ${humanSize(max ?? 0)} limit.`}
            </p>
          )}
        </div>
      </section>
      <div className="after-send night">
        {visible && phase === 'idle' && loadingResumables && !resumables.length && (
          <ViewLoading label="Checking incomplete uploads…" compact />
        )}
        {phase === 'idle' && resumables.length > 0 && (
          <div className="resumable-uploads" aria-label="Incomplete uploads">
            <strong>Incomplete upload{resumables.length === 1 ? '' : 's'}</strong>
            <ul>
              {resumables.map((cp) => (
                <li
                  key={cp.id}
                  onDragOver={(e) => {
                    if (!carriesFiles(e.dataTransfer)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'copy';
                  }}
                  onDrop={(e) => {
                    if (!carriesFiles(e.dataTransfer)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    dropped(e.dataTransfer).then(
                      (list) => {
                        if (list.length) void resumeUpload(cp, list);
                        else setError('There were no files in that selection.');
                      },
                      () => setError('Some of those files could not be read. Try choosing them instead.'),
                    );
                  }}
                >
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
                        if (cp.folder) resumeFolderInput.current?.click();
                        else resumeInput.current?.click();
                      }}
                    >
                      <Upload size={14} aria-hidden="true" />
                      {cp.folder ? 'Resume folder' : 'Resume'}
                    </button>
                    <button type="button" className="plain danger" onClick={() => void discardResumable(cp)}>
                      Close &amp; discard
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
        {viewingSaved && files.length > 0 && effectiveState !== 'expired' && profile?.tier !== 'pro' && (
          <SupportNote onExplore={onSupport} />
        )}
        {phase === 'idle' && settled && <PlanNudge profile={profile} onCompare={onCompare} />}
      </div>
      {drag && (
        <div className={'drop-veil night' + (drag === 'taken' ? ' taken' : '')} aria-hidden="true">
          <strong>{files.length ? 'Add these too.' : 'Let go to add them.'}</strong>
          <span>{max !== undefined && `Up to ${humanSize(max)}. `}Encrypted on this device before it leaves.</span>
        </div>
      )}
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
              const rowExhausted = remDl !== undefined && !isUnlimited(r.maxDownloads) && remDl <= 0;
              return (
                <li key={r.id} className={viewingThis ? 'viewing' : ''}>
                  <span className="history-name">
                    <File size={17} aria-hidden="true" />
                    <span>{r.name}</span>
                  </span>
                  <div className="history-meta">
                    {remDl !== undefined && (
                      <span className={'downloads-badge' + (rowExhausted ? ' empty' : '')}>
                        <Download size={13} aria-hidden="true" />
                        {rowExhausted ? 'Last download in progress' : downloadsLeft(remDl, r.maxDownloads)}
                      </span>
                    )}
                    {r.expires > 0 && <span className="expiry">
                      <Clock3 size={14} aria-hidden="true" />
                      Expires{' '}
                      {new Date(r.expires).toLocaleString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </span>}
                  </div>
                  <div className="history-actions">
                    <button
                      className={'plain detail-btn' + (viewingThis ? ' active' : '')}
                      disabled={busy || !r.token || !r.expires}
                      aria-label={'View details for ' + r.name}
                      onClick={() => openDetails(r)}
                    >
                      <Eye size={15} aria-hidden="true" />
                      {viewingThis ? 'Viewing' : 'Details'}
                    </button>
                    <button
                      className="plain"
                      disabled={rowExhausted}
                      aria-label={'Copy link for ' + r.name}
                      onClick={() => void copy(r.url, viewingThis)}
                    >
                      {copied === r.url ? <Check size={15} aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />}
                      {copied === r.url ? 'Copied' : 'Copy'}
                    </button>
                    <button
                      type="button"
                      className="plain"
                      disabled={rowExhausted}
                      aria-label={'QR code for ' + r.name}
                      aria-haspopup="dialog"
                      onClick={() =>
                        setQrTarget({
                          link: r.url,
                          name: r.name,
                          locked: r.locked || roots.current.has(r.id),
                          expiresLabel:
                            r.expires ? 'Expires ' +
                            new Date(r.expires).toLocaleString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            }) : undefined,
                        })
                      }
                    >
                      <QrCode size={15} aria-hidden="true" />
                      QR
                    </button>
                    <button
                      className="plain danger history-close"
                      aria-label={(r.token ? 'Close link for ' : 'Remove saved link for ') + r.name}
                      aria-haspopup={r.token ? 'dialog' : undefined}
                      onClick={() => r.token ? askToClose(r, 'history') : removeRecent(r.id)}
                    >
                      <Link2Off size={15} aria-hidden="true" />
                      {r.token ? 'Close' : 'Remove'}
                    </button>
                  </div>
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
        <LinksBackup
          hasItems={recent.length > 0}
          makeBackup={(passphrase) => seal(recent, passphrase, profile?.username ?? null)}
          restoreBackup={restoreLinks}
        />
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
      {qrTarget && (
        <QrDialog
          link={qrTarget.link}
          name={qrTarget.name}
          locked={qrTarget.locked}
          expiresLabel={qrTarget.expiresLabel}
          encode={encodeQr}
          onCopy={(url) => copy(url, ticket?.url === url)}
          onDismiss={() => setQrTarget(null)}
        />
      )}
    </>
  );
}
