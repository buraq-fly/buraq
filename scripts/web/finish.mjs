// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//
// Completes a web build so it holds every file the server serves, and nothing is added or
// changed once it is released.
//   node scripts/web/finish.mjs <dist> <version> <commit>
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [root, version, commit] = process.argv.slice(2);
if (!root || !version || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
  console.error('usage: node scripts/web/finish.mjs <dist> <version> <commit>');
  process.exit(2);
}
const need = (name) => {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(2);
  }
  return value;
};
const api = need('WEB_API_BASE');
const share = need('WEB_RECEIVE_URL');

// A test service keeps every page out of search engines, whatever a page asks for.
if (process.env.WEB_STAGE) {
  writeFileSync(join(root, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  for (const file of readdirSync(root, { recursive: true })) {
    const name = String(file);
    if (/^sitemap.*\.xml$/.test(name.split('/').pop())) rmSync(join(root, name));
    if (!name.endsWith('.html')) continue;
    const path = join(root, name);
    const html = readFileSync(path, 'utf8');
    const robots = '<meta name="robots" content="noindex, nofollow">';
    const next = /<meta\s+name="robots"[^>]*>/i.test(html)
      ? html.replace(/<meta\s+name="robots"[^>]*>/gi, robots)
      : html.replace(/<head([^>]*)>/i, `<head$1>${robots}`);
    if (next !== html) writeFileSync(path, next);
  }
}

// Where the apps find the service and the receiving pages.
mkdirSync(join(root, '.well-known'), { recursive: true });
writeFileSync(join(root, '.well-known', 'buraq.json'), JSON.stringify({ api, share }));
if (process.env.ANDROID_ASSETLINKS_SHA256) {
  const fingerprints = process.env.ANDROID_ASSETLINKS_SHA256.split(',').map((s) => s.trim()).filter(Boolean);
  const assetlinks = [
    {
      relation: [
        'delegate_permission/common.handle_all_urls',
        'delegate_permission/common.get_login_creds',
      ],
      target: {
        namespace: 'android_app',
        package_name: 'fly.buraq.android',
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
  writeFileSync(join(root, '.well-known', 'assetlinks.json'), `${JSON.stringify(assetlinks, null, 2)}\n`);
}
// Which release this is, so anyone can compare what they are served against it.
writeFileSync(join(root, 'release.json'), `${JSON.stringify({ version, commit })}\n`);
// Known routes get the app through _redirects. Anything else is a real 404 that still shows it.
copyFileSync(join(root, 'index.html'), join(root, '404.html'));
