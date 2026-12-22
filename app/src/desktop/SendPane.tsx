// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { Check, Copy, File as FileIcon, Link2, Plus, Wifi, X } from 'lucide-react';
import { QrDialog } from '../components/QrDialog';
import type { Scene } from '../fold/director';
import { Fold } from '../fold/Fold';
import { BigLink, LinkActions, SaveCode, useLinkCode, WholeLink } from '../fold/Links';
import { piecesOf, Progress } from '../fold/Progress';
import { asCustom, RouteChoice, Terms, UNIT_MINUTES, type CustomUnit, type Route } from '../fold/Terms';
import { DeliverLink } from '../inbox/Receipt';
import { RecipientField, type RecipientState } from '../inbox/RecipientField';
import { deliveryReach, rememberRecipients, type Outcome } from '../inbox/model';
import { accountQueries } from '../lib/query';
import { inboxPeople } from '../inbox/queries';
import { desktopInboxPeople } from './inbox-source';
import { usePlans } from '../lib/plans';
import {
  counted,
  desktop,
  duration,
  on,
  problem,
  size,
  type Account,
  type JobEvent,
  type Problem,
  type Selection,
  type Sent,
} from './api';
import { downloadsLabel, downloadsUsed, isUnlimited, UNLIMITED_DOWNLOADS } from '../lib/downloads';
import { expiryWarning, formatMinutes, liveExpiryWarning } from '../lib/expiry';
import { mailHint, mailHref } from '../lib/mail';
import { recordGuideSend } from '../lib/guide';
import { useGuideCue, useGuideState } from '../components/Guide';
import {
  deliverOthersCue,
  deliverSelfCue,
  guestAccountCue,
  proControlsCue,
  proOverviewCue,
  savedLinksCue,
} from '../components/guide-cues';
import { NearbyCode, type NearbyState } from './Nearby';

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
  | { name: 'nearby'; selection: Selection; job: number; offline: boolean }
  | { name: 'failed'; selection: Selection; problem: Problem };

interface Verify {
  code: string;
  url: string;
}

/** Launches this close together came from one multi-file right-click. */
const GATHER_MS = 2500;

const uploadSpeed = queryOptions({ queryKey: ['desktop', 'upload-speed'], queryFn: desktop.uploadSpeed });
const desktopLinkStatus = (id: string | undefined) => queryOptions({
  queryKey: ['desktop', 'link-status', id],
  queryFn: () => id ? desktop.linkDownloads(id) : null,
  gcTime: 0,
});

export function SendPane({
  active,
  account,
  incoming,
  proUrl,
  onAccount,
  onLinks,
}: {
  active: boolean;
  account: Account | null | undefined;
  incoming: Incoming | null;
  proUrl?: string;
  onAccount: () => void;
  onLinks: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });
  const plans = usePlans();
  const [scanProblem, setScanProblem] = useState<Problem | null>(null);
  const [over, setOver] = useState(false);
  const [ttl, setTtl] = useState<number>();
  const [expiryMode, setExpiryMode] = useState<'preset' | 'custom'>('preset');
  const [customAmount, setCustomAmount] = useState('30');
  const [customUnit, setCustomUnit] = useState<CustomUnit>('minutes');
  const [downloads, setDownloads] = useState<number>();
  const [downloadsMode, setDownloadsMode] = useState<'preset' | 'custom'>('preset');
  const [customDownloads, setCustomDownloads] = useState('10');
  const client = useQueryClient();
  const signedIn = !!account;
  const sender = account?.username;
  const { data: options, error: optionIssue, refetch: retryOptions } = useQuery({
    queryKey: [...accountQueries, sender, 'transfer-options', account?.tier, account?.is_new],
    queryFn: () => desktop.transferOptions(signedIn),
    enabled: account !== undefined,
    staleTime: 30_000,
    refetchOnReconnect: 'always',
    refetchOnWindowFocus: true,
  });
  const optionsError = optionIssue ? problem(optionIssue) : undefined;
  const reach = deliveryReach(account);
  const canDeliver = reach.max;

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
  const people = useQuery({
    ...inboxPeople(sender, desktopInboxPeople),
    enabled: !!sender && !!canDeliver && !reach.selfOnly,
  });
  const approvedHandles = reach.selfOnly ? [] : people.data?.approved ?? (people.isError ? [] : null);

  const [ticket, setLink] = useState<{ link: string; copied: boolean; sent: Sent } | null>(null);
  // The ticket's nearby code, and who is receiving it on this network.
  const [nearby, setNearby] = useState<NearbyState | null>(null);
  const monitoredId = phase.name === 'sending' || phase.name === 'sent' ? ticket?.sent.id : undefined;
  const [pollingId, setPollingId] = useState<string>();
  useEffect(() => {
    if (!monitoredId) return;
    const first = window.setTimeout(() => setPollingId(monitoredId), 3000);
    return () => window.clearTimeout(first);
  }, [monitoredId]);

  const statusOptions = desktopLinkStatus(monitoredId);
  const status = useQuery({
    ...statusOptions,
    enabled: (query) => !!monitoredId && monitoredId === pollingId && query.state.data !== null,
    refetchInterval: 8000,
    refetchIntervalInBackground: true,
  });
  const linkState = status.data === null ? 'closed' : status.data?.exhausted ? 'exhausted' : 'live';
  const linkOffline = status.isError;
  const uploadDownloads = status.data && !isUnlimited(status.data.max_downloads)
    ? { id: monitoredId, count: status.data.downloads, max: status.data.max_downloads } : null;
  const expires = status.data?.expires_unix;
  const link = ticket && expires ? { ...ticket, sent: { ...ticket.sent, expires_unix: expires } } : ticket;

  const refetchStatus = status.refetch;
  useEffect(() => {
    if (!monitoredId || linkState === 'closed') return;
    const closedSub = on.linkClosed((id) => {
      if (id !== monitoredId) return;
      const key = desktopLinkStatus(id).queryKey;
      void client.cancelQueries({ queryKey: key }, { silent: true });
      client.setQueryData(key, null);
    });
    const focus = () => { void refetchStatus({ cancelRefetch: false }); };
    window.addEventListener('focus', focus);
    return () => {
      window.removeEventListener('focus', focus);
      void closedSub.then((stop) => stop()).catch(() => {});
    };
  }, [client, monitoredId, refetchStatus, linkState]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [activity, setActivity] = useState('Uploading');
  const [now, setNow] = useState(0);
  const [verify, setVerify] = useState<Verify | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [queued, setQueued] = useState<string[] | null>(null);
  const [allPaths, setAllPaths] = useState(false);
  const [picked, setPicked] = useState<Route>('link');
  const [linkCopied, setLinkCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const fold = useRef<Fold>(null);
  const [resting, setResting] = useState<Scene>();
  const { data: knownSpeed = null } = useQuery(uploadSpeed);
  const uploadStartedAt = useRef(0);

  useEffect(() => {
    if (phase.name !== 'sending') return;
    const tick = setInterval(() => setNow(performance.now()), 500);
    return () => clearInterval(tick);
  }, [phase.name]);

  useEffect(() => {
    if (!codeCopied) return;
    const timer = setTimeout(() => setCodeCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [codeCopied]);

  const lastArrival = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const samples = useRef<[number, number][]>([]);
  const jobRef = useRef<number | null>(null);
  /** Events that beat the job number back from Rust, replayed once it is known. */
  const early = useRef<JobEvent[]>([]);
  const handle = useRef<(event: JobEvent) => void>(() => {});

  const maxBytes = options?.max_transfer_bytes ?? account?.quota?.max_transfer_bytes;
  const minTtl = options?.min_ttl_minutes ?? 0;
  const maxTtl = options?.max_ttl_minutes ?? 0;
  const presetTtl = options
    ? Math.max(minTtl, Math.min(ttl ?? options.default_ttl_minutes, maxTtl))
    : undefined;
  const parsedCustomNum = Number(customAmount);
  const expiryUnit = customUnit === 'days' && maxTtl < 1440 ? 'hours' : customUnit;
  const computedCustomMinutes =
    Number.isFinite(parsedCustomNum) && parsedCustomNum > 0
      ? Math.round(parsedCustomNum * UNIT_MINUTES[expiryUnit])
      : 0;
  const customValid =
    expiryMode !== 'custom' || (computedCustomMinutes >= minTtl && computedCustomMinutes <= maxTtl);
  const chosenTtl = expiryMode === 'custom' ? computedCustomMinutes : presetTtl;
  const maxDownloads = options?.max_downloads ?? 0;
  const maxCustomDownloads = isUnlimited(maxDownloads) ? UNLIMITED_DOWNLOADS - 1 : maxDownloads;
  const presetDownloads = options
    ? Math.min(downloads ?? options.default_downloads, options.max_downloads)
    : undefined;
  const parsedCustomDownloads = /^\d+$/.test(customDownloads.trim()) ? Number(customDownloads.trim()) : 0;
  const downloadsValid =
    downloadsMode !== 'custom' ||
    (parsedCustomDownloads >= 1 && parsedCustomDownloads <= maxCustomDownloads);
  const chosenDownloads = downloadsMode === 'custom' ? parsedCustomDownloads : presetDownloads;
  const ttlChoices =
    options && presetTtl !== undefined
      ? [...new Set([...options.ttl_choices, presetTtl])].sort((a, b) => a - b)
      : [];
  const expiryOptions = [
    ...ttlChoices.map((minutes) => ({ value: String(minutes), label: duration(minutes) })),
    { value: 'custom', label: 'Custom…' },
  ];
  const downloadChoices =
    options && presetDownloads !== undefined
      ? [...new Set([...options.download_choices, presetDownloads])].sort((a, b) => a - b)
      : [];
  const downloadOptions = [
    ...downloadChoices.map((count) => ({ value: String(count), label: downloadsLabel(count) })),
    { value: 'custom', label: 'Custom…' },
  ];

  const choose = useCallback(async (paths: string[]) => {
    setScanProblem(null);
    // A finished ticket gives way to the new files, and stops serving on the network.
    if (phaseRef.current.name === 'sent' && jobRef.current !== null) {
      void desktop.nearbyStop(jobRef.current);
      jobRef.current = null;
    }
    setNearby(null);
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
    if (current.name === 'sending' || current.name === 'nearby') {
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
        const busy = phaseRef.current.name === 'sending' || phaseRef.current.name === 'nearby';
        const paths = event.payload.paths;
        if (!paths.length) return;
        // Files dropped during a send wait their turn, like the ones sent from a right-click.
        if (busy) setQueued((waiting) => [...(waiting ?? []), ...paths]);
        else void choose(paths);
      }
    });
    return () => void off.then((stop) => stop());
  }, [choose]);

  // What the running send reports.
  handle.current = (event: JobEvent) => {
    switch (event.type) {
      case 'link':
        uploadStartedAt.current = Date.now();
        setSentNow(Date.now());
        setLink({ link: event.link, copied: event.copied, sent: event.sent });
        setDelivered(event.sent.delivered ?? []);
        if (event.sent.delivered?.length) rememberRecipients(event.sent.delivered.map((d) => d.handle));
        break;
      case 'verify':
        setCodeCopied(false);
        setVerify({ code: event.code, url: event.url });
        break;
      case 'verified':
        setVerify(null);
        break;
      case 'activity':
        if (event.label === 'Reconnecting') samples.current = [];
        setActivity(event.label);
        break;
      case 'progress': {
        const t = performance.now();
        const prev = samples.current[samples.current.length - 1];
        if (prev && event.done < prev[1]) {
          samples.current = [[t, event.done]];
        } else {
          samples.current = [...samples.current.filter(([at]) => t - at < 4000), [t, event.done]];
        }
        setProgress({ done: event.done, total: event.total });
        break;
      }
      case 'done':
        setVerify(null);
        recordGuideSend();
        void client.invalidateQueries({ queryKey: uploadSpeed.queryKey });
        setPhase((current) =>
          current.name === 'sending' ? { name: 'sent', selection: current.selection } : current,
        );
        break;
      case 'nearby':
        if (event.stopped) {
          setNearby(null);
          setPhase((current) =>
            current.name === 'nearby' ? { name: 'chosen', selection: current.selection } : current,
          );
        } else {
          setNearby({
            job: event.job,
            code: event.code,
            receiving: event.receiving,
            received: event.received,
            stopped: false,
          });
        }
        break;
      case 'failed':
        setVerify(null);
        setNearby(null);
        setPhase((current) => {
          if (current.name === 'nearby') return { name: 'failed', selection: current.selection, problem: event.problem };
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
    if (queued && phase.name !== 'sending' && phase.name !== 'nearby' && phase.name !== 'scanning') {
      const paths = queued;
      setQueued(null);
      void choose(paths);
    }
  }, [queued, phase.name, choose]);

  // The phase changes only once the app has answered, so a second click must not start another send.
  const starting = useRef(false);
  async function start() {
    if (starting.current) return;
    if (options === undefined || (phase.name !== 'chosen' && phase.name !== 'failed')) return;
    if (!customValid) return;
    const selection = phase.selection;
    starting.current = true;
    setLink(null);
    setNearby(null);
    setProgress({ done: 0, total: selection.size });
    setActivity('Uploading');
    samples.current = [];
    jobRef.current = null;
    early.current = [];
    try {
      const job = await desktop.send(selection.id, {
        ttlMinutes: chosenTtl,
        maxDownloads: chosenDownloads,
        passphrase: passphrase || undefined,
        guest: !signedIn,
        recipients: canDeliver > 0 ? recipients : [],
        includePassphrase: !!passphrase && includePassphrase && recipients.length > 0,
      });
      jobRef.current = job;
      setPhase({ name: 'sending', selection, job });
      const caught = early.current.filter((event) => event.job === job);
      early.current = [];
      for (const event of caught) handle.current(event);
    } catch (error) {
      setPhase({ name: 'failed', selection, problem: problem(error) });
    } finally {
      starting.current = false;
    }
  }

  /** Sends by code alone: nothing is uploaded, so it needs no internet and has no size limit. */
  async function sendNearby() {
    if (starting.current || (phase.name !== 'chosen' && phase.name !== 'failed')) return;
    const selection = phase.selection;
    starting.current = true;
    jobRef.current = null;
    early.current = [];
    try {
      const job = await desktop.nearbySend(selection.id);
      jobRef.current = job;
      setNearby({ job, code: null, receiving: 0, received: 0, stopped: false });
      setPhase({ name: 'nearby', selection, job, offline: !options });
      const caught = early.current.filter((event) => event.job === job);
      early.current = [];
      for (const event of caught) handle.current(event);
    } catch (error) {
      setPhase({ name: 'failed', selection, problem: problem(error) });
    } finally {
      starting.current = false;
    }
  }

  function reset() {
    // Closing the ticket stops serving it on the network.
    if (jobRef.current !== null) void desktop.nearbyStop(jobRef.current);
    setNearby(null);
    jobRef.current = null;
    early.current = [];
    setLink(null);
    setPassphrase('');
    setRecipients([]);
    setIncludePassphrase(false);
    setDelivered([]);
    setScanProblem(null);
    setPhase({ name: 'idle' });
  }

  const [sentNow, setSentNow] = useState(() => Date.now());
  const hasLiveLink = !!link && (phase.name === 'sending' || phase.name === 'sent');
  useEffect(() => {
    if (!hasLiveLink) return;
    const refreshNow = () => setSentNow(Date.now());
    refreshNow();
    const tick = setInterval(refreshNow, 10_000);
    window.addEventListener('focus', refreshNow);
    return () => {
      clearInterval(tick);
      window.removeEventListener('focus', refreshNow);
    };
  }, [hasLiveLink, link?.sent.id]);

  async function pick(folder: boolean, append = false) {
    setScanProblem(null);
    const current = phaseRef.current;
    const existing =
      append && (current.name === 'chosen' || current.name === 'failed') ? current.selection.paths : undefined;
    try {
      const next = await desktop.pick(folder, existing);
      if (next) setPhase({ name: 'chosen', selection: next });
    } catch (error) {
      setScanProblem(problem(error));
    }
  }

  function removePath(target: string) {
    const current = phaseRef.current;
    if (current.name !== 'chosen' && current.name !== 'failed') return;
    const remaining = current.selection.paths.filter((p) => p !== target);
    if (!remaining.length) {
      reset();
      return;
    }
    void choose(remaining);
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

  const selection =
    phase.name === 'chosen' ||
    phase.name === 'sending' ||
    phase.name === 'sent' ||
    phase.name === 'nearby' ||
    phase.name === 'failed'
      ? phase.selection
      : null;
  const ready = !!selection && (phase.name === 'chosen' || phase.name === 'failed');
  const tooBig = !!selection && maxBytes !== undefined && selection.size > maxBytes;
  const deliverTo =
    recipients.length > 0 && canDeliver > 0
      ? recipients.length === 1
        ? recipients[0] === 'self'
          ? 'my devices'
          : '@' + recipients[0]
        : recipients.length + ' inboxes'
      : '';
  const blocked =
    !options ||
    !ready ||
    tooBig ||
    !customValid ||
    !downloadsValid ||
    (canDeliver > 0 && recipients.length > 0 && (recipientState.checking || recipientState.blocked.length > 0));

  const uploadDownloadsNote =
    phase.name === 'sending' && link && uploadDownloads?.id === link.sent.id
      ? downloadsUsed(uploadDownloads.count, uploadDownloads.max)
      : undefined;
  const expiryNotice =
    ready && selection && options && chosenTtl !== undefined && customValid && !tooBig
      ? expiryWarning({
          bytes: selection.size,
          ttlMinutes: chosenTtl,
          knownBytesPerSec: knownSpeed,
          ttlChoices: options.ttl_choices,
          maxTtlMinutes: maxTtl,
        })
      : null;
  const telemetry =
    progress.total > 0
      ? { fraction, transferred: progress.done, total: progress.total, bytesPerSec: speed }
      : null;
  const uploadExpiresMs =
    link?.sent.expires_unix
      ? link.sent.expires_unix * 1000
      : link?.sent.ttl_minutes && uploadStartedAt.current
        ? uploadStartedAt.current + link.sent.ttl_minutes * 60000
        : null;
  const liveExpiryNotice =
    phase.name === 'sending' && link && telemetry && uploadExpiresMs
      ? liveExpiryWarning({
          remainingBytes: telemetry.total - telemetry.transferred,
          bytesPerSec: telemetry.bytesPerSec,
          expiresAtMs: uploadExpiresMs,
          elapsedMs: Date.now() - uploadStartedAt.current,
        })
      : null;

  // Without a connection, or past the size limit, nearby is the way that works, so it comes chosen.
  const offline = !options && !!optionsError;
  const route: Route = offline || tooBig ? 'nearby' : picked;
  const loadingSettings = account === undefined || (options === undefined && !optionsError);
  const sending = phase.name === 'sending';
  const sent = phase.name === 'sent';
  const scene: Scene = sending ? 'air' : sent && link ? 'link' : phase.name === 'nearby' ? 'sealed' : ready ? 'sheet' : 'card';
  const expiredNow = !!link?.sent.expires_unix && link.sent.expires_unix * 1000 <= sentNow;
  const linkClosed = linkState === 'closed' || expiredNow;
  const shareOff = linkClosed || linkState === 'exhausted';
  const left = link?.sent.expires_unix ? formatRemaining(link.sent.expires_unix * 1000 - sentNow) : undefined;
  const code = useLinkCode({
    url: link?.link,
    name: link?.sent.name ?? selection?.name ?? '',
    encode: desktop.qr,
    save: desktop.saveQrPng,
    fold,
    off: !sent || shareOff,
  });
  const copiedByApp = !!link?.copied;
  useEffect(() => setLinkCopied(copiedByApp), [link?.link, copiedByApp]);
  useEffect(() => {
    if (!linkCopied) return;
    const timer = window.setTimeout(() => setLinkCopied(false), 2600);
    return () => window.clearTimeout(timer);
  }, [linkCopied]);
  useEffect(() => {
    if (!sending || shareOff) setShowQr(false);
  }, [sending, shareOff]);
  const copyLink = () => link && void desktop.copy(link.link).then(() => setLinkCopied(true));

  const guideState = useGuideState();
  const nearCap =
    active &&
    sent &&
    resting === 'link' &&
    !!selection &&
    !tooBig &&
    maxBytes !== undefined &&
    selection.size >= maxBytes * 0.5;
  const repeatSendDone = active && phase.name === 'sent' && !!link && guideState.sends >= 2;

  useGuideCue(active && phase.name === 'sent' && !!link && resting === 'link' ? savedLinksCue('desktop', onLinks) : null);
  useGuideCue(active && ready && canDeliver > 0 && reach.selfOnly ? deliverSelfCue(plans?.pro?.inbox ?? 0) : null);
  useGuideCue(active && ready && canDeliver > 1 && !reach.selfOnly ? deliverOthersCue(canDeliver) : null);
  useGuideCue(
    active && phase.name === 'idle' && !!options && account?.tier === 'pro'
      ? proControlsCue({
          maxSizeText: size(options.max_transfer_bytes),
          maxTtlText: duration(options.max_ttl_minutes),
          unlimitedDownloads: isUnlimited(options.max_downloads),
        })
      : null,
  );
  useGuideCue(
    active && ready && account === null && !!plans?.free && guideState.sends >= 1
      ? guestAccountCue({ kind: 'desktop', free: plans.free, onOpen: onAccount })
      : null,
  );
  useGuideCue(
    account !== undefined && account?.tier !== 'pro' && !!plans?.pro && !!proUrl && (nearCap || repeatSendDone)
      ? proOverviewCue({ pro: plans.pro, nearCap, onExplore: () => void desktop.openUrl(proUrl) })
      : null,
  );

  const deliverRow = link && account && canDeliver > 0 && !shareOff && (
    <DeliverLink
      key={account.username + ':' + link.sent.id}
      account={account.username}
      maxRecipients={canDeliver}
      check={checkHandles}
      deliver={(handles) => desktop.inboxDeliver(link.link, handles)}
      canSkipPassphrase={false}
      locked={link.sent.locked}
      downloads={link.sent.max_downloads ?? 0}
      suggestions={approvedHandles}
      own={account.username}
      delivered={delivered}
      selfOnly={reach.selfOnly}
      onPro={proUrl ? () => void desktop.openUrl(proUrl) : undefined}
    />
  );
  const share = (more: ReactNode) => (
    <LinkActions
      url={link?.link}
      copied={linkCopied}
      disabled={shareOff}
      onCopy={copyLink}
      codeShown={sent ? code.shown : undefined}
      onCode={() => (sent ? void code.toggle() : setShowQr(true))}
      email={{
        href: '',
        hint: mailHint(!!link?.sent.locked),
        open: () => link && void desktop.openMail(mailHref(link.link, link.sent.locked)),
      }}
    >
      {more}
    </LinkActions>
  );
  const terms = [
    linkState === 'exhausted'
      ? 'its last download is under way'
      : downloadsLabel(link?.sent.max_downloads ?? chosenDownloads ?? 0).toLowerCase(),
    link?.sent.locked ? 'passphrase needed' : 'no passphrase',
  ];

  const desk =
    scene === 'card' ? (
      <button
        type="button"
        className="fold-card"
        data-paper="card"
        disabled={phase.name === 'scanning'}
        onClick={() => void pick(false)}
      >
        <strong id="d-send-title" className="card-title" role="heading" aria-level={1}>
          {phase.name === 'scanning' ? 'Looking through your files…' : 'Put files in here'}
        </strong>
        <span>{phase.name === 'scanning' ? 'This takes a moment for big folders.' : 'Choose them, or drop them anywhere.'}</span>
      </button>
    ) : scene === 'sheet' && selection ? (
      <div className="fold-sheet" data-paper="sheet">
        <div className="sheet-head">
          <div>
            <h1 id="d-send-title" data-selectable>{selection.name}</h1>
            <p>
              {size(selection.size)}, {counted(selection)}
              {selection.packed ? ' sent as one ZIP' : ''}
            </p>
          </div>
          <div className="sheet-tools">
            <button type="button" className="plain" onClick={() => void pick(false, true)}>
              <Plus size={16} aria-hidden="true" />
              Add more
            </button>
            <button type="button" className="icon-button" aria-label="Clear the paper" title="Clear the paper" onClick={reset}>
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
        {selection.paths.length > 1 && (
          <div className="selection">
            <ul className="file-list" aria-label="Selected items">
              {(allPaths ? selection.paths : selection.paths.slice(0, 5)).map((path) => {
                const label = pathName(path);
                return (
                  <li key={path} title={path}>
                    <div className="file-row">
                      <FileIcon size={16} aria-hidden="true" />
                      <span>{label}</span>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={`Remove ${label}`}
                        onClick={() => removePath(path)}
                      >
                        <X size={16} aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {selection.paths.length > 5 && (
              <button type="button" className="plain" aria-expanded={allPaths} onClick={() => setAllPaths((all) => !all)}>
                {allPaths ? 'Show fewer' : `Show ${selection.paths.length - 5} more`}
              </button>
            )}
          </div>
        )}
        <RouteChoice value={route} onChange={setPicked} linkOff={offline ? 'No internet right now' : tooBig ? 'Too big for a link' : undefined} />
        {route === 'nearby' ? (
          <div className="nearby-pitch">
            <p>
              <strong>Six words instead of a link.</strong> The files go straight to a phone or computer on the same
              Wi-Fi or hotspot, encrypted the whole way.
            </p>
            <p>Nothing is uploaded, so it works with the internet cut off, and there’s no size limit.</p>
          </div>
        ) : options ? (
          <>
            <Terms
              id="d-"
              duration={duration}
              expiry={{
                mode: expiryMode,
                onMode: setExpiryMode,
                preset: presetTtl,
                onPreset: setTtl,
                choices: expiryOptions,
                amount: customAmount,
                onAmount: setCustomAmount,
                unit: expiryUnit,
                onUnit: setCustomUnit,
                minutes: computedCustomMinutes,
                valid: customValid,
                min: minTtl,
                max: maxTtl,
              }}
              downloads={{
                mode: downloadsMode,
                onMode: setDownloadsMode,
                preset: presetDownloads,
                onPreset: setDownloads,
                choices: downloadOptions,
                count: customDownloads,
                onCount: setCustomDownloads,
                parsed: parsedCustomDownloads,
                valid: downloadsValid,
                max: maxCustomDownloads,
                unlimited: isUnlimited,
                label: downloadsLabel,
              }}
              passphrase={passphrase}
              onPassphrase={setPassphrase}
            >
              {expiryNotice && (
                <p className="term-hint warn" role="status">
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
                            setTtl(suggested);
                          } else {
                            const [amount, unit] = asCustom(suggested);
                            setExpiryMode('custom');
                            setCustomAmount(amount);
                            setCustomUnit(unit);
                          }
                        }}
                      >
                        Set to {formatMinutes(expiryNotice.suggestedMinutes)}
                      </button>
                    </>
                  )}
                </p>
              )}
            </Terms>
            {canDeliver > 0 && (
              <RecipientField
                key={sender}
                account={sender}
                maxRecipients={canDeliver}
                value={recipients}
                onChange={setRecipients}
                check={checkHandles}
                suggestions={approvedHandles}
                downloads={chosenDownloads ?? 0}
                onRaise={(count) => {
                  setDownloadsMode('preset');
                  setDownloads(downloadChoices.find((n) => n >= count) ?? options.max_downloads);
                }}
                passphrase={!!passphrase}
                autoUnlock={includePassphrase}
                onAutoUnlock={setIncludePassphrase}
                onState={setRecipientState}
                selfOnly={reach.selfOnly}
                own={account?.username}
                onPro={proUrl ? () => void desktop.openUrl(proUrl) : undefined}
              />
            )}
          </>
        ) : (
          <p className="term-hint" role="status">Preparing your link settings…</p>
        )}
      </div>
    ) : scene === 'link' && link ? (
      <BigLink url={link.link} ended={linkClosed} code={code} onCopy={copyLink} />
    ) : null;

  return (
    <>
      <Fold
        ref={fold}
        scene={scene}
        className={scene === 'sealed' ? 'is-nearby' : undefined}
        pieces={piecesOf(fraction)}
        raised={over && scene === 'card'}
        labelledBy="d-send-title"
        onRest={setResting}
        desk={desk}
      >
        {scene === 'card' && (
          <>
            {scanProblem && <ProblemNote problem={scanProblem} />}
            <p className="fold-say">
              {maxBytes !== undefined && `Up to ${size(maxBytes)} by link. `}Any size to someone nearby, even with no internet.
            </p>
            <p className="fold-note">
              You can also right-click files and choose Send with Buraq, or{' '}
              <button
                type="button"
                className="inline-link"
                disabled={phase.name === 'scanning'}
                onClick={() => void pick(true)}
              >
                send a whole folder
              </button>
              .
              {account === null && (
                <>
                  {' '}
                  <button type="button" className="inline-link" onClick={onAccount}>
                    Sign in
                  </button>
                  {plans?.free ? ` for links that last up to ${duration(plans.free.days * 1440)}.` : ' to use your account.'}
                </>
              )}
            </p>
            {offline && (
              <p className="fold-warn" role="status">
                {optionsError?.message} Sending nearby still works.{' '}
                <button type="button" className="inline-link" onClick={() => void retryOptions()}>
                  Try the internet again
                </button>
              </p>
            )}
          </>
        )}

        {scene === 'sheet' && (
          <>
            {scanProblem && <ProblemNote problem={scanProblem} />}
            {phase.name === 'failed' && <ProblemNote problem={phase.problem} />}
            {tooBig && (
              <p className="fold-warn" role="status">
                This is over your {size(maxBytes ?? 0)} limit for links. Nearby has no size limit, or remove some files.
              </p>
            )}
            {offline && (
              <p className="fold-warn" role="status">
                {optionsError?.message}{' '}
                <button type="button" className="inline-link" onClick={() => void retryOptions()}>
                  Try the internet again
                </button>
              </p>
            )}
            <div className="fold-acts">
              {route === 'nearby' ? (
                <button type="button" className="primary big" onClick={() => void sendNearby()}>
                  <Wifi size={18} aria-hidden="true" />
                  <span key="nearby" className="swap">Send nearby</span>
                </button>
              ) : (
                <button type="button" className="primary big" disabled={blocked || loadingSettings} onClick={() => void start()}>
                  <span key={deliverTo + phase.name} className="swap">
                    {phase.name === 'failed'
                      ? 'Try again'
                      : deliverTo
                        ? `Fold and send to ${deliverTo}`
                        : `Fold and send ${size(selection?.size ?? 0)}`}
                  </span>
                </button>
              )}
            </div>
            <p className="fold-note">
              {route === 'link' && 'Only someone with the link can unfold it. '}
              <button type="button" className="inline-link quiet" onClick={() => void pick(true, true)}>
                Add a whole folder
              </button>
              {route === 'link' && account && account.tier !== 'pro' && proUrl && (
                <>
                  {', or '}
                  <button type="button" className="inline-link quiet" onClick={() => void desktop.openUrl(proUrl)}>
                    deliver to someone’s Buraq inbox with Pro
                  </button>
                </>
              )}
              .
            </p>
          </>
        )}

        {phase.name === 'sending' && (
          <>
            <h1 id="d-send-title" className="fold-name" data-selectable>{phase.selection.name}</h1>
            <Progress
              fraction={fraction}
              telemetry={telemetry}
              title={
                !link
                  ? 'Encrypting your transfer'
                  : linkState === 'closed'
                    ? 'This link was closed'
                    : expiredNow
                      ? 'This link expired'
                      : linkState === 'exhausted'
                        ? 'Last download in progress'
                        : activity
              }
              label="Upload progress"
              note={uploadDownloadsNote}
            />
            {liveExpiryNotice && (
              <p className="fold-warn" role="status">
                {liveExpiryNotice}
              </p>
            )}
            {activity === 'Reconnecting' && (
              <button type="button" className="primary" onClick={() => void desktop.retryJob(phase.job)}>
                Retry now
              </button>
            )}
            {share(
              <button type="button" className="alt" onClick={() => void desktop.cancel(phase.job)}>
                Cancel upload
              </button>,
            )}
            <p className="fold-note" role="status">
              {link ? 'The link already works. ' : 'Your link appears here in a moment. '}
              {queued
                ? `${queued.length} more waiting to be chosen next.`
                : 'Buraq keeps uploading in the background if you close this window.'}
            </p>
            {link && <WholeLink url={link.link} />}
            {nearby && <NearbyCode state={nearby} name={phase.selection.name} />}
            {deliverRow}
          </>
        )}

        {phase.name === 'sent' && (
          <>
            <h1 id="d-send-title" className="fold-name" data-selectable>{phase.selection.name}</h1>
            <p className="fold-say">
              {linkClosed
                ? 'This link is closed. Nobody can open it now.'
                : [left ?? (chosenTtl ? `Open for ${duration(chosenTtl)}` : 'Open'), ...terms].join(', ') + '.'}
              {!linkClosed && linkOffline && ' You’re offline, so this may be out of date.'}
            </p>
            {share(
              <>
                <SaveCode code={code} />
                <button type="button" className="alt" onClick={reset}>
                  <Plus size={17} aria-hidden="true" />
                  Send something else
                </button>
              </>,
            )}
            {code.error && <p className="error" role="alert">{code.error}</p>}
            {link && !linkClosed && <WholeLink url={link.link} />}
            {nearby && <NearbyCode state={nearby} name={phase.selection.name} />}
            {deliverRow}
            <button type="button" className="plain" onClick={onLinks}>
              <Link2 size={15} aria-hidden="true" />
              View in Links
            </button>
          </>
        )}

        {phase.name === 'nearby' && nearby && (
          <>
            <NearbyCode state={nearby} name={phase.selection.name} only offline={phase.offline} />
            <h1 id="d-send-title" className="fold-name" data-selectable>
              {phase.selection.name}, {size(phase.selection.size)}
            </h1>
            <button type="button" className={nearby.received ? 'primary big' : 'alt'} onClick={reset}>
              {nearby.received ? <Plus size={17} aria-hidden="true" /> : <X size={17} aria-hidden="true" />}
              {nearby.received ? 'Send something else' : 'Stop sharing'}
            </button>
            {queued && <p className="fold-note" role="status">{queued.length} more waiting to be chosen next.</p>}
          </>
        )}
      </Fold>

      {showQr && link && !shareOff && (
        <QrDialog
          kind="link"
          link={link.link}
          name={link.sent.name}
          locked={link.sent.locked}
          expiresLabel={left}
          encode={desktop.qr}
          onCopy={async (value) => {
            await desktop.copy(value);
            setLinkCopied(true);
          }}
          onSavePng={desktop.saveQrPng}
          onDismiss={() => setShowQr(false)}
        />
      )}

      {over && (
        <div className="drop-veil" aria-hidden="true">
          <strong>
            {phase.name === 'sending' || phase.name === 'nearby'
              ? 'These go next.'
              : ready
                ? 'Replace with these.'
                : 'Let go to add them.'}
          </strong>
        </div>
      )}

      {verify && phase.name === 'sending' && (
        <div className="d-modal-backdrop">
          <section className="d-modal" role="dialog" aria-modal="true" aria-labelledby="verify-title">
            <h2 id="verify-title">One quick check</h2>
            <p>
              Guest uploads need a quick person check in your browser. Enter this code on the page that opened to
              start the upload:
            </p>
            <div className="d-code-row">
              <p className="d-code" data-selectable>
                {verify.code}
              </p>
              <button
                type="button"
                className="d-secondary"
                onClick={() => void desktop.copy(verify.code).then(() => setCodeCopied(true))}
              >
                {codeCopied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                {codeCopied ? 'Copied' : 'Copy code'}
              </button>
            </div>
            <div className="d-actions">
              <button type="button" className="d-secondary" onClick={() => void desktop.openUrl(verify.url)}>
                Open the browser again
              </button>
              <button type="button" className="d-text-button" onClick={() => void desktop.cancel(phase.job)}>
                Cancel
              </button>
            </div>
            <p className="d-fine">
              With a free account, guest checks aren’t needed.{' '}
              <button
                type="button"
                className="d-text-button"
                onClick={() => {
                  void desktop.cancel(phase.job);
                  onAccount();
                }}
              >
                Sign in
              </button>
            </p>
          </section>
        </div>
      )}
    </>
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

function pathName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'Expired';
  const totalMin = Math.ceil(ms / 60_000);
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
