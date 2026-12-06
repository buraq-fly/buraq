// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// A stand-in for Tauri's IPC bridge, so the desktop window can be previewed in a browser.
(() => {
  const scenario = new URL(location.href).searchParams.get('s') || 'idle';
  const callbacks = {};
  let next = 1;
  const selection =
    scenario === 'multi-chosen'
      ? {
          id: 7,
          name: '3 items',
          files: 216,
          folders: 1,
          size: 8_420_000_000,
          packed: true,
          paths: ['/home/me/Wedding photos', '/home/me/Contract.pdf', '/home/me/Notes.txt'],
        }
      : { id: 7, name: 'Wedding photos', files: 214, folders: 3, size: 8_400_000_000, packed: true, paths: ['/home/me/Wedding photos'] };
  let protectedLinks = scenario === 'links-locked';
  let unlockedLinks = false;
  const replies = {
    pending: () => (['chosen', 'multi-chosen', 'free-chosen', 'sending', 'pro', 'nearby-offline', 'nearby-big'].includes(scenario) ? [{ kind: 'send', paths: selection.paths }] : []),
    scan: (args) => (args?.paths?.length ? { ...selection, paths: args.paths, name: args.paths.length === 1 ? args.paths[0].split('/').pop() : `${args.paths.length} items` } : selection),
    pick: (args) => {
      const paths = [...(args?.existing || []), '/home/me/Extra.pdf'];
      return { ...selection, paths, name: paths.length === 1 ? 'Extra.pdf' : `${paths.length} items` };
    },
    send: () => 42,
    retry_job: () => null,
    resume_upload: () => 43,
    link_count: () => 3,
    links: () => ({ protected: protectedLinks, locked: protectedLinks && !unlockedLinks, storageIssue: null, rows: [
      { id: 'a', name: 'Quarterly report.pdf', size: 2_400_000, created: 3, expires: Date.now() / 1000 + 20 * 3600, state: 'active', downloads: 2, maxDownloads: 5, link: protectedLinks && !unlockedLinks ? null : 'http://s.buraq.localhost/t/x#y', note: null, locked: true, resumable: false },
      { id: 'b', name: 'Holiday video.mov', size: 1_900_000_000, created: 2, expires: Date.now() / 1000 + 4 * 86400, state: 'active', downloads: 0, maxDownloads: 1, link: null, note: null, locked: false, resumable: false },
      { id: 'c', name: 'Site backup.tar', size: 640_000_000, created: 1, expires: 0, state: 'uploading', downloads: null, maxDownloads: null, link: null, note: null, locked: false, resumable: true },
    ] }),
    unlock_saved_links: () => { unlockedLinks = true; },
    hide_saved_links: () => { unlockedLinks = false; },
    set_saved_links_passphrase: (args) => { protectedLinks = !!args.passphrase; unlockedLinks = false; },
    account: () => (['signed', 'free-chosen', 'inbox', 'inbox-setup', 'inbox-empty', 'inbox-settings', 'pro', 'pro-manual', 'pro-ending'].includes(scenario) ? {
      username: 'mira',
      tier: scenario === 'pro' || scenario === 'pro-manual' || scenario === 'pro-ending' ? 'pro' : 'free',
      pro_until:
        scenario === 'pro-ending'
          ? new Date(Date.now() + 3 * 86_400_000).toISOString()
          : scenario === 'pro-manual'
            ? '2027-01-05T12:00:00Z'
            : null,
      max_delivery_recipients: scenario === 'pro' || scenario === 'pro-manual' || scenario === 'pro-ending' ? 4 : 0,
      deliver_to_self: true,
      remaining_live_bytes: scenario === 'pro' || scenario === 'pro-manual' || scenario === 'pro-ending' ? 172e9 : 11.4e9,
      remaining_daily_bytes: scenario === 'pro' || scenario === 'pro-manual' || scenario === 'pro-ending' ? 380e9 : 17.6e9,
      quota: scenario === 'pro' || scenario === 'pro-manual' || scenario === 'pro-ending'
        ? { max_transfer_bytes: 90e9, max_ttl_minutes: 43200, max_downloads: 32767, daily_bytes: 400e9, live_bytes: 200e9 }
        : { max_transfer_bytes: 11e9, max_ttl_minutes: 1800, max_downloads: 30, daily_bytes: 20e9, live_bytes: 16e9 },
    } : null),
    plans: () => ({ plans: [
      { id: 'guest', name: 'Guest', limits: { max_transfer_bytes: 5e9, max_ttl_minutes: 1440, max_downloads: 20, live_bytes: 10e9, daily_bytes: 20e9, active_uploads: 2 }, delivery_recipients: 0, parallel_uploads: 2, person_check: true },
      { id: 'free', name: 'Free', limits: { max_transfer_bytes: 11e9, max_ttl_minutes: 1800, max_downloads: 30, live_bytes: 16e9, daily_bytes: 20e9, active_uploads: 3 }, delivery_recipients: 0, deliver_to_self: true, parallel_uploads: 2, person_check: false },
      { id: 'pro', name: 'Pro', limits: { max_transfer_bytes: 90e9, max_ttl_minutes: 43200, max_downloads: 32767, live_bytes: 200e9, daily_bytes: 400e9, active_uploads: 9 }, price: { currency: 'USD', monthly: 700, yearly: 6000 }, delivery_recipients: 4, deliver_to_self: true, parallel_uploads: 4, person_check: false },
    ], support_url: 'https://buraq.example/chip-in/' }),
    transfer_options: () => {
      // ?s=nearby-offline: no internet, so only a nearby send is possible.
      if (scenario === 'nearby-offline') throw { message: 'Couldn’t reach Buraq.', hint: 'Check your internet connection, then try again.', cancelled: false, passphrase: false, missing: false };
      return { max_transfer_bytes: scenario === 'nearby-big' ? 5e9 : 11e9, max_segments: 1000, min_ttl_minutes: 10, max_ttl_minutes: 1800, max_downloads: 30, default_ttl_minutes: 120, default_downloads: 4, ttl_choices: [10, 60, 120, 1800], download_choices: [1, 4, 20, 30], verification_required: false };
    },
    nearby_setting: () => ({ enabled: true, available: true }),
    set_nearby: (args) => ({ enabled: args.enabled, available: true }),
    nearby_stop: () => null,
    nearby_decline: () => null,
    nearby_cancel_find: () => null,
    upload_speed: () => (scenario === 'chosen' ? 2_500_000 : null),
    link_downloads: () => ({ downloads: 2, max_downloads: 4 }),
    inbox_list: () => {
      if (scenario === 'inbox-setup' && !window.__enrolled) return { setupRequired: true };
      const now = Date.now() / 1000, link = 'http://s.buraq.localhost/t/AAAAAAAAAAAAAAAAAAAAAA#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
      const row = (r) => ({ transferId: 'AAAAAAAAAAAAAAAAAAAAAA', self: false, fromHere: false, request: false, unread: false, created: now - 600, expires: now + 36000, downloadsLeft: 5, maxDownloads: 5, name: null, size: null, locked: false, elsewhere: false, invalid: false, link, ...r });
      if (scenario === 'inbox-empty') return { unread: 0, requests: 0, newDevices: 0, items: [] };
      return { unread: 2, requests: 1, newDevices: 1, items: [
        row({ id: 'a', sender: 'noor', senderTrust: 'verified', name: 'Alpine crossing, final cut.mov', size: 18_400_000_000, unread: true, created: now - 180, expires: now + 5 * 86400, downloadsLeft: 4 }),
        row({ id: 'b', sender: 'mira', self: true, name: 'Project handoff.zip', size: 82_000_000, unread: true, created: now - 3 * 3600, expires: now + 9 * 3600 }),
        row({ id: 'd', sender: 'studio.kite', senderTrust: 'unconfirmed', locked: true, created: now - 26 * 3600, expires: now + 20 * 3600, downloadsLeft: 1, maxDownloads: 3 }),
        row({ id: 'e', sender: 'maya', elsewhere: true, link: null, created: now - 4 * 86400, expires: now + 2 * 86400 }),
        row({ id: 'c', sender: 'samir_r', name: 'Invoice 2026-11.pdf', size: 240_000, request: true, unread: true, created: now - 900 }),
      ] };
    },
    inbox_settings: () => ({ policy: 'requests', approved: [{ handle: 'noor' }, { handle: 'studio.kite' }], blocked: [{ handle: 'spam.bot' }] }),
    inbox_devices: () => ({ current: 'x', devices: [
      { device_id: 'x', label: 'Desktop app', client_kind: 'desktop', fingerprint: 'a12bc34de56f78901234', created_unix: Date.now() / 1000 - 40 * 86400, last_seen_unix: Date.now() / 1000 - 60, unacknowledged: false },
      { device_id: 'y', label: 'Firefox on Linux', client_kind: 'web', fingerprint: '9f8e7d6c5b4a39281706', created_unix: Date.now() / 1000 - 12 * 86400, last_seen_unix: Date.now() / 1000 - 3 * 3600, unacknowledged: false },
      { device_id: 'z', label: 'Command line', client_kind: 'cli', fingerprint: '0a1b2c3d4e5f60718293', created_unix: Date.now() / 1000 - 900, last_seen_unix: Date.now() / 1000 - 900, unacknowledged: true },
    ] }),
    inbox_check: (args) => args.handles.map((h) => ({ handle: h === 'self' ? 'mira' : h, available: h !== 'nobody', own: h === 'self', devices: h === 'self' ? 3 : 0 })),
    inbox_visible: () => null,
    inbox_deliver: (args) => ({ results: args.recipients.map((h) => ({ handle: h, status: 'delivered' })), heldBack: [] }),
    verify_prepare: (args) => ({
      handle: args.handle === 'self' ? 'mira' : args.handle, my_handle: 'mira', account_id: 'acc-' + args.handle, own: args.handle === 'self',
      safety_number: '987875850875431476412642832035382735213593569655025180221127',
      devices: [
        { device_id: 'n1', public_key: 'k1', label: 'Safari on Mac', client_kind: 'web', created_unix: Date.now() / 1000 - 30 * 86400 },
        { device_id: 'n2', public_key: 'k2', label: 'Command line', client_kind: 'cli', created_unix: Date.now() / 1000 - 2 * 86400 },
      ],
      my_devices: [{}, {}, {}], pinned: args.handle === 'noor' ? { verified_unix: Date.now() / 1000 - 9 * 86400 } : null,
      added: [], removed: [],
    }),
    verify_confirm: () => ({}),
    verify_forget: () => true,
    verify_list: () => ({ 'acc-noor': { handle: 'noor', keys: ['k1', 'k2'], verified_unix: Date.now() / 1000 - 9 * 86400 } }),
    integration: () => ({ switchable: true, enabled: true, places: ['Files', 'Thunar'], note: 'Files shows it after it next starts.' }),
    autostart_setting: () => ({ enabled: true, available: true, place: 'tray', note: null }),
    set_autostart: (args) => ({ enabled: !!args.enabled, available: true, place: 'tray', note: null }),
    acknowledge_gift: () => null,
    downloads_folder: () => '/home/me/Downloads',
    clipboard_link: () => (scenario === 'receive' ? 'http://s.buraq.localhost/t/AAAAAAAAAAAAAAAAAAAAAA#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' : null),
    qr: () => {
      // A stand-in pattern of the right size; the real code comes from Rust.
      let path = '';
      for (let y = 0; y < 29; y++) for (let x = 0; x < 29; x++) if ((x * 7 + y * 13 + x * y) % 3 === 0 || ((x < 7 || x > 21) && (y < 7 || y > 21))) path += `M${x},${y}h1v1h-1z`;
      return { size: 29, path };
    },
    save_qr_png: () => true,
    find: () => (scenario === 'live-receive'
      ? { id: 3, locked: false, live: true, file: { name: 'Site footage.mov', size: 4_200_000_000, archive: false } }
      : { id: 3, locked: false, live: false, file: { name: 'Brand assets.zip', size: 640_000_000, archive: true } }),
  };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback(cb) { const id = next++; callbacks[id] = cb; return id; },
    unregisterCallback(id) { delete callbacks[id]; },
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      if (cmd === 'plugin:event|listen') {
        if (args.event === 'inbox-approval') (window.__approval ||= []).push(callbacks[args.handler]);
        if (args.event === 'job') (window.__jobs ||= []).push(callbacks[args.handler]);
        if (args.event === 'account') (window.__account ||= []).push(callbacks[args.handler]);
        return next++;
      }
      if (cmd === 'sign_in') {
        setTimeout(() => (window.__account || []).forEach((h) => h({ event: 'account', id: 2, payload: { type: 'code', code: 'W7K4-9Q2M', url: 'https://app.buraq.example/account/cli#login/1/desktop', deviceUrl: 'https://app.buraq.example/cli', expiresIn: 300 } })), 50);
        return null;
      }
      if (cmd === 'receive' && scenario === 'live-receive') {
        // ?r=behind|caught|stalled: a receiver following a sender who is still uploading.
        const r = new URL(location.href).searchParams.get('r') || 'behind';
        const fire = (p, t) => setTimeout(() => window.__jobs.forEach((h) => h({ event: 'job', id: 1, payload: p })), t);
        const total = 4_200_000_000, rate = 2_400_000;
        const got = r === 'behind' ? 1_200_000_000 : 2_600_000_000;
        for (let i = 0; i <= 6; i++) {
          const up = 2_600_000_000 + (r === 'stalled' ? 0 : i * rate);
          fire({ type: 'senderEdge', job: 9, done: up, ready: 2_600_000_000, total, nextLeft: 32_000_000 - (r === 'stalled' ? 0 : i * rate) % 32_000_000, bytesPerSec: r === 'stalled' ? 0 : rate }, i * 1000);
          fire({ type: 'progress', job: 9, done: r === 'behind' ? got + i * 9_000_000 : Math.min(got, up), total }, i * 1000 + 10);
        }
        if (r === 'stalled') fire({ type: 'activity', job: 9, label: 'Waiting for sender' }, 50);
        return 9;
      }
      if (cmd === 'inbox_enroll') {
        setTimeout(() => (window.__approval || []).forEach((h) => h({ event: 'inbox-approval', id: 3, payload: { code: 'R8TD-4KXP', deviceUrl: 'https://app.buraq.example/cli' } })), 50);
        return new Promise((resolve) => (window.__cancelEnroll = resolve));
      }
      if (cmd === 'inbox_cancel_enroll') return window.__cancelEnroll?.(), null;
      if (cmd === 'send') {
        const fire = (p, t) => setTimeout(() => window.__jobs.forEach((h) => h({ event: 'job', id: 1, payload: p })), t);
        fire({ type: 'link', job: 42, link: 'http://s.buraq.localhost/t/p4K_x9z_QeL_mN2vR8sT1u#Yc3_Hq7_Nf0_bV5kR2mS8tW1zX4aE6dG9jL0pQ3uI7oK2e', sent: { id: 'p4K_x9z_QeL_mN2vR8sT1u', name: 'Wedding photos', size: 8_400_000_000, ttl_minutes: args.choice.ttlMinutes, max_downloads: args.choice.maxDownloads, expires_unix: Math.floor(Date.now() / 1000) + (args.choice.ttlMinutes || 120) * 60, locked: !!args.choice.passphrase, delivered: scenario === 'pro' ? [{ handle: 'noor', status: 'delivered' }, { handle: 'mira', status: 'delivered' }] : [] }, copied: true }, Number(new URL(location.href).searchParams.get('link') || 0));
        fire({ type: 'progress', job: 42, done: 3_100_000_000, total: 8_420_000_000 }, 200);
        fire({ type: 'progress', job: 42, done: 3_160_000_000, total: 8_420_000_000 }, 900);
        // ?done=<ms> finishes the send, to watch the whole stage film play through.
        const done = new URL(location.href).searchParams.get('done');
        if (done) fire({ type: 'done', job: 42 }, Number(done));
      }
      // Nearby. ?nb=<receiving>,<received> sets who is receiving a ticket's code.
      const fireJob = (p, t) => setTimeout(() => window.__jobs.forEach((h) => h({ event: 'job', id: 1, payload: p })), t);
      const [receiving = 0, received = 0] = (new URL(location.href).searchParams.get('nb') || '0,0').split(',').map(Number);
      const code = 'falcon-lantern-tulip-kayak-cedar-pebble';
      if (cmd === 'send') fireJob({ type: 'nearby', job: 42, code, receiving, received }, 300);
      if (cmd === 'nearby_send') {
        fireJob({ type: 'nearby', job: 44, code: null, receiving: 0, received: 0 }, 0);
        if (!new URL(location.href).searchParams.has('making')) fireJob({ type: 'nearby', job: 44, code, receiving, received }, 500);
        return 44;
      }
      if (cmd === 'nearby_find') {
        // ?s=nearby-finding stays looking.
        if (scenario === 'nearby-finding') return new Promise(() => {});
        await new Promise((r) => setTimeout(r, 300));
        if (scenario === 'nearby-missing') throw { message: 'Couldn’t find it on this network.', hint: 'Check that both computers are on the same Wi-Fi and the sender’s Buraq is still open. Guest Wi-Fi often keeps devices apart.', cancelled: false, passphrase: false, missing: false };
        return { id: 5, name: 'Wedding photos.zip', size: 8_400_000_000, archive: true, files: 214 };
      }
      if (cmd === 'nearby_receive' || (cmd === 'receive' && scenario === 'nearby-link')) {
        const job = cmd === 'receive' ? 9 : 10;
        const total = cmd === 'receive' ? 640_000_000 : 8_400_000_000;
        fireJob({ type: 'activity', job, label: 'Nearby' }, 30);
        for (let i = 0; i <= 5; i++) fireJob({ type: 'progress', job, done: Math.min(total, i * 0.13 * total), total }, 60 + i * 400);
        if (new URL(location.href).searchParams.has('saved')) fireJob({ type: 'done', job, path: '/home/me/Downloads/Wedding photos.zip' }, 2600);
        return job;
      }
      if (cmd.startsWith('plugin:')) return null;
      return replies[cmd] ? replies[cmd](args) : null;
    },
  };
})();
