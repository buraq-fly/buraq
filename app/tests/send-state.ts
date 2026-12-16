// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { initialSendState, isActiveUpload, sendReducer, type SavedTransfer } from '../src/components/send-state';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const draft = new File(['draft'], 'draft.txt');
const original = new File(['original'], 'original.txt');
function saved(id: string, name = 'fixture.txt'): SavedTransfer {
  return {
    id, name, url: '/t/' + id, token: 'test-token', expires: 10_000,
    maxDownloads: 4, downloadsRemaining: 4,
  };
}

function checkNewUpload() {
  const selected = sendReducer(initialSendState, { type: 'filesSelected', files: [draft] });
  const preparing = sendReducer(selected, { type: 'start', attempt: 1, at: 100, size: draft.size, maxDownloads: 4 });
  assert(preparing.stage.phase === 'preparing' && preparing.stage.telemetry.total === draft.size, 'Starting did not initialize preparation.');
  assert(sendReducer(preparing, { type: 'start', attempt: 2, at: 101, size: 5, maxDownloads: 4 }) === preparing,
    'A second start replaced an active upload.');
  assert(sendReducer(preparing, { type: 'filesSelected', files: [original] }) === preparing,
    'A late picker result replaced the active selection.');
  assert(sendReducer(preparing, { type: 'complete', attempt: 1, entry: saved('a') }) === preparing,
    'An upload without a ticket became ready.');

  const uploading = sendReducer(preparing, { type: 'linkIssued', attempt: 1, at: 800, ticket: saved('a') });
  assert(uploading.stage.phase === 'uploading' && uploading.stage.ticket.id === 'a' && uploading.stage.startedAt === 800,
    'Issuing a link did not move the send to the live ticket.');
  const moving = sendReducer(uploading, {
    type: 'telemetry', attempt: 1, stats: { fraction: 0.5, transferred: 2, total: draft.size, bytesPerSec: 20 },
  });
  const waiting = sendReducer(moving, { type: 'waiting', attempt: 1, label: 'Reconnecting' });
  const quiet = sendReducer(waiting, { type: 'quiet', attempt: 1 });
  assert(isActiveUpload(quiet.stage) && quiet.stage.telemetry.bytesPerSec === 0
    && quiet.stage.telemetry.transferred === 2 && quiet.stage.waiting === 'Reconnecting',
  'A quiet connection lost its last progress sample or current activity.');

  const stopped = sendReducer(quiet, { type: 'failed', attempt: 1, message: 'Upload cancelled.' });
  assert(stopped.stage.phase === 'idle' && stopped.files[0] === draft && stopped.error === 'Upload cancelled.',
    'Cancelling a new send did not keep the files available for retry.');
  const restarted = sendReducer(stopped, { type: 'start', attempt: 2, at: 1000, size: draft.size, maxDownloads: 1 });
  assert(restarted.stage.phase === 'preparing' && restarted.error === '' && restarted.stage.progress === 0,
    'The new attempt inherited the previous error or progress.');
  assert(sendReducer(restarted, { type: 'progress', attempt: 1, fraction: 1 }) === restarted
    && sendReducer(restarted, { type: 'linkIssued', attempt: 1, at: 1200, ticket: saved('a') }) === restarted,
  'A late callback from the cancelled attempt changed the retry.');

  const second = sendReducer(restarted, { type: 'linkIssued', attempt: 2, at: 1300, ticket: saved('b') });
  assert(sendReducer(second, { type: 'complete', attempt: 2, entry: saved('a') }) === second,
    'A mismatched ticket completed the upload.');
  const finished = sendReducer(second, { type: 'complete', attempt: 2, entry: saved('b') });
  assert(finished.stage.phase === 'ready' && finished.stage.entry.id === 'b' && !isActiveUpload(finished.stage),
    'Finishing did not leave a ready ticket and stop the live upload.');
  assert(sendReducer(finished, { type: 'telemetry', attempt: 2, stats: quiet.stage.telemetry }) === finished,
    'Late telemetry changed a finished upload.');
}

function checkResumeAndHistory() {
  const suspended = saved('saved');
  const resume = {
    type: 'resume' as const, attempt: 11, at: 5000, size: original.size, maxDownloads: 4, files: [original], ticket: suspended,
  };
  const running = sendReducer(initialSendState, resume);
  assert(running.stage.phase === 'uploading' && running.stage.ticket.id === 'saved' && running.files[0] === original,
    'Resuming did not reopen the original ticket and selection.');
  const failed = sendReducer(running, { type: 'failed', attempt: 11, message: 'Choose the original file.' });
  assert(failed.stage.phase === 'idle' && !failed.files.length && failed.error === 'Choose the original file.',
    'A failed resume left its picker selection in the new-send draft.');
  const finished = sendReducer(running, { type: 'complete', attempt: 11, entry: suspended });
  const open = sendReducer(finished, { type: 'inspect', entry: saved('other') });
  assert(sendReducer(open, { type: 'linkStatus', id: 'saved', status: null }) === open,
    'A status response from the previous link changed the open ticket.');
  const refreshed = sendReducer(open, { type: 'linkStatus', id: 'other', status: {
    download_count: 2, downloads_remaining: 2, max_downloads: 4, expires_unix: 12,
  } });
  assert(refreshed.stage.phase === 'ready' && refreshed.stage.entry.downloadsRemaining === 2
    && refreshed.stage.entry.expires === 12_000, 'Live status did not update the open ticket.');
  const absent = sendReducer(refreshed, { type: 'historyChanged', entries: [] });
  assert(absent.stage.phase === 'ready' && absent.stage.entry.status === 'deleted',
    'Removing the link in another tab did not close its preview.');
  const closedElsewhere = sendReducer(open, { type: 'linkClosed', id: 'saved', from: 'history' });
  assert(closedElsewhere.stage.phase === 'ready' && closedElsewhere.stage.entry.id === 'other',
    'Closing another saved link cleared the open preview.');
  const closed = sendReducer(closedElsewhere, { type: 'linkClosed', id: 'other', from: 'workspace' });
  assert(closed.stage.phase === 'idle' && closed.closedAt === 'workspace' && !closed.files.length,
    'Closing the open ticket did not clear it and keep its confirmation.');
}

const result = document.querySelector('#result')!;
try {
  checkNewUpload();
  checkResumeAndHistory();
  result.textContent = 'PASS';
} catch (error) {
  result.textContent = `FAIL: ${String(error)}`;
}
