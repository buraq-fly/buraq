// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { TransferOptions } from '../lib/api';
import type { PlanCatalog } from '../lib/plans';
// The desktop window's line to Rust. Every command and event is typed here, in one place.
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface Problem {
  message: string;
  hint?: string | null;
  cancelled: boolean;
  passphrase: boolean;
  missing: boolean;
}

/** Rust replies with a Problem on failure; this makes every failure one. */
export function problem(error: unknown): Problem {
  if (error && typeof error === 'object' && 'message' in error) return error as Problem;
  return { message: String(error), hint: null, cancelled: false, passphrase: false, missing: false };
}

export interface Selection {
  id: number;
  name: string;
  files: number;
  folders: number;
  size: number;
  packed: boolean;
  paths: string[];
}

export interface AvailableUpdate {
  version: string;
  notes: string[];
}

export interface Sent {
  id: string;
  name: string;
  size: number;
  ttl_minutes: number | null;
  max_downloads: number | null;
  expires_unix?: number | null;
  locked: boolean;
  /** Who an inbox delivery reached, when recipients were chosen. */
  delivered?: { handle: string; status: 'delivered' | 'already_delivered' | 'unavailable' }[];
}

export interface SendChoice {
  ttlMinutes?: number;
  maxDownloads?: number;
  passphrase?: string;
  guest?: boolean;
  recipients?: string[];
  includePassphrase?: boolean;
}

export interface LinkRow {
  id: string;
  name: string;
  size: number;
  created: number;
  expires: number;
  state: 'active' | 'uploading' | 'failed' | 'unknown' | 'recovered' | 'recovered_managed' | 'closing' | 'exhausted';
  downloads: number | null;
  maxDownloads: number | null;
  exhausted?: boolean;
  link: string | null;
  note: string | null;
  locked?: boolean;
  resumable?: boolean;
}

export interface LinkList {
  rows: LinkRow[];
  protected: boolean;
  locked: boolean;
  storageIssue: string | null;
}

export interface FileDetails {
  name: string;
  size: number;
  archive: boolean;
}

export interface FoundLink {
  id: number;
  locked: boolean;
  live: boolean;
  file: FileDetails | null;
}

export interface Quota {
  max_transfer_bytes: number;
  max_ttl_minutes: number;
  max_downloads: number;
  daily_bytes: number;
  live_bytes: number;
}

export interface UnseenGift {
  id: number;
  period: string;
  from_handle: string | null;
  note: string;
  starts_at: string;
  ends_at: string;
}

export interface Account {
  username: string;
  tier: string;
  pro_until?: string | null;
  unseen_gift?: UnseenGift | null;
  is_new?: boolean;
  max_delivery_recipients?: number;
  deliver_to_self?: boolean;
  remaining_daily_bytes: number | null;
  remaining_live_bytes: number | null;
  quota: Quota | null;
}

export interface Integration {
  switchable: boolean;
  enabled: boolean;
  places: string[];
  note: string | null;
  upgrade: boolean;
}

export interface AutostartSetting {
  enabled: boolean;
  available: boolean;
  place: string;
  note: string | null;
}

export interface NearbySetting {
  enabled: boolean;
  /** On a network now. */
  available: boolean;
}

/** A sender found for a nearby code, waiting for the person to save. */
export interface NearbyFound {
  id: number;
  name: string;
  size: number;
  archive: boolean;
  files: number;
}

export { looksLikeCode } from '../lib/nearby';

export type Arrival = { kind: 'send'; paths: string[] } | { kind: 'receive'; link: string };

export type JobEvent =
  | { type: 'link'; job: number; link: string; sent: Sent; copied: boolean }
  | { type: 'verify'; job: number; code: string; url: string; deviceUrl: string }
  | { type: 'verified'; job: number }
  | { type: 'activity'; job: number; label: string }
  | { type: 'senderEdge'; job: number; done: number; total: number; ready?: number; nextLeft?: number | null; bytesPerSec?: number }
  | { type: 'progress'; job: number; done: number; total: number }
  | { type: 'done'; job: number; path: string | null }
  | { type: 'failed'; job: number; problem: Problem }
  | { type: 'nearby'; job: number; code: string | null; receiving: number; received: number; stopped?: boolean };

export type AccountEvent =
  | { type: 'code'; code: string; url: string; deviceUrl: string; expiresIn: number }
  | { type: 'signedIn'; account: Account }
  | { type: 'failed'; problem: Problem };

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw problem(error);
  }
}

export interface InboxRow {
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
  locked: boolean;
  elsewhere: boolean;
  invalid: boolean;
  link: string | null;
  senderTrust?: 'verified' | 'unverified' | 'unconfirmed';
}
interface NativeContactDevice {
  device_id: string;
  public_key: string;
  label: string;
  client_kind: string;
  created_unix: number;
}
export interface NativeVerification {
  handle: string;
  my_handle: string;
  account_id: string;
  own: boolean;
  safety_number: string;
  devices: NativeContactDevice[];
  my_devices: NativeContactDevice[];
  pinned: { verified_unix: number } | null;
  added: string[];
  removed: string[];
}
export interface NativeInbox {
  items: InboxRow[];
  unread: number;
  requests: number;
  newDevices: number;
}
export interface NativeDevice {
  device_id: string;
  label: string;
  fingerprint: string;
  client_kind: string;
  created_unix: number;
  last_seen_unix: number;
  unacknowledged: boolean;
}
export const desktop = {
  inboxDeliver: async (link: string, recipients: string[], includeNewDevices = false) => {
    const reply = await call<{ results: { handle: string; status: 'delivered' | 'already_delivered' | 'unavailable' }[]; heldBack: string[] }>(
      'inbox_deliver',
      { link, recipients, includeNewDevices },
    );
    return reply.results.map((r) => (reply.heldBack.includes(r.handle) ? { ...r, heldBack: true } : r));
  },
  verifyPrepare: (handle: string) => call<NativeVerification>('verify_prepare', { handle }),
  verifyConfirm: (handle: string, safetyNumber: string) => call<unknown>('verify_confirm', { handle, safetyNumber }),
  verifyForget: (accountId: string) => call<boolean>('verify_forget', { accountId }),
  verifyList: () => call<Record<string, { handle: string; keys: string[]; verified_unix: number }>>('verify_list'),
  inboxCheck: (handles: string[]) =>
    call<{ handle: string; available: boolean; own: boolean; devices: number }[]>('inbox_check', { handles }),
  inboxList: () => call<NativeInbox | { setupRequired: true }>('inbox_list'),
  inboxEnroll: () => call<void>('inbox_enroll'),
  inboxCancelEnroll: () => call<void>('inbox_cancel_enroll'),
  inboxRead:(id:string)=>call<void>('inbox_read',{id}),
  inboxAccept:(id:string)=>call<void>('inbox_accept',{id}),
  inboxDismiss:(id:string)=>call<void>('inbox_dismiss',{id}),
  inboxBlock:(handle:string)=>call<void>('inbox_block',{handle}),
  inboxRemoveApproved:(handle:string)=>call<void>('inbox_remove_approved',{handle}),
  inboxUnblock:(handle:string)=>call<void>('inbox_unblock',{handle}),
  inboxPolicy:(policy:string)=>call<void>('inbox_set_policy',{policy}),
  inboxSettings:()=>call<{policy:string;approved:{handle:string}[];blocked:{handle:string}[]}>('inbox_settings'),
  inboxDevices: () => call<{ devices: NativeDevice[]; current: string | null }>('inbox_devices'),
  inboxRevoke:(id:string)=>call<void>('inbox_revoke_device',{id}),
  inboxAck:()=>call<void>('inbox_ack_devices'),
  inboxVisible:(visible:boolean)=>call<void>('inbox_visible',{visible}),
  pending: () => call<Arrival[]>('pending'),
  scan: (paths: string[]) => call<Selection>('scan', { paths }),
  pick: (folder: boolean, existing?: string[]) =>
    call<Selection | null>('pick', existing?.length ? { folder, existing } : { folder }),
  send: (selection: number, choice: SendChoice) => call<number>('send', { selection, choice }),
  cancel: (job: number) => call<void>('cancel', { job }),
  retryJob: (job: number) => call<void>('retry_job', { job }),
  resumeUpload: (id: string) => call<number>('resume_upload', { id }),
  links: () => call<LinkList>('links'),
  exportLinksBackup: (passphrase: string) => call<number[]>('export_links_backup', { passphrase }),
  importLinksBackup: (bytes: number[], passphrase: string) =>
    call<('restored' | 'existing' | 'invalid' | 'ended')[]>('import_links_backup', { bytes, passphrase }),
  linkDownloads: (id: string) =>
    call<{ downloads: number; max_downloads: number; exhausted: boolean; expires_unix?: number | null } | null>(
      'link_downloads',
      { id },
    ),
  unlockSavedLinks: (passphrase: string) => call<void>('unlock_saved_links', { passphrase }),
  hideSavedLinks: () => call<void>('hide_saved_links'),
  setSavedLinksPassphrase: (current: string | null, passphrase: string | null) =>
    call<void>('set_saved_links_passphrase', { current, passphrase }),
  linkCount: () => call<number>('link_count'),
  closeLink: (id: string) => call<void>('close_link', { id }),
  copy: (text: string) => call<void>('copy', { text }),
  clipboardLink: () => call<string | null>('clipboard_link'),
  find: (link: string) => call<FoundLink>('find', { link }),
  unlock: (id: number, passphrase: string) => call<FileDetails>('unlock', { id, passphrase }),
  receive: (id: number, folder: string) => call<number>('receive', { id, folder }),
  downloadsFolder: () => call<string | null>('downloads_folder'),
  chooseFolder: () => call<string | null>('choose_folder'),
  reveal: (path: string) => call<void>('reveal', { path }),
  openUrl: (url: string) => call<void>('open_url', { url }),
  openMail: (href: string) => call<void>('open_mail', { href }),
  checkUpdate: () => call<AvailableUpdate | null>('check_update'),
  installUpdate: () => call<void>('install_update'),
  qr: (text: string) => call<{ size: number; path: string }>('qr', { text }),
  saveQrPng: (name: string, png: Uint8Array) =>
    call<boolean>('save_qr_png', { name, png: Array.from(png) }),
  account: () => call<Account | null>('account'),
  acknowledgeGift: (giftId: number) => call<void>('acknowledge_gift', { giftId }),
  transferOptions: (signedIn: boolean) => call<TransferOptions | null>('transfer_options', { signedIn }),
  uploadSpeed: () => call<number | null>('upload_speed'),
  plans: () => call<PlanCatalog | null>('plans'),
  /** `create`: the person has no account yet, so the browser starts on making one. */
  signIn: (create = false) => call<void>('sign_in', { create }),
  cancelSignIn: () => call<void>('cancel_sign_in'),
  signOut: () => call<void>('sign_out'),
  autostartSetting: () => call<AutostartSetting>('autostart_setting'),
  setAutostart: (enabled: boolean) => call<AutostartSetting>('set_autostart', { enabled }),
  nearbySetting: () => call<NearbySetting>('nearby_setting'),
  setNearby: (enabled: boolean) => call<NearbySetting>('set_nearby', { enabled }),
  nearbyStop: (job: number) => call<void>('nearby_stop', { job }),
  nearbySend: (selection: number) => call<number>('nearby_send', { selection }),
  nearbyFind: (code: string) => call<NearbyFound>('nearby_find', { code }),
  nearbyCancelFind: () => call<void>('nearby_cancel_find'),
  nearbyDecline: (id: number) => call<void>('nearby_decline', { id }),
  nearbyReceive: (id: number, folder: string) => call<number>('nearby_receive', { id, folder }),
  integration: () => call<Integration>('integration'),
  setIntegration: (enabled: boolean) => call<Integration>('set_integration', { enabled }),
  addExtension: () => call<Integration>('add_extension'),
};

export const on = {
  inboxApproval: (handler: (data: { code: string; deviceUrl: string }) => void) =>
    listen<{ code: string; deviceUrl: string }>('inbox-approval', (event) => handler(event.payload)),
  inboxChanged:(handler:(count:number)=>void):Promise<UnlistenFn>=>listen<number>('inbox-changed',e=>handler(e.payload)),
  linksChanged: (handler: () => void): Promise<UnlistenFn> => listen('links-changed', () => handler()),
  linkClosed: (handler: (id: string) => void): Promise<UnlistenFn> =>
    listen<string>('link-closed', (event) => handler(event.payload)),
  job: (handler: (event: JobEvent) => void): Promise<UnlistenFn> =>
    listen<JobEvent>('job', (event) => handler(event.payload)),
  account: (handler: (event: AccountEvent) => void): Promise<UnlistenFn> =>
    listen<AccountEvent>('account', (event) => handler(event.payload)),
  arrived: (handler: () => void): Promise<UnlistenFn> => listen('arrived', () => handler()),
  setup: (handler: (step: 'files' | 'files-done' | 'files-skipped') => void): Promise<UnlistenFn> =>
    listen<'files' | 'files-done' | 'files-skipped'>('setup', (event) => handler(event.payload)),
  update: (handler: (found: AvailableUpdate | null) => void): Promise<UnlistenFn> =>
    listen<AvailableUpdate | null>('update', (event) => handler(event.payload)),
  updateProgress: (handler: (done: number, total: number) => void): Promise<UnlistenFn> =>
    listen<[number, number]>('update-progress', (event) => handler(...event.payload)),
  navigate: (handler: (to: string) => void): Promise<UnlistenFn> =>
    listen<string>('navigate', (event) => handler(event.payload)),
};

/** Sizes as people read them: 1 decimal under 10, none above. */
export function size(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  // 999.6 rounds to 1000, so it moves up a unit too.
  while (value >= (unit ? 999.5 : 1000) && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  if (unit === 0) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  if (minutes < 1440) {
    const hours = Math.round(minutes / 60);
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  const days = Math.round(minutes / 1440);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/** "3 min left", from bytes still to go and a recent speed. */
export function remaining(bytesLeft: number, bytesPerSecond: number): string | null {
  if (bytesPerSecond <= 0 || bytesLeft <= 0) return null;
  const seconds = bytesLeft / bytesPerSecond;
  if (seconds < 45) return 'Less than a minute left';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `About ${minutes} min left`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `About ${hours} h${rest ? ` ${rest} min` : ''} left`;
}

export function counted(selection: Pick<Selection, 'files' | 'folders'>): string {
  const files = `${selection.files.toLocaleString()} file${selection.files === 1 ? '' : 's'}`;
  if (!selection.folders) return files;
  return `${files} in ${selection.folders.toLocaleString()} folder${selection.folders === 1 ? '' : 's'}`;
}
