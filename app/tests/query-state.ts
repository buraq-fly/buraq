// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { inboxArrivals, inboxCountKey, subscribeInbox } from '../src/inbox/queries';
import { accountQueries, createQueryClient } from '../src/lib/query';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function checkQueryState() {
  const client = createQueryClient();
  const online = onlineManager.isOnline();
  try {
    onlineManager.setOnline(false);
    let attempts = 0;
    try {
      await client.query({
        queryKey: ['local-read'],
        queryFn: async () => { attempts++; throw new Error('Native error'); },
      });
      throw new Error('A failed query did not reject.');
    } catch (error) {
      assert(error instanceof Error && error.message === 'Native error', 'Did not report the native error.');
    }
    assert(attempts === 1, 'An offline native read was paused or retried.');

    const key = [...accountQueries, 'first-account', 'private'];
    let release = () => {};
    let signal: AbortSignal | undefined;
    let reads = 0;
    const options = {
      queryKey: key,
      queryFn: async (context: { signal: AbortSignal }) => {
        reads++;
        signal = context.signal;
        await new Promise<void>((resolve) => { release = resolve; });
        return 'private response';
      },
    };
    const one = client.query(options).catch(() => undefined);
    const two = client.query(options).catch(() => undefined);
    try {
      assert(reads === 1, 'Concurrent reads did not share a request.');
      client.removeQueries({ queryKey: [...accountQueries, 'first-account'] });
      assert(signal?.aborted, 'Removing private state did not abort its HTTP request.');
    } finally {
      release();
      await Promise.all([one, two]);
    }
    assert(client.getQueryData(key) === undefined, 'A late response restored private state.');
  } finally {
    onlineManager.setOnline(online);
    client.clear();
  }
}

async function checkInboxEvent() {
  const client = createQueryClient();
  let notify: (unread?: number) => void = () => {};
  let complete = () => {};
  let reads = 0;
  const account = 'inbox-account';
  const observer = new QueryObserver(client, inboxArrivals({
    account,
    list: async () => {
      const unread = reads++;
      if (unread === 0) await new Promise<void>((resolve) => { complete = resolve; });
      return { items: [], unread, requests: 0, newDevices: 0 };
    },
  }));
  const stop = subscribeInbox(client, { account, watch: (changed) => { notify = changed; return () => {}; } });
  const unobserve = observer.subscribe(() => {});
  try {
    notify(1);
    notify(1);
    assert(reads === 1, 'An event duplicated an already running first read.');
    complete();
    await new Promise<void>((resolve, reject) => {
      const off = observer.subscribe((result) => {
        if (result.data?.unread === 1) { clearTimeout(timer); off(); resolve(); }
      });
      const timer = setTimeout(() => { off(); reject(new Error('Inbox event was lost during the first read.')); }, 2000);
    });
    assert(Number(reads) === 2, 'The event burst was not coalesced into one extra read.');
    assert(client.getQueryData(inboxCountKey(account)) === 1, 'The badge missed the native count.');
    assert(client.getQueryData(inboxCountKey('another-account')) === undefined, 'Inbox count crossed accounts.');
  } finally {
    complete();
    stop();
    unobserve();
    client.clear();
  }
}

const result = document.querySelector('#result')!;
try {
  await checkQueryState();
  await checkInboxEvent();
  result.textContent = 'PASS';
} catch (error) {
  result.textContent = `FAIL: ${String(error)}`;
}
