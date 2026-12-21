// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { ArrowRight, Check, Copy, Link2, Mail, Plus, QrCode, Send, Wifi, X } from 'lucide-react';
import { Backdrop, type Scene } from '../components/Backdrop';
import { Dropdown } from '../components/Dropdown';
import { Lanternwing } from '../components/Lanternwing';
import { Meter } from '../components/Meter';
import { PassphraseInput } from '../components/PassphraseInput';
import { QrDialog } from '../components/QrDialog';
import { ViewLoading } from '../components/ViewLoading';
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
  liveLinkCue,
  nearbyCodeCue,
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
  const [leaving, setLeaving] = useState(false);
  const [pulseKey, setPulseKey] = useState(0);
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
  const admitsOptions = [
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

  function takeOff() {
    if (blocked || leaving) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      void start();
      return;
    }
    setLeaving(true);
    window.setTimeout(() => void start().finally(() => setLeaving(false)), 180);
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
  const scene: Scene =
    phase.name === 'sending' ? 'out' : phase.name === 'sent' || phase.name === 'nearby' ? 'arrive' : 'idle';
  const stagePhase =
    phase.name === 'sending' ? 'uploading' : phase.name === 'sent' || phase.name === 'nearby' ? 'ready' : 'idle';
  const loadingSettings = account === undefined || (options === undefined && !optionsError);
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

  const guideState = useGuideState();
  const nearCap =
    active &&
    ready &&
    !!selection &&
    !tooBig &&
    maxBytes !== undefined &&
    selection.size >= maxBytes * 0.5;
  const repeatSendDone = active && phase.name === 'sent' && !!link && guideState.sends >= 2;

  useGuideCue(active && phase.name === 'sending' && !!link && !verify ? liveLinkCue() : null);
  useGuideCue(active && phase.name === 'sent' && !!link ? savedLinksCue('desktop', onLinks) : null);
  useGuideCue(
    active && ((phase.name === 'nearby' && !!nearby?.code) || (phase.name === 'sent' && !!nearby?.code))
      ? nearbyCodeCue()
      : null,
  );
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

  return (
    <>
      <section className={'stage night is-send phase-' + stagePhase} aria-labelledby="d-send-title">
        <Backdrop scene={scene} />
        <div className="stage-in">
          {phase.name === 'sending' && selection ? (
            <div className="flight-panel" key="flight">
              <p className="ticket-top">
                <span>{link ? 'In flight' : 'Sealing on this computer'}</span>
                <span>
                  {link
                    ? linkState === 'closed'
                      ? 'This link was closed'
                      : linkState === 'exhausted'
                        ? 'Last download in progress'
                        : link.sent.expires_unix && link.sent.expires_unix * 1000 <= sentNow
                          ? 'This link expired'
                          : 'The link already works · Needs internet'
                    : 'Preparing your link'}
                </span>
              </p>
              <h1 id="d-send-title" className="flight-title">
                <strong>{selection.name}</strong> is on its <em>way.</em>
              </h1>
              <Meter
                state={link ? 'uploading' : 'preparing'}
                progress={fraction}
                telemetry={telemetry}
                title={link ? activity : 'Encrypting your transfer'}
                label="Upload progress"
                detail={!link ? 'Sealing each piece before it leaves' : undefined}
                note={uploadDownloadsNote}
                pulseKey={pulseKey}
              />
              {liveExpiryNotice && (
                <p className="flight-warn" role="status">
                  {liveExpiryNotice}
                </p>
              )}
              {link ? (
                <>
                  {(() => {
                    const expiredNow = !!link.sent.expires_unix && link.sent.expires_unix * 1000 <= sentNow;
                    const disabled = linkState !== 'live' || expiredNow;
                    return (
                      <ShareRow
                        tourTarget="live-share"
                        link={link.link}
                        name={link.sent.name}
                        locked={link.sent.locked}
                        disabled={disabled}
                        expiresLabel={
                          link.sent.expires_unix
                            ? formatRemaining(link.sent.expires_unix * 1000 - sentNow)
                            : undefined
                        }
                        copied={link.copied}
                        onCopy={() => setPulseKey((k) => k + 1)}
                      />
                    );
                  })()}
                  {nearby && <NearbyCode state={nearby} name={selection.name} />}
                </>
              ) : (
                <div className="share">
                  <span className="share-pending" role="status">
                    Your link appears here in a moment
                  </span>
                  <button type="button" className="primary" disabled>
                    Copy link
                  </button>
                </div>
              )}
              {link && account && canDeliver > 0 && linkState === 'live' && (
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
              )}
              <div className="stage-actions">
                {activity === 'Reconnecting' && (
                  <button type="button" className="primary" onClick={() => void desktop.retryJob(phase.job)}>
                    Retry now
                  </button>
                )}
                <button type="button" className="plain" onClick={() => void desktop.cancel(phase.job)}>
                  Cancel upload
                </button>
                <span className="stage-note">
                  {queued
                    ? `${queued.length} more waiting to be chosen next.`
                    : 'Buraq keeps uploading in the background if you close this window.'}
                </span>
              </div>
            </div>
          ) : phase.name === 'sent' && selection ? (
            (() => {
              const expiredNow = !!link?.sent.expires_unix && link.sent.expires_unix * 1000 <= sentNow;
              const linkClosed = linkState === 'closed' || expiredNow;
              const linkExhausted = !linkClosed && linkState === 'exhausted';
              const shareDisabled = linkClosed || linkExhausted;
              return (
                <div className={'ticket issued' + (linkClosed ? ' is-closed' : '')} key="issued">
                  <div className="ticket-main">
                    <p className="ticket-top">
                      <span>
                        {linkClosed
                          ? 'Link closed'
                          : linkExhausted
                            ? 'Last download in progress'
                            : 'Boarding ticket issued'}
                      </span>
                      <span>
                        {linkClosed
                          ? 'Nobody can open it now'
                          : linkExhausted
                            ? 'Download limit reached for new opens'
                            : linkOffline
                              ? 'Offline · Status will refresh when online'
                              : 'Needs internet · Share with anyone you choose'}
                      </span>
                    </p>
                    <h1 id="d-send-title" className="ticket-title" data-selectable>
                      {selection.name}
                    </h1>
                    {link && (
                      <ShareRow
                        link={link.link}
                        name={selection.name}
                        locked={link.sent.locked}
                        disabled={shareDisabled}
                        expiresLabel={
                          link.sent.expires_unix
                            ? formatRemaining(link.sent.expires_unix * 1000 - sentNow)
                            : undefined
                        }
                        copied={link.copied}
                        onCopy={() => setPulseKey((k) => k + 1)}
                      />
                    )}
                    {nearby && <NearbyCode state={nearby} name={selection.name} />}
                    <dl className="ticket-facts">
                      <div>
                        <dt>Valid for</dt>
                        <dd>{link?.sent.ttl_minutes != null ? duration(link.sent.ttl_minutes) : chosenTtl ? duration(chosenTtl) : 'Active'}</dd>
                      </div>
                      <div>
                        <dt>Admits</dt>
                        <dd>
                          {linkExhausted
                            ? 'Last download in progress'
                            : link?.sent.max_downloads != null
                              ? downloadsLabel(link.sent.max_downloads)
                              : chosenDownloads
                                ? downloadsLabel(chosenDownloads)
                                : 'Active'}
                        </dd>
                      </div>
                      <div>
                        <dt>Passphrase</dt>
                        <dd>{link?.sent.locked ? 'Required' : 'None'}</dd>
                      </div>
                    </dl>
                    {link && account && canDeliver > 0 && !shareDisabled && (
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
                    )}
                  </div>
                  <div className="ticket-stub">
                    <div>
                      <small>{linkClosed ? 'Gate closed' : linkExhausted ? 'In progress' : 'Gate open'}</small>
                      <p className="ticket-left">
                        {linkClosed
                          ? 'Inactive'
                          : linkExhausted
                            ? '0 left'
                            : link?.sent.expires_unix
                              ? formatRemaining(link.sent.expires_unix * 1000 - sentNow)
                              : link?.sent.ttl_minutes != null
                                ? duration(link.sent.ttl_minutes)
                                : 'Active'}
                      </p>
                    </div>
                    <div className="ticket-code" aria-hidden="true" />
                    <div className="ticket-stub-actions">
                      <button type="button" className="primary" onClick={reset}>
                        <Plus size={17} aria-hidden="true" />
                        Send something else
                      </button>
                      <button type="button" className="plain" onClick={onLinks}>
                        <Link2 size={15} aria-hidden="true" />
                        View in Links
                      </button>
                    </div>
                  </div>
                </div>
              );
            })()
          ) : phase.name === 'nearby' && nearby ? (
            <div className="ticket issued" key="nearby">
              <div className="ticket-main">
                <p className="ticket-top">
                  <span>Nearby · Nothing uploaded</span>
                  <span>On this network only</span>
                </p>
                <h1 id="d-send-title" className="ticket-title" data-selectable>
                  {phase.selection.name}
                </h1>
                <NearbyCode state={nearby} name={phase.selection.name} only offline={phase.offline} />
                <dl className="ticket-facts">
                  <div>
                    <dt>Size</dt>
                    <dd>{size(phase.selection.size)}</dd>
                  </div>
                  <div>
                    <dt>Received</dt>
                    <dd>{nearby.received ? `${nearby.received} time${nearby.received === 1 ? '' : 's'}` : 'Not yet'}</dd>
                  </div>
                  <div>
                    <dt>Leaves</dt>
                    <dd>This network</dd>
                  </div>
                </dl>
              </div>
              <div className="ticket-stub">
                <div>
                  <small>Gate open</small>
                  <p className="ticket-left">
                    {nearby.receiving > 0
                      ? `${nearby.receiving} receiving`
                      : nearby.received > 0
                        ? `${nearby.received} received`
                        : 'Waiting'}
                  </p>
                </div>
                <div className="ticket-code" aria-hidden="true" />
                <div className="ticket-stub-actions">
                  <button type="button" className="primary" onClick={reset}>
                    {nearby.received ? <Plus size={17} aria-hidden="true" /> : <X size={17} aria-hidden="true" />}
                    {nearby.received ? 'Send something else' : 'Stop sharing'}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <h1 id="d-send-title" className="stage-title">
                {phase.name === 'scanning' ? (
                  <>
                    Looking through <em>your files…</em>
                  </>
                ) : ready ? (
                  <>
                    Cleared for <em>departure.</em>
                  </>
                ) : (
                  <>
                    Send big files, <em>privately.</em>
                  </>
                )}
              </h1>
              {loadingSettings ? (
                <ViewLoading label="Preparing your link settings…" compact />
              ) : !options ? (
                <>
                  {optionsError && <ProblemNote problem={optionsError} />}
                  <div className="nearby-offline">
                    <h2>
                      Same Wi-Fi? <em>Send nearby.</em>
                    </h2>
                    <p>
                      Someone on this network can still receive it, with six words typed into Buraq on their computer.
                      Nothing is uploaded, so it needs no internet.
                    </p>
                    {ready && selection && (
                      <p className="nearby-offline-pick" data-selectable>
                        {selection.name} · {size(selection.size)}
                      </p>
                    )}
                    <div className="stage-actions">
                      {ready ? (
                        <button type="button" className="primary" onClick={() => void sendNearby()}>
                          <Wifi size={17} aria-hidden="true" />
                          Send nearby
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="primary"
                          disabled={phase.name === 'scanning'}
                          onClick={() => void pick(false)}
                        >
                          <Plus size={17} aria-hidden="true" />
                          Choose files
                        </button>
                      )}
                      <button type="button" className="plain" onClick={() => void retryOptions()}>
                        Try the internet again
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={'ticket' + (leaving ? ' leaving' : '')}>
                    <div className="ticket-main">
                      <p className="ticket-top">
                        <span>Buraq · Private link</span>
                        <span>End-to-end encrypted</span>
                      </p>
                      <div className="ticket-route">
                        <div className="ticket-from">
                          <small>From</small>
                          {ready && selection ? (
                            <div className="d-ticket-chosen">
                              <button
                                type="button"
                                className="ticket-files"
                                onClick={() => void pick(false)}
                                title="Choose different files"
                              >
                                <strong data-selectable>{selection.name}</strong>
                                <span>
                                  {counted(selection)} · {size(selection.size)}
                                  {selection.packed ? ' · ZIP' : ''}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="icon-button d-ticket-clear"
                                aria-label="Add more files"
                                title="Add more files"
                                onClick={() => void pick(false, true)}
                              >
                                <Plus size={17} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="icon-button d-ticket-clear"
                                aria-label="Clear selection"
                                title="Choose something else"
                                onClick={reset}
                              >
                                <X size={17} aria-hidden="true" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="ticket-drop"
                              disabled={phase.name === 'scanning'}
                              onClick={() => void pick(false)}
                            >
                              <Plus size={20} aria-hidden="true" />
                              <span>
                                Choose files
                                <span className="ticket-drop-sub">or drop them anywhere here</span>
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
                          <strong>{deliverTo || 'Anyone with the link'}</strong>
                        </div>
                      </div>
                      {ready && selection && selection.paths.length > 1 && (
                        <ul className="d-chosen-items" aria-label="Selected items">
                          {selection.paths.slice(0, 6).map((path) => {
                            const label = pathName(path);
                            return (
                              <li key={path} className="d-chosen-chip" title={path}>
                                <span>{label}</span>
                                <button
                                  type="button"
                                  aria-label={`Remove ${label}`}
                                  onClick={() => removePath(path)}
                                >
                                  <X size={12} aria-hidden="true" />
                                </button>
                              </li>
                            );
                          })}
                          {selection.paths.length > 6 && (
                            <li className="d-chosen-more">+{selection.paths.length - 6} more</li>
                          )}
                        </ul>
                      )}
                      <div className="ticket-fields" data-tour="ticket-fields">
                        <div className="ticket-field">
                          <label htmlFor="d-transfer-expiry">Valid for</label>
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
                                id="d-transfer-expiry"
                                className="icon-button"
                                aria-label="Back to the usual choices"
                                title="Back to the usual choices"
                                onClick={() => setExpiryMode('preset')}
                              >
                                <X size={16} aria-hidden="true" />
                              </button>
                            </div>
                          ) : (
                            presetTtl !== undefined && (
                              <Dropdown
                                id="d-transfer-expiry"
                                label="Valid for"
                                minWidth={170}
                                value={String(presetTtl)}
                                options={expiryOptions}
                                onChange={(value) => {
                                  if (value === 'custom') {
                                    setExpiryMode('custom');
                                  } else {
                                    setExpiryMode('preset');
                                    setTtl(Number(value));
                                  }
                                }}
                              />
                            )
                          )}
                        </div>
                        <div className="ticket-field">
                          <label htmlFor="d-transfer-downloads">Admits</label>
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
                                id="d-transfer-downloads"
                                className="icon-button"
                                aria-label="Back to the usual choices"
                                title="Back to the usual choices"
                                onClick={() => setDownloadsMode('preset')}
                              >
                                <X size={16} aria-hidden="true" />
                              </button>
                            </div>
                          ) : (
                            presetDownloads !== undefined && (
                              <Dropdown
                                id="d-transfer-downloads"
                                label="Admits"
                                minWidth={170}
                                value={String(presetDownloads)}
                                options={admitsOptions}
                                onChange={(value) => {
                                  if (value === 'custom') {
                                    if (!isUnlimited(presetDownloads) && presetDownloads > 0) {
                                      setCustomDownloads(String(presetDownloads));
                                    }
                                    setDownloadsMode('custom');
                                  } else {
                                    setDownloadsMode('preset');
                                    setDownloads(Number(value));
                                  }
                                }}
                              />
                            )
                          )}
                        </div>
                        <div className="ticket-field">
                          <label htmlFor="d-send-passphrase">Passphrase</label>
                          <PassphraseInput
                            id="d-send-passphrase"
                            autoComplete="new-password"
                            placeholder="Optional"
                            value={passphrase}
                            onChange={(e) => setPassphrase(e.target.value)}
                          />
                        </div>
                      </div>
                      {expiryMode === 'custom' && (
                        <p className={'ticket-hint' + (!customValid ? ' invalid' : '')}>
                          {!customValid
                            ? `Choose between ${duration(minTtl)} and ${duration(maxTtl)}.`
                            : `Valid for ${duration(computedCustomMinutes)}. Anything from ${duration(minTtl)} to ${duration(maxTtl)} works.`}
                        </p>
                      )}
                      {downloadsMode === 'custom' && (
                        <p className={'ticket-hint' + (!downloadsValid ? ' invalid' : '')}>
                          {!downloadsValid
                            ? `Choose between 1 and ${maxCustomDownloads.toLocaleString()} downloads.`
                            : `Admits ${downloadsLabel(parsedCustomDownloads)}. Anything from 1 to ${maxCustomDownloads.toLocaleString()} works.`}
                        </p>
                      )}
                      {expiryNotice && options && (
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
                                    setTtl(suggested);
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
                          {maxBytes !== undefined ? (
                            <>
                              Up to {size(maxBytes)}. <br />
                            </>
                          ) : null}
                          Locked on this computer before it leaves.
                        </p>
                      </div>
                      <div className="ticket-code" aria-hidden="true" />
                      {ready ? (
                        <button type="button" className="primary big" disabled={blocked} onClick={takeOff}>
                          {phase.name === 'failed'
                            ? 'Try again'
                            : deliverTo
                              ? `Send to ${deliverTo}`
                              : 'Create the link'}
                          {deliverTo ? <Send size={18} aria-hidden="true" /> : <ArrowRight size={18} aria-hidden="true" />}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="primary big"
                          disabled={phase.name === 'scanning'}
                          onClick={() => void pick(false)}
                        >
                          <Plus size={18} aria-hidden="true" />
                          Choose files
                        </button>
                      )}
                    </div>
                  </div>
                  {ready && canDeliver > 0 && (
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
                  <p className="stage-note">
                    Drop files or folders here, right-click them in your file manager for Send with Buraq, or{' '}
                    <button
                      type="button"
                      className="inline-link"
                      disabled={phase.name === 'scanning'}
                      onClick={() => void pick(true, ready)}
                    >
                      {ready ? 'add a folder' : 'send a whole folder'}
                    </button>
                    .
                    {!account && (
                      <>
                        {' '}
                        Sending as a guest.{' '}
                        <button type="button" className="inline-link" onClick={onAccount}>
                          Sign in
                        </button>
                        {plans?.free ? ` for links that last up to ${duration(plans.free.days * 1440)}.` : ' to use your account.'}
                      </>
                    )}
                    {ready && !tooBig && (
                      <>
                        {' '}
                        <button type="button" className="inline-link quiet" onClick={() => void sendNearby()}>
                          Same Wi-Fi? Send nearby without uploading
                        </button>
                        .
                      </>
                    )}
                    {ready && account && account.tier !== 'pro' && proUrl && (
                      <>
                        {' '}
                        <button type="button" className="inline-link quiet" onClick={() => void desktop.openUrl(proUrl)}>
                          Deliver to someone’s Buraq inbox with Pro
                        </button>
                      </>
                    )}
                  </p>
                  {scanProblem && <ProblemNote problem={scanProblem} />}
                  {tooBig && (
                    <ProblemNote
                      problem={{
                        message: `This selection is larger than your ${size(maxBytes ?? 0)} limit.`,
                        hint: 'Choose fewer files, or send it nearby: on the same network there’s no size limit.',
                        cancelled: false,
                        passphrase: false,
                        missing: false,
                      }}
                    />
                  )}
                  {tooBig && ready && (
                    <div className="stage-actions">
                      <button type="button" className="primary" onClick={() => void sendNearby()}>
                        <Wifi size={17} aria-hidden="true" />
                        Send nearby instead
                      </button>
                    </div>
                  )}
                  {phase.name === 'failed' && <ProblemNote problem={phase.problem} />}
                </>
              )}
            </>
          )}
        </div>
      </section>

      {over && (
        <div className="drop-veil night" aria-hidden="true">
          <strong>
            {phase.name === 'sending' || phase.name === 'nearby'
              ? 'These go next.'
              : ready
                ? 'Replace with these.'
                : 'Let go to send.'}
          </strong>
          <span>
            {maxBytes !== undefined && `Up to ${size(maxBytes)}. `}Encrypted on this computer before it leaves.
          </span>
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

function ShareRow({
  tourTarget,
  link,
  name,
  locked,
  disabled,
  expiresLabel,
  copied,
  onCopy,
}: {
  tourTarget?: string;
  link: string;
  name?: string;
  locked: boolean;
  disabled?: boolean;
  expiresLabel?: string;
  copied: boolean;
  onCopy?: () => void;
}) {
  const [justCopied, setJustCopied] = useState(copied);
  const [showQr, setShowQr] = useState(false);
  useEffect(() => {
    if (!justCopied) return;
    const timer = setTimeout(() => setJustCopied(false), 2600);
    return () => clearTimeout(timer);
  }, [justCopied]);
  useEffect(() => {
    if (disabled) setShowQr(false);
  }, [disabled, link]);
  return (
    <>
      <div className="share" data-tour={tourTarget}>
        <div className="share-field">
          <Link2 size={16} aria-hidden="true" />
          <input readOnly value={link} aria-label="Private link" onFocus={(event) => event.target.select()} />
        </div>
        <button
          type="button"
          className="primary"
          disabled={disabled}
          onClick={() => {
            onCopy?.();
            void desktop.copy(link).then(() => setJustCopied(true));
          }}
        >
          {justCopied ? <Check size={17} aria-hidden="true" /> : <Copy size={17} aria-hidden="true" />}
          {justCopied ? 'Copied' : 'Copy link'}
        </button>
        <button
          type="button"
          className="d-share-qr"
          disabled={disabled}
          aria-label="Show a QR code for a phone (needs internet)"
          aria-haspopup="dialog"
          title="Show link QR code (needs internet)"
          onClick={() => setShowQr(true)}
        >
          <QrCode size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="d-share-qr"
          disabled={disabled}
          aria-label="Email the link"
          title={mailHint(locked)}
          onClick={() => void desktop.openMail(mailHref(link, locked))}
        >
          <Mail size={18} aria-hidden="true" />
        </button>
      </div>
      {showQr && !disabled && (
        <QrDialog
          kind="link"
          link={link}
          name={name}
          locked={locked}
          expiresLabel={expiresLabel}
          encode={desktop.qr}
          onCopy={async (value) => {
            onCopy?.();
            await desktop.copy(value);
            setJustCopied(true);
          }}
          onSavePng={desktop.saveQrPng}
          onDismiss={() => setShowQr(false)}
        />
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
