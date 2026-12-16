// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// What the inbox screens need, whoever supplies it. The web app talks to the API through
// WebAssembly; the desktop app asks its native side, which keeps the device key out of the window.

export type Policy = 'requests' | 'approved_only' | 'self_only' | 'anyone' | 'off';
/** How far this device could open a delivery without running any passphrase work. */
export type Seal = 'ready' | 'locked' | 'elsewhere' | 'invalid';
/**
 * Whether a delivery provably came from the sender's verified device. `unconfirmed` means the
 * sender was verified on this device but this delivery was not sealed by a verified device.
 */
export type Trust = 'verified' | 'unverified' | 'unconfirmed';

export interface Arrival {
  id: string;
  transferId: string;
  sender: string;
  self: boolean;
  fromHere: boolean;
  request: boolean;
  unread: boolean;
  created: number;
  expires: number;
  downloadsLeft: number;
  maxDownloads: number;
  name: string | null;
  size: number | null;
  seal: Seal;
  link: string | null;
  trust: Trust;
}
export interface Snapshot {
  items: Arrival[];
  unread: number;
  requests: number;
  newDevices: number;
}
export interface DeviceRow {
  id: string;
  label: string;
  fingerprint: string;
  kind: string;
  created: number;
  lastSeen: number;
  unacknowledged: boolean;
  current: boolean;
}
export interface People {
  policy: Policy;
  approved: string[];
  blocked: string[];
}
export interface Check {
  handle: string;
  available: boolean;
  own: boolean;
  devices: number;
}
export interface Outcome {
  handle: string;
  status: 'delivered' | 'already_delivered' | 'unavailable';
  /** A verified recipient added devices since; only the verified ones were sealed to. */
  heldBack?: boolean;
}

export interface ContactDevice {
  id: string;
  label: string;
  kind: string;
  created: number;
}

/** A safety number to compare with someone, and what changed since they were verified. */
export interface Verification {
  handle: string;
  myHandle: string;
  accountId: string;
  own: boolean;
  /** Sixty digits; shown as twelve groups of five. */
  safetyNumber: string;
  devices: ContactDevice[];
  myDevices: number;
  /** Unix time of the last verification on this device, or null. */
  verifiedAt: number | null;
  added: number;
  removed: number;
}

export interface VerifiedContact {
  accountId: string;
  handle: string;
  devices: number;
  since: number;
}

/** Splits a safety number into the groups people read aloud. */
export const safetyGroups = (n: string) => n.match(/.{1,5}/g) ?? [];

export class InboxSetupRequired extends Error {
  constructor() { super('Enable inbox to receive deliveries on this device.'); }
}

/** What to enter where while a new device waits for approval. */
export interface SetupStep {
  code: string;
  url: string;
}

export interface InboxSource {
  /** Scopes this source's cached reads to the signed-in account. */
  account: string;
  setup?(notice: (step: SetupStep) => void): Promise<void>;
  /** Stops a setup still waiting for approval. */
  cancelSetup?(): Promise<void>;
  list(signal?: AbortSignal): Promise<Snapshot>;
  watch(changed: (unread?: number) => void): () => void;
  read(id: string): Promise<void>;
  accept(id: string): Promise<void>;
  dismiss(id: string): Promise<void>;
  block(handle: string): Promise<void>;
  unblock(handle: string): Promise<void>;
  forget(handle: string): Promise<void>;
  people(signal?: AbortSignal): Promise<People>;
  setPolicy(policy: Policy): Promise<void>;
  devices(signal?: AbortSignal): Promise<DeviceRow[]>;
  revoke(id: string): Promise<void>;
  recognize(): Promise<void>;
  /** Starts the download: a new tab on the web, the Receive pane on the desktop. */
  open(arrival: Arrival): void;
  report(arrival: Arrival): void;
  copy(text: string): Promise<void>;
  /** The safety number with a handle (or `self`). Rejects with a 404 error when not allowed. */
  verify(handle: string, signal?: AbortSignal): Promise<Verification>;
  /** Pins the devices the number was shown for. Fails if they changed meanwhile. */
  confirmVerified(verification: Verification): Promise<void>;
  unverify(accountId: string): Promise<void>;
  verified(): Promise<VerifiedContact[]>;
  visible?(on: boolean): void;
}

export const policies: { value: Policy; title: string; says: string; note?: string }[] = [
  {
    value: 'requests',
    title: 'Ask me first',
    says: 'New senders wait quietly in Requests. People you accepted land straight in your inbox.',
    note: 'Recommended',
  },
  { value: 'approved_only', title: 'Only people I accepted', says: 'Nobody new can reach you. Your own devices always can.' },
  { value: 'self_only', title: 'Only my devices', says: 'For moving files between your own computers and phones.' },
  { value: 'anyone', title: 'Any eligible sender', says: 'Every delivery lands straight in your inbox. You can still block people.' },
  { value: 'off', title: 'Nobody', says: 'New deliveries stop. What is already here stays until it ends.' },
];

export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n,
    unit = 0;
  while (value >= 999.95 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  const text = unit === 0 || value >= 99.95 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '');
  return `${text} ${units[unit]}`;
}

function span(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes <= 1 ? '1 minute' : `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return hours === 1 ? '1 hour' : `${hours} hours`;
  const days = Math.round(hours / 24);
  return days === 1 ? '1 day' : `${days} days`;
}

export function ago(unix: number, now = Date.now() / 1000): string {
  const seconds = now - unix;
  if (seconds < 50) return 'just now';
  if (seconds < 86400 * 6) return `${span(seconds)} ago`;
  return new Date(unix * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function ends(unix: number, now = Date.now() / 1000): string {
  const left = unix - now;
  if (left <= 0) return 'ended';
  if (left < 60) return 'ends in a moment';
  return `ends in ${span(left)}`;
}

/** Share of the link's life still ahead, from 0 to 1, for the thin bar under each delivery. */
export function life(arrival: Arrival, now = Date.now() / 1000): number {
  const whole = Math.max(1, arrival.expires - arrival.created);
  return Math.min(1, Math.max(0, (arrival.expires - now) / whole));
}

export const cleanHandle = (raw: string) => raw.trim().replace(/^@+/, '').toLowerCase();
export const validHandle = (handle: string) => handle === 'self' || /^[a-z0-9][a-z0-9_.-]{2,31}$/.test(handle);

/** Handles this browser or computer delivered to recently, newest first. Kept on this device only. */
const RECENT = 'buraq.recent-recipients';
export function recentRecipients(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((h): h is string => typeof h === 'string' && validHandle(h)).slice(0, 8) : [];
  } catch {
    return [];
  }
}
export function rememberRecipients(handles: string[]) {
  try {
    const next = [...new Set([...handles.filter((h) => h !== 'self'), ...recentRecipients()])].slice(0, 8);
    localStorage.setItem(RECENT, JSON.stringify(next));
  } catch {
    /* Suggestions are a convenience. */
  }
}

export const motionOk = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Who an account can deliver to: other people (Pro), or only its own devices. */
export interface Reach {
  /** Handles one send can hold, counting your own devices as one. Zero means receive only. */
  max: number;
  /** Only your own devices: someone else's handle is a reason to show Pro. */
  selfOnly: boolean;
}
export function deliveryReach(account?: { max_delivery_recipients?: number; deliver_to_self?: boolean } | null): Reach {
  const others = account?.max_delivery_recipients ?? 0;
  if (others > 0) return { max: others, selfOnly: false };
  return account?.deliver_to_self ? { max: 1, selfOnly: true } : { max: 0, selfOnly: false };
}
