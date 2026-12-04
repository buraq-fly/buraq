// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
// Screenshots the desktop window in headless Chrome, with Tauri replaced by tauri-mock.js.
//   npm run build:desktop --prefix app && python3 -m http.server 5180 -d app/dist-desktop
//   node desktop/preview/shot.mjs 'http://127.0.0.1:5180/desktop.html?s=idle' 460 700 out.png desktop/preview/tauri-mock.js [dark|light] [js to run after load]
// Scenarios (?s=): idle, chosen, free-chosen, sending (press Send), receive, signed. Add &done=<ms> to finish a send.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const [url, w, h, out, mock, scheme = 'light', after = ''] = process.argv.slice(2);
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn('google-chrome', ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, '--hide-scrollbars', `--user-data-dir=${(await import('node:os')).tmpdir()}/buraq-preview-${port}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d.result); waiting.delete(d.id); } };
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 1, mobile: false });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: readFileSync(mock, 'utf8') });
await send('Page.navigate', { url });
await sleep(2500);
if (after) { await send('Runtime.evaluate', { expression: after, awaitPromise: true }); await sleep(900); }
const { data } = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(data, 'base64'));
ws.close(); chrome.kill();
