// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import type { SenderStatus, Ticket, TransferProgress } from '../lib/transfers';

export interface SavedTransfer extends Ticket {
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

export type LinkStatus = Omit<SenderStatus, 'committed_segments'> | null;
export type CloseLocation = 'workspace' | 'history';

interface ActiveUpload {
  attempt: number;
  source: 'new' | 'resume';
  startedAt: number;
  maxDownloads: number;
  progress: number;
  telemetry: TransferProgress;
  waiting: string;
}

type UploadStage =
  | { phase: 'idle' }
  | ({ phase: 'preparing' } & ActiveUpload)
  | ({ phase: 'uploading'; ticket: Ticket } & ActiveUpload)
  | { phase: 'ready'; entry: SavedTransfer };

type SendState = {
  stage: UploadStage;
  files: File[];
  error: string;
  closedAt: CloseLocation | null;
};

type Begin = { attempt: number; at: number; size: number; maxDownloads: number };
type SendAction =
  | ({ type: 'start' } & Begin)
  | ({ type: 'resume'; files: File[]; ticket: Ticket } & Begin)
  | { type: 'linkIssued'; attempt: number; at: number; ticket: Ticket }
  | { type: 'progress'; attempt: number; fraction: number }
  | { type: 'telemetry'; attempt: number; stats: TransferProgress }
  | { type: 'quiet'; attempt: number }
  | { type: 'waiting'; attempt: number; label: string }
  | { type: 'complete'; attempt: number; entry: SavedTransfer }
  | { type: 'failed'; attempt: number; message: string }
  | { type: 'inspect'; entry: SavedTransfer }
  | { type: 'historyChanged'; entries: SavedTransfer[] }
  | { type: 'linkStatus'; id: string; status: LinkStatus }
  | { type: 'closeRequested' }
  | { type: 'linkClosed'; id: string; from: CloseLocation }
  | { type: 'filesSelected'; files: File[] }
  | { type: 'filesRemoved'; files: File[] }
  | { type: 'error'; message: string }
  | { type: 'reset' };

export const initialSendState: SendState = { stage: { phase: 'idle' }, files: [], error: '', closedAt: null };

export function isActiveUpload(stage: UploadStage): stage is Extract<UploadStage, { phase: 'preparing' | 'uploading' }> {
  return stage.phase === 'preparing' || stage.phase === 'uploading';
}

export function linkWasRemoved(status: NonNullable<LinkStatus>) {
  return status.status === 'deleted' || status.status === 'tombstoned' || status.status === 'purged';
}

export function mergeLinkStatus(entry: SavedTransfer, live: NonNullable<LinkStatus>): SavedTransfer {
  return {
    ...entry,
    expires: live.expires_unix ? live.expires_unix * 1000 : entry.expires,
    expiresUnix: live.expires_unix ?? entry.expiresUnix,
    maxDownloads: live.max_downloads || entry.maxDownloads,
    downloadCount: live.download_count,
    downloadsRemaining: live.downloads_remaining,
    status: live.status ?? entry.status,
  };
}

export function sendReducer(state: SendState, action: SendAction): SendState {
  const { stage } = state;
  switch (action.type) {
    case 'start':
    case 'resume': {
      if (isActiveUpload(stage)) return state;
      const run: ActiveUpload = {
        attempt: action.attempt,
        source: action.type === 'resume' ? 'resume' : 'new',
        startedAt: action.at,
        maxDownloads: action.maxDownloads,
        progress: 0,
        telemetry: { fraction: 0, transferred: 0, total: action.size, bytesPerSec: 0 },
        waiting: '',
      };
      return action.type === 'resume'
        ? { ...initialSendState, files: action.files, stage: { ...run, phase: 'uploading', ticket: action.ticket } }
        : { ...initialSendState, files: state.files, stage: { ...run, phase: 'preparing' } };
    }
    case 'linkIssued':
      if (stage.phase !== 'preparing' || stage.attempt !== action.attempt) return state;
      return { ...state, stage: { ...stage, phase: 'uploading', ticket: action.ticket, startedAt: action.at } };
    case 'progress':
      if (!isActiveUpload(stage) || stage.attempt !== action.attempt || stage.progress === action.fraction) return state;
      return { ...state, stage: { ...stage, progress: action.fraction } };
    case 'telemetry':
      if (!isActiveUpload(stage) || stage.attempt !== action.attempt) return state;
      return { ...state, stage: { ...stage, telemetry: action.stats } };
    case 'quiet':
      if (!isActiveUpload(stage) || stage.attempt !== action.attempt || !stage.telemetry.bytesPerSec) return state;
      return { ...state, stage: { ...stage, telemetry: { ...stage.telemetry, bytesPerSec: 0 } } };
    case 'waiting':
      if (!isActiveUpload(stage) || stage.attempt !== action.attempt || stage.waiting === action.label) return state;
      return { ...state, stage: { ...stage, waiting: action.label } };
    case 'complete':
      if (stage.phase !== 'uploading' || stage.attempt !== action.attempt || stage.ticket.id !== action.entry.id) return state;
      return { ...state, stage: { phase: 'ready', entry: action.entry }, error: '' };
    case 'failed':
      if (!isActiveUpload(stage) || stage.attempt !== action.attempt) return state;
      // A new send leaves the selection in place. A resume uses a separate file picker.
      return { ...initialSendState, files: stage.source === 'new' ? state.files : [], error: action.message };
    case 'inspect':
      if (isActiveUpload(stage)) return state;
      return { ...state, stage: { phase: 'ready', entry: action.entry }, error: '', closedAt: null };
    case 'historyChanged': {
      if (stage.phase !== 'ready') return state;
      const entry = action.entries.find((item) => item.id === stage.entry.id)
        ?? { ...stage.entry, status: 'deleted' };
      return { ...state, stage: { phase: 'ready', entry } };
    }
    case 'linkStatus': {
      if (stage.phase !== 'ready' || stage.entry.id !== action.id) return state;
      const live = action.status;
      const entry = live === null
        ? { ...stage.entry, status: 'expired' }
        : linkWasRemoved(live)
          ? { ...stage.entry, status: live.status ?? 'deleted' }
          : mergeLinkStatus(stage.entry, live);
      return { ...state, stage: { phase: 'ready', entry } };
    }
    case 'closeRequested':
      return state.closedAt ? { ...state, closedAt: null } : state;
    case 'linkClosed': {
      const current = stage.phase === 'ready' && stage.entry.id === action.id ? initialSendState : state;
      return { ...current, closedAt: action.from };
    }
    case 'filesSelected':
      return stage.phase === 'idle' ? { ...state, files: action.files, error: '' } : state;
    case 'filesRemoved':
      return stage.phase === 'idle' ? { ...state, files: state.files.filter((file) => !action.files.includes(file)) } : state;
    case 'error':
      return state.error === action.message ? state : { ...state, error: action.message };
    case 'reset':
      return isActiveUpload(stage) ? state : initialSendState;
  }
}
